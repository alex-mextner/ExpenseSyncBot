/** Budget writes validate and canonicalize currency before sync or persistence. */
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import type { CurrencyCode } from '../../config/constants';
import { BudgetRepository } from '../../database/repositories/budget.repository';
import { CategoryRepository } from '../../database/repositories/category.repository';
import { GroupRepository } from '../../database/repositories/group.repository';
import { createTestDb } from '../../test-utils/db';
import { seedGroupAndUser } from '../../test-utils/fixtures';
import { createMockLogger } from '../../test-utils/mocks/logger';
import { FinancialEvidence, monetaryInputError } from './financial-evidence';
import type { AgentContext } from './types';

const db = createTestDb();
const budgets = new BudgetRepository(db);
const categories = new CategoryRepository(db);
const groups = new GroupRepository(db);
const ensureFreshBudgets = mock(async () => false);
const getSpreadsheetByYear = mock((): string | null => null);
const writeMonthBudgetRow = mock(
  async (
    _connection: unknown,
    _spreadsheet: string,
    _month: string,
    _row: { category: string; limit: number; currency: CurrencyCode },
  ) => {},
);
const log = createMockLogger();
mock.module('../../utils/logger.ts', () => ({ createLogger: () => log, logger: log }));
mock.module('../../database', () => ({
  database: {
    db,
    budgets,
    categories,
    groups,
    groupSpreadsheets: { getByYear: getSpreadsheetByYear },
  },
  _budgetWriter: () => budgets,
}));
mock.module('../../bot/services/budget-sync', () => ({ ensureFreshBudgets }));
mock.module('../google/sheets', () => ({ googleConn: () => ({}), writeMonthBudgetRow }));
const { executeTool: executeActualTool } = await import('./tool-executor');
/** Isolated handler fixtures explicitly supply authority; agent suites verify its derivation. */
const executeTool = (
  name: string,
  input: Parameters<typeof executeActualTool>[1],
  ctx: AgentContext,
) => executeActualTool(name, input, ctx, () => null);

const month = '2026-11';
let ctx: AgentContext;
beforeEach(() => {
  const ids = seedGroupAndUser(db);
  ctx = {
    ...ids,
    telegramUserId: 99,
    chatId: -100,
    telegramGroupId: -100,
    userName: 'synthetic',
    userFullName: 'Synthetic User',
    customPrompt: null,
  };
  ensureFreshBudgets.mockClear();
  getSpreadsheetByYear.mockReset().mockReturnValue(null);
  writeMonthBudgetRow.mockClear();
  log.error.mockClear();
});
afterAll(() => db.close());

function expectUnchanged(): void {
  expect(budgets.getAllBudgetsForMonth(ctx.groupId, month)).toEqual([]);
  expect(categories.findByGroupId(ctx.groupId)).toEqual([]);
  expect(ensureFreshBudgets).not.toHaveBeenCalled();
  expect(writeMonthBudgetRow).not.toHaveBeenCalled();
}

test.each([
  '€',
  'XYZ',
  '',
  null,
  17,
])('an invalid explicit budget currency is rejected before sync and real database writes: %s', async (currency) => {
  const result = await executeTool(
    'set_budget',
    { category: 'Food', amount: 300, currency, month },
    ctx,
  );
  expect(result).toMatchObject({ success: false, operationNotRun: true, dataChanged: false });
  expect(result.error).toContain('currency');
  expectUnchanged();
});

test.each([
  [false, 'usd'],
  [true, ' usd '],
] as const)('supported code is canonical in storage, receipt and Sheets (connected=%s)', async (connected, currency) => {
  if (connected) {
    db.run('UPDATE groups SET google_refresh_token = ? WHERE id = ?', [
      'synthetic-token',
      ctx.groupId,
    ]);
    getSpreadsheetByYear.mockReturnValue('synthetic-sheet');
  }
  const result = await executeTool(
    'set_budget',
    { category: 'Food', amount: 300, currency, month },
    ctx,
  );
  expect(result.success).toBe(true);
  expect(budgets.getAllBudgetsForMonth(ctx.groupId, month)).toMatchObject([
    { category: 'Food', limit_amount: 300, currency: 'USD' },
  ]);
  expect(result.financialFacts?.[0]?.currency).toBe('USD');
  expect(result.output).toContain('300.00 USD');
  expect(ensureFreshBudgets).toHaveBeenCalledTimes(1);
  if (connected) {
    expect(writeMonthBudgetRow).toHaveBeenCalledWith(expect.anything(), 'synthetic-sheet', 'Nov', {
      category: 'Food',
      limit: 300,
      currency: 'USD',
    });
  } else {
    expect(writeMonthBudgetRow).not.toHaveBeenCalled();
  }
});

test('one invalid currency rejects the entire batch before the first write or sync', async () => {
  const result = await executeTool(
    'set_budget',
    {
      items: [
        { category: 'Food', amount: 100, currency: 'EUR', month },
        { category: 'Taxi', amount: 200, currency: '€', month },
      ],
    },
    ctx,
  );
  expect(result).toMatchObject({ success: false, operationNotRun: true, dataChanged: false });
  expectUnchanged();
});

test('an omitted currency keeps the group default and a zero limit remains valid', async () => {
  db.run('UPDATE groups SET default_currency = ? WHERE id = ?', ['RSD', ctx.groupId]);
  const result = await executeTool('set_budget', { category: 'Food', amount: 0, month }, ctx);
  expect(result.success).toBe(true);
  expect(budgets.getAllBudgetsForMonth(ctx.groupId, month)).toMatchObject([
    { category: 'Food', limit_amount: 0, currency: 'RSD' },
  ]);
  expect(result.financialFacts?.[0]?.currency).toBe('RSD');
  expect(ensureFreshBudgets).toHaveBeenCalledTimes(1);
});

test('a canonical supported currency preserves the valid write path', async () => {
  const result = await executeTool(
    'set_budget',
    { category: 'Food', amount: 300, currency: 'EUR', month },
    ctx,
  );
  expect(result.success).toBe(true);
  expect(budgets.getAllBudgetsForMonth(ctx.groupId, month)).toMatchObject([
    { category: 'Food', limit_amount: 300, currency: 'EUR' },
  ]);
  expect(ensureFreshBudgets).toHaveBeenCalledTimes(1);
});

test('a budget receipt contains only the confirmed category, not a snapshot of other limits', async () => {
  budgets.setBudget({
    group_id: ctx.groupId,
    category: 'Taxi',
    month,
    limit_amount: 300,
    currency: 'EUR',
  });
  const result = await executeTool(
    'set_budget',
    { category: 'Food', amount: 100, currency: 'EUR', month },
    ctx,
  );
  expect(result.success).toBe(true);
  expect(budgets.getBudgetForMonth(ctx.groupId, 'Taxi', month)?.limit_amount).toBe(300);
  expect(result.output).toBe(`Budget set: Food = 100.00 EUR for ${month}`);
  expect(result.financialFacts).toHaveLength(1);
  expect(result.financialFacts?.[0]).toMatchObject({
    value: '100.00',
    currency: 'EUR',
    categories: ['Food'],
    periods: [month],
  });
});

test('a later budget change cannot leave an unrelated old limit in immutable receipt evidence', async () => {
  budgets.setBudget({
    group_id: ctx.groupId,
    category: 'Taxi',
    month,
    limit_amount: 300,
    currency: 'EUR',
  });
  const evidence = new FinancialEvidence('Установи Food 100 EUR и Taxi 500 EUR.', 'EUR');
  for (const input of [
    { category: 'Food', amount: 100, currency: 'EUR', month },
    { category: 'Taxi', amount: 500, currency: 'EUR', month },
  ]) {
    const result = await executeTool('set_budget', input, ctx);
    expect(result.success).toBe(true);
    evidence.record('set_budget', JSON.stringify(input), result);
  }
  expect(budgets.getBudgetForMonth(ctx.groupId, 'Taxi', month)?.limit_amount).toBe(500);
  expect(
    monetaryInputError(
      'add_expense',
      { category: 'Transfer', amount: 300, currency: 'EUR' },
      'Скопируй текущий лимит Taxi.',
      evidence.current(),
      'EUR',
    ),
  ).not.toBeNull();
  const fallback = evidence.fallback();
  expect(fallback).toContain('Food = 100.00 EUR');
  expect(fallback).toContain('Taxi = 500.00 EUR');
  expect(fallback).not.toContain('300.00 EUR');
});
