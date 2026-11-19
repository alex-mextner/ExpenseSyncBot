/** Advice uses the configured currency from original amounts while EUR analytics retain their policy. */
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
import { buildNeutralSnapshot, seedGroupAndUser } from '../../test-utils/fixtures';
import { createMockLogger } from '../../test-utils/mocks/logger';
import type { TriggerResult } from '../analytics/types';
import { buildAdviceSourceFacts } from './advice-sources';
import { validateAdvice } from './advice-validator';

const log = createMockLogger();
mock.module('../../utils/logger', () => ({ createLogger: () => log, logger: log }));
const db = createTestDb();
const expenses = new ExpenseRepository(db);
const budgets = new BudgetRepository(db);
const { groupId, userId } = seedGroupAndUser(db, { groupId: -434343, userId: 434343 });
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
const { spendingAnalytics } = await import('../analytics/spending-analytics');
const { updateExchangeRates } = await import('../currency/converter');
const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
  Object.assign(
    async () =>
      new Response(
        JSON.stringify({
          result: 'success',
          base_code: 'EUR',
          rates: { EUR: 1, USD: 1.25, RSD: 100 },
        }),
        { status: 200 },
      ),
    { preconnect: () => {} },
  ),
);
const manual: TriggerResult = { type: 'manual', tier: 'deep', topic: 'manual', data: {} };

function spend(
  date: string,
  category: string,
  amount: number,
  currency: CurrencyCode,
  eurAmount: number,
): void {
  expenses.create({
    group_id: groupId,
    user_id: userId,
    date,
    category,
    comment: 'synthetic display-currency fixture',
    amount,
    currency,
    eur_amount: eurAmount,
  });
}
function displayCurrency(currency: CurrencyCode): void {
  db.run('UPDATE groups SET default_currency = ? WHERE id = ?', [currency, groupId]);
}
function approved(facts: string[]): void {
  expect(validateAdvice({ tier: 'deep', advice: facts.join('\n'), sourceFacts: facts })).toEqual({
    approved: true,
  });
}

beforeEach(async () => {
  db.run('DELETE FROM expenses');
  db.run('DELETE FROM budgets');
  displayCurrency('RSD');
  setSystemTime(new Date('2026-11-15T12:00:00Z'));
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

test('monthly and weekly advice retain native 1900 RSD rather than round-tripping the stored EUR total', () => {
  spend('2026-11-15', 'Food', 1900, 'RSD', 16.15);
  const snapshot = spendingAnalytics.getFinancialSnapshot(groupId);
  expect(snapshot.monthTrend.current_total).toBe(16.15);
  expect(snapshot.weekTrend.current_total).toBe(16.15);
  const facts = buildAdviceSourceFacts(snapshot, manual);
  expect(facts).toEqual([
    'Все расходы за текущий месяц: 1900.00 RSD.',
    'Все расходы за последние семь дней: 1900.00 RSD.',
  ]);
  approved(facts);

  // A legacy snapshot has known EUR amounts and must not acquire the current group's label.
  const legacy = buildNeutralSnapshot({
    monthTrend: snapshot.monthTrend,
    weekTrend: snapshot.weekTrend,
  });
  expect(buildAdviceSourceFacts(legacy, manual)).toEqual([
    'Все расходы за текущий месяц: 16.15 EUR.',
    'Все расходы за последние семь дней: 16.15 EUR.',
  ]);
});

test('foreign amounts are summed before conversion and final display rounding beside native USD', () => {
  displayCurrency('USD');
  spend('2026-11-12', 'Food', 19, 'USD', 16.15);
  spend('2026-11-13', 'Food', 0.01, 'EUR', 0.01);
  spend('2026-11-14', 'Food', 0.01, 'EUR', 0.01);
  const expected = new Big('19').plus(new Big('0.01').plus('0.01').times('1.25')).toFixed(2);
  expect(expected).toBe('19.03');
  const snapshot = spendingAnalytics.getFinancialSnapshot(groupId);
  expect(snapshot.monthTrend.current_total).toBe(16.17);
  const facts = buildAdviceSourceFacts(snapshot, manual);
  expect(facts).toEqual([
    `Все расходы за текущий месяц: ${expected} USD.`,
    `Все расходы за последние семь дней: ${expected} USD.`,
  ]);
  approved(facts);
});

test('monthly and seven-day display scopes retain their start boundaries and exclude future expenses', () => {
  spend('2026-10-31', 'Food', 9000, 'RSD', 90);
  spend('2026-11-01', 'Food', 700, 'RSD', 7);
  spend('2026-11-08', 'Food', 300, 'RSD', 3);
  spend('2026-11-09', 'Food', 100, 'RSD', 1);
  spend('2026-11-15', 'Food', 1900, 'RSD', 16.15);
  spend('2026-11-16', 'Food', 40000, 'RSD', 400);
  const month = new Big(700).plus(300).plus(100).plus(1900).toFixed(2);
  const week = new Big(100).plus(1900).toFixed(2);
  const snapshot = spendingAnalytics.getFinancialSnapshot(groupId);
  expect(snapshot.monthTrend.current_total).toBe(27.15);
  // The legacy EUR query remains unchanged here; only displayed last-seven-day facts exclude this sentinel.
  expect(snapshot.weekTrend.current_total).toBe(new Big('17.15').plus(400).toNumber());
  expect(buildAdviceSourceFacts(snapshot, manual)).toEqual([
    `Все расходы за текущий месяц: ${month} RSD.`,
    `Все расходы за последние семь дней: ${week} RSD.`,
  ]);
});

test('anomaly advice retains native current amounts and the active-month historical denominator', () => {
  spend('2026-07-31', 'Food', 9000, 'RSD', 90);
  spend('2026-08-12', 'Food', 100, 'RSD', 0.85);
  spend('2026-09-12', 'Food', 300, 'RSD', 2.55);
  spend('2026-11-15', 'Food', 1900, 'RSD', 16.15);
  const snapshot = spendingAnalytics.getFinancialSnapshot(groupId);
  const original = snapshot.anomalies.find((entry) => entry.category === 'Food');
  expect(original?.current_month_total).toBe(16.15);
  expect(original?.avg_3_month).toBe(1.7);
  const average = new Big(100).plus(300).div(2).toFixed(2);
  const facts = buildAdviceSourceFacts(snapshot, {
    type: 'anomaly',
    tier: 'alert',
    topic: 'anomaly:Food',
    data: { category: 'Food' },
  });
  expect(facts).toEqual([
    `За текущий месяц, «Food»: расходы 1900.00 RSD; среднее по месяцам с записями расходов за предыдущие три месяца — ${average} RSD.`,
  ]);
  approved(facts);
});

test('velocity advice uses original amounts in the same two seven-day windows before dividing', () => {
  spend('2026-11-01', 'Food', 9000, 'RSD', 90);
  spend('2026-11-02', 'Food', 700, 'RSD', 6);
  spend('2026-11-08', 'Food', 700, 'RSD', 6);
  spend('2026-11-09', 'Food', 1400, 'RSD', 12);
  spend('2026-11-15', 'Food', 1900, 'RSD', 16.15);
  const snapshot = spendingAnalytics.getFinancialSnapshot(groupId);
  expect(snapshot.velocity.period_1_daily_avg).toBe(1.71);
  expect(snapshot.velocity.period_2_daily_avg).toBe(4.02);
  const earlier = new Big(700).plus(700).div(7).toFixed(2);
  const recent = new Big(1400).plus(1900).div(7).toFixed(2);
  const facts = buildAdviceSourceFacts(snapshot, {
    type: 'velocity_spike',
    tier: 'alert',
    topic: 'velocity',
    data: {},
  });
  expect(facts).toEqual([
    `Средние расходы в день за последние семь дней: ${recent} RSD; за предыдущие семь дней: ${earlier} RSD.`,
  ]);
  approved(facts);
});

test('EUR display remains the original EUR total', () => {
  displayCurrency('EUR');
  spend('2026-11-15', 'Food', 23.45, 'EUR', 23.45);
  const snapshot = spendingAnalytics.getFinancialSnapshot(groupId);
  expect(buildAdviceSourceFacts(snapshot, manual)).toEqual([
    'Все расходы за текущий месяц: 23.45 EUR.',
    'Все расходы за последние семь дней: 23.45 EUR.',
  ]);
});
