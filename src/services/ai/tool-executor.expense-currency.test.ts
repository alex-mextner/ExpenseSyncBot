/** Expense currency normalization reaches the real recorder and offline converter. */
import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { BudgetRepository } from '../../database/repositories/budget.repository';
import { CategoryRepository } from '../../database/repositories/category.repository';
import { ExpenseRepository } from '../../database/repositories/expense.repository';
import { ExpenseItemsRepository } from '../../database/repositories/expense-items.repository';
import { GroupRepository } from '../../database/repositories/group.repository';
import { GroupSpreadsheetRepository } from '../../database/repositories/group-spreadsheet.repository';
import { createTestDb } from '../../test-utils/db';
import { seedGroupAndUser } from '../../test-utils/fixtures';
import { createMockLogger } from '../../test-utils/mocks/logger';
import type { ExpenseRowData } from '../google/sheets';
import type { AgentContext } from './types';

const db = createTestDb();
const budgets = new BudgetRepository(db);
const categories = new CategoryRepository(db);
const expenses = new ExpenseRepository(db);
const expenseItems = new ExpenseItemsRepository(db);
const groups = new GroupRepository(db);
const groupSpreadsheets = new GroupSpreadsheetRepository(db);
const ensureFreshExpenses = mock(async (): Promise<boolean | undefined> => false);
const appendExpenseRow = mock(async (_conn: unknown, _sheet: string, _row: ExpenseRowData) => {});
const log = createMockLogger();
mock.module('../../utils/logger.ts', () => ({ createLogger: () => log, logger: log }));
mock.module('../../database', () => ({
  database: {
    db,
    budgets,
    categories,
    expenses,
    expenseItems,
    groups,
    groupSpreadsheets,
    transaction: (fn: () => void) => db.transaction(fn)(),
  },
  _budgetWriter: () => budgets,
}));
mock.module('../../bot/commands/sync', () => ({ ensureFreshExpenses }));
mock.module('../google/sheets', () => ({
  googleConn: () => ({}),
  writeMonthBudgetRow: mock(async () => {
    throw new Error('unexpected budget write in expense fixture');
  }),
  appendExpenseRow,
  appendExpenseRows: mock(async () => {}),
  findAndDeleteExpenseRow: mock(async () => ({ deletedRowIndex: null })),
}));
const { executeTool: executeActualTool } = await import('./tool-executor');
/** Isolated handler fixtures explicitly supply authority; agent suites verify its derivation. */
const executeTool = (
  name: string,
  input: Parameters<typeof executeActualTool>[1],
  ctx: AgentContext,
) => executeActualTool(name, input, ctx, () => null);
const { monetaryInputError } = await import('./financial-evidence');

const date = '2026-11-19';
let ctx: AgentContext;
let expectedErrors = 0;
beforeEach(() => {
  ctx = {
    ...seedGroupAndUser(db),
    telegramUserId: 99,
    chatId: -100,
    telegramGroupId: -100,
    userName: 'synthetic',
    userFullName: 'Synthetic User',
    customPrompt: null,
  };
  db.run('UPDATE groups SET enabled_currencies = ? WHERE id = ?', ['["EUR","USD"]', ctx.groupId]);
  ensureFreshExpenses.mockReset().mockResolvedValue(false);
  appendExpenseRow.mockReset().mockResolvedValue(undefined);
  log.error.mockClear();
  log.warn.mockClear();
  expectedErrors = 0;
});
afterEach(() => {
  expect(log.error).toHaveBeenCalledTimes(expectedErrors);
  expect(log.warn).not.toHaveBeenCalled();
});
afterAll(() => db.close());

function connectSheet(): void {
  db.run('UPDATE groups SET google_refresh_token = ? WHERE id = ?', [
    'synthetic-token',
    ctx.groupId,
  ]);
  groupSpreadsheets.setYear(ctx.groupId, 2026, 'synthetic-sheet');
}
function storedExpenses(): unknown[] {
  return db
    .query('SELECT amount, currency, eur_amount FROM expenses WHERE group_id = ?')
    .all(ctx.groupId);
}
function expectNoChanges(): void {
  expect(storedExpenses()).toEqual([]);
  expect(categories.findByGroupId(ctx.groupId)).toEqual([]);
  expect(ensureFreshExpenses).not.toHaveBeenCalled();
  expect(appendExpenseRow).not.toHaveBeenCalled();
}

test.each([
  [false, 'usd'],
  [true, 'usd'],
  [true, ' usd '],
  [false, 'USD'],
] as const)('supported expense code is canonical through real recording (connected=%s, code=%s)', async (connected, currency) => {
  if (connected) connectSheet();
  const input = { category: 'Food', amount: 20, currency, date };
  if (currency === 'usd') {
    expect(monetaryInputError('add_expense', input, 'Запиши Food 20 USD.', [], 'EUR')).toBeNull();
  }
  const result = await executeTool('add_expense', input, ctx);
  expect(result.success).toBe(true);
  expect(storedExpenses()).toEqual([{ amount: 20, currency: 'USD', eur_amount: 18.6 }]);
  expect(result.financialFacts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ value: '20.00', currency: 'USD', role: 'record' }),
      expect.objectContaining({ value: '18.60', currency: 'EUR', role: 'record' }),
    ]),
  );
  expect(result.output).toContain('20.00 USD');
  expect(result.output).toContain('18.60 EUR');
  expect(ensureFreshExpenses).toHaveBeenCalledTimes(1);
  if (connected) {
    expect(appendExpenseRow).toHaveBeenCalledTimes(1);
    expect(appendExpenseRow.mock.calls[0]?.[2]).toMatchObject({
      amounts: { USD: 20, EUR: null },
      eurAmount: 18.6,
      rate: 0.93,
    });
  } else expect(appendExpenseRow).not.toHaveBeenCalled();
});

test.each([
  'XYZ',
  '€',
  ' ',
  17,
])('invalid explicit expense currency refuses before sync and any write: %s', async (currency) => {
  connectSheet();
  const result = await executeTool(
    'add_expense',
    { category: 'Food', amount: 20, currency, date },
    ctx,
  );
  expect(result).toMatchObject({ success: false, operationNotRun: true, dataChanged: false });
  expect(result.error).toContain('currency');
  expectNoChanges();
});

test('an invalid effective child currency refuses the batch before its valid first child writes', async () => {
  const result = await executeTool(
    'add_expense',
    {
      items: [
        { category: 'Food', amount: 20, currency: 'USD', date },
        { category: 'Taxi', amount: 10, currency: 'XYZ', date },
      ],
    },
    ctx,
  );
  expect(result).toMatchObject({ success: false, operationNotRun: true, dataChanged: false });
  expectNoChanges();
});

test('effective items take precedence over an unused top-level currency', async () => {
  const result = await executeTool(
    'add_expense',
    {
      currency: 'XYZ',
      items: [{ category: 'Food', amount: 20, currency: 'USD', date }],
    },
    ctx,
  );
  expect(result.success).toBe(true);
  expect(storedExpenses()).toEqual([{ amount: 20, currency: 'USD', eur_amount: 18.6 }]);
});

test.each([
  undefined,
  null,
  '',
])('legacy absent expense currency keeps the group default: %s', async (currency) => {
  db.run('UPDATE groups SET default_currency = ? WHERE id = ?', ['USD', ctx.groupId]);
  const result = await executeTool(
    'add_expense',
    { category: 'Food', amount: 20, currency, date },
    ctx,
  );
  expect(result.success).toBe(true);
  expect(storedExpenses()).toEqual([{ amount: 20, currency: 'USD', eur_amount: 18.6 }]);
});

test('a genuine recorder failure after category creation remains unknown', async () => {
  expectedErrors = 1;
  connectSheet();
  appendExpenseRow.mockRejectedValue(new Error('synthetic sheet result unavailable'));
  const result = await executeTool(
    'add_expense',
    { category: 'Food', amount: 20, currency: 'USD', date },
    ctx,
  );
  expect(result.success).toBe(false);
  expect(result.operationNotRun).not.toBe(true);
  expect(result.dataChanged).not.toBe(false);
  expect(categories.findByGroupId(ctx.groupId)).toHaveLength(1);
  expect(storedExpenses()).toEqual([]);
  expect(appendExpenseRow).toHaveBeenCalledTimes(1);
});
