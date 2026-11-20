/** Real expense rows retain native baselines and exact decimals through analytics and budget output. */
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from 'bun:test';
import Big from 'big.js';
import type { CurrencyCode } from '../../config/constants';
import { BudgetRepository } from '../../database/repositories/budget.repository';
import { ExpenseRepository } from '../../database/repositories/expense.repository';
import { GroupRepository } from '../../database/repositories/group.repository';
import { createTestDb } from '../../test-utils/db';
import { seedGroupAndUser } from '../../test-utils/fixtures';
import { createMockLogger } from '../../test-utils/mocks/logger';
import type { AgentContext } from '../ai/types';

const log = createMockLogger();
mock.module('../../utils/logger', () => ({ createLogger: () => log, logger: log }));
const db = createTestDb();
const expenses = new ExpenseRepository(db);
const budgets = new BudgetRepository(db);
const { groupId, userId } = seedGroupAndUser(db, { groupId: -424242, userId: 424242 });
mock.module('../../database', () => ({
  database: {
    db,
    expenses,
    budgets,
    groups: new GroupRepository(db),
    bankAccounts: { findByGroupId: () => [] },
    bankTransactions: { findByGroupId: () => [] },
  },
}));

const { spendingAnalytics } = await import('./spending-analytics');
const { executeGetBudgets } = await import('../ai/tool-executor/budgets-report');
const { convertCurrencyBig, updateExchangeRates } = await import('../currency/converter');
let usdQuote = 1.25;
const rsdQuote = 100;
const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
  Object.assign(
    async () =>
      new Response(
        JSON.stringify({
          result: 'success',
          base_code: 'EUR',
          rates: { EUR: 1, USD: usdQuote, RSD: rsdQuote },
        }),
        { status: 200 },
      ),
    { preconnect: () => {} },
  ),
);
const ctx: AgentContext = {
  groupId,
  userId,
  telegramUserId: 424242,
  chatId: -424242,
  telegramGroupId: -424242,
  userName: 'synthetic',
  userFullName: 'Synthetic fixture',
  customPrompt: null,
};

function spend(
  date: string,
  category: string,
  amount: number,
  currency: CurrencyCode = 'EUR',
  eurAmount = amount,
): void {
  expenses.create({
    group_id: groupId,
    user_id: userId,
    date,
    category,
    comment: 'synthetic precision fixture',
    amount,
    currency,
    eur_amount: eurAmount,
  });
}

function budget(category: string, limit: number, currency: CurrencyCode = 'EUR'): void {
  budgets.setBudget({
    group_id: groupId,
    category,
    month: '2026-11',
    limit_amount: limit,
    currency,
  });
}

function history(): void {
  for (const month of ['05', '06', '07', '08', '09', '10']) {
    for (const day of ['02', '07', '12', '17', '22', '27']) {
      spend(`2026-${month}-${day}`, 'Food', 50);
    }
  }
}

function totalLine(output: string | undefined): string {
  const line = output?.split('\n').find((row) => row.startsWith('Total for listed budgets:'));
  expect(line).toBeString();
  return line ?? '';
}

beforeEach(async () => {
  db.run('DELETE FROM expenses');
  db.run('DELETE FROM budgets');
  db.run('UPDATE groups SET default_currency = ? WHERE id = ?', ['RSD', groupId]);
  setSystemTime(new Date('2026-11-15T12:00:00Z'));
  usdQuote = 1.25;
  log.error.mockClear();
  log.warn.mockClear();
  await updateExchangeRates();
});
afterEach(() => {
  expect(log.error).not.toHaveBeenCalled();
  expect(log.warn).not.toHaveBeenCalled();
  setSystemTime();
});
afterAll(() => {
  fetchSpy.mockRestore();
  db.close();
});

test('a month-end aggregate forecast retains recorded native spending instead of converting its EUR baseline again', async () => {
  setSystemTime(new Date('2026-11-30T12:00:00Z'));
  budget('Food', 100);
  history();
  spend('2026-11-25', 'Food', 1900, 'RSD', 16.15);
  spend('2026-11-30', 'Food', 1900, 'RSD', 16.15);
  const rate = spendingAnalytics
    .getFinancialSnapshot(groupId)
    .burnRates.find((row) => row.category === 'Food');
  const nativeSpent = new Big('1900').times(2);
  const storedEur = new Big('16.15').times(2);
  expect(rate?.forecast_available).toBe(true);
  expect(rate?.spent).toBe(storedEur.toNumber());
  expect(rate?.projected_total).toBe(storedEur.toNumber());

  const result = await executeGetBudgets({}, ctx);
  expect(result.success).toBe(true);
  const total = totalLine(result.output);
  expect(total).toContain(`${nativeSpent.toFixed(2)} RSD/10000.00 RSD`);
  expect(total).toContain(`projected: ${nativeSpent.toFixed(2)} RSD`);
});

test('a supported mid-month aggregate converts only the forecast increment above recorded spending', async () => {
  budget('Food', 400);
  history();
  spend('2026-11-07', 'Food', 1900, 'RSD', 16.15);
  spend('2026-11-12', 'Food', 1900, 'RSD', 16.15);
  const rate = spendingAnalytics
    .getFinancialSnapshot(groupId)
    .burnRates.find((row) => row.category === 'Food');
  expect(rate?.forecast_available).toBe(true);
  if (!rate) throw new Error('The real supported category forecast is required');
  const nativeSpent = new Big('1900').times(2);
  const storedEur = new Big('16.15').times(2);
  expect(rate.spent).toBe(storedEur.toNumber());
  expect(rate.projected_total).toBeGreaterThan(rate.spent);
  // The model's future increment is authoritative; conversion uses the original fixture quote.
  const expected = nativeSpent.plus(new Big(rate.projected_total).minus(storedEur).times(rsdQuote));
  expect(expected.gt(nativeSpent)).toBe(true);

  const result = await executeGetBudgets({}, ctx);
  expect(result.success).toBe(true);
  expect(totalLine(result.output)).toContain(
    `projected: ${expected.round(2, Big.roundHalfUp).toFixed(2)} RSD`,
  );
});

test('utilization adds raw decimal expense rows before FX and keeps the active current-date scope', () => {
  db.run('UPDATE groups SET default_currency = ? WHERE id = ?', ['USD', groupId]);
  budget('Food', 0.34);
  budget('Disabled', 0);
  spend('2026-11-12', 'Food', 0.1);
  spend('2026-11-12', 'Food', 0.24);
  spend('2026-11-12', 'Disabled', 7);
  spend('2026-11-12', 'Unbudgeted', 9);
  spend('2026-11-30', 'Food', 1);
  const expected = new Big('0.10').plus('0.24').times('1.25').round(2, Big.roundHalfUp);
  expect(expected.toString()).toBe('0.43');

  const snapshot = spendingAnalytics.getFinancialSnapshot(groupId);
  expect(snapshot.budgetUtilization).toEqual({
    currency: 'USD',
    categories: ['Food'],
    total_budget: expected.toNumber(),
    total_spent: expected.toNumber(),
    remaining: 0,
    utilization_percent: 100,
    remaining_percent: 0,
  });
});

test('the original 1.065 USD quote rounds EUR spending to 1.07 and preserves actual exceedance', async () => {
  db.run('UPDATE groups SET default_currency = ? WHERE id = ?', ['USD', groupId]);
  usdQuote = 1.065;
  await updateExchangeRates();
  budget('Food', 1.06, 'USD');
  spend('2026-11-12', 'Food', 1);
  const expected = new Big('1').times('1.065').round(2, Big.roundHalfUp);
  expect(expected.toString()).toBe('1.07');
  expect(convertCurrencyBig(new Big('1'), 'EUR', 'USD').toString()).toBe('1.065');
  // GBP is absent from this response: retain its 1.18 EUR offline factor in both directions.
  expect(convertCurrencyBig(new Big('1.065'), 'USD', 'GBP').toString()).toBe(
    new Big('1').div('1.18').toString(),
  );
  expect(convertCurrencyBig(new Big('1'), 'GBP', 'USD').toString()).toBe(
    new Big('1.18').times('1.065').toString(),
  );

  const result = await executeGetBudgets({}, ctx);
  expect(result.success).toBe(true);
  expect(result.output).toContain(`Food: ${expected.toFixed(2)} USD/1.06 USD`);
  expect(result.output?.split('\n').find((row) => row.startsWith('Food:'))).toContain('[EXCEEDED]');
});
