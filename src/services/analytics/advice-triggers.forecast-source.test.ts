/** Category alerts use that category's real forecast support, independently of overall coverage. */
import { afterAll, afterEach, beforeEach, expect, mock, setSystemTime, test } from 'bun:test';
import Big from 'big.js';
import { AdviceLogRepository } from '../../database/repositories/advice-log.repository';
import { BudgetRepository } from '../../database/repositories/budget.repository';
import { ExpenseRepository } from '../../database/repositories/expense.repository';
import { GroupRepository } from '../../database/repositories/group.repository';
import { createTestDb } from '../../test-utils/db';
import { seedGroupAndUser } from '../../test-utils/fixtures';
import { createMockLogger } from '../../test-utils/mocks/logger';

const log = createMockLogger();
mock.module('../../utils/logger', () => ({ createLogger: () => log, logger: log }));
const db = createTestDb();
const expenses = new ExpenseRepository(db);
const budgets = new BudgetRepository(db);
const { groupId, userId } = seedGroupAndUser(db);
mock.module('../../database', () => ({
  database: {
    db,
    expenses,
    budgets,
    groups: new GroupRepository(db),
    adviceLogs: new AdviceLogRepository(db),
    recurringPatterns: { findOverdue: () => [] },
    bankAccounts: { findByGroupId: () => [] },
    bankTransactions: { findByGroupId: () => [] },
    bankConnections: { findActiveByGroupId: () => [] },
  },
}));
const { SpendingAnalytics } = await import('./spending-analytics');
const { buildCategoryProfiles } = await import('./forecast-core');
const { checkSmartTriggers } = await import('./advice-triggers');
const { computeOverallSeverity, formatSnapshotForPrompt } = await import('./formatters');
const { buildAdviceSourceFacts } = await import('../ai/advice-sources');
const { validateAdvice } = await import('../ai/advice-validator');
const analytics = new SpendingAnalytics();

function spend(date: string, category: string, amount: number): void {
  expenses.create({
    group_id: groupId,
    user_id: userId,
    date,
    category,
    comment: 'synthetic category forecast fixture',
    amount,
    currency: 'EUR',
    eur_amount: amount,
  });
}

function seedRegularFoodHistory(amount = 50): void {
  for (const month of ['05', '06', '07', '08', '09', '10']) {
    for (const day of ['02', '07', '12', '17', '22', '27']) {
      spend(`2026-${month}-${day}`, 'Food', amount);
    }
  }
}

beforeEach(() => {
  db.run('DELETE FROM expenses');
  db.run('DELETE FROM budgets');
  db.run('DELETE FROM advice_log');
  setSystemTime(new Date('2026-11-15T12:00:00Z'));
  budgets.setBudget({
    group_id: groupId,
    category: 'Food',
    month: '2026-11',
    limit_amount: 400,
    currency: 'EUR',
  });
  log.error.mockClear();
  log.warn.mockClear();
});
afterEach(() => {
  expect(log.error).not.toHaveBeenCalled();
  expect(log.warn).not.toHaveBeenCalled();
  setSystemTime();
});
afterAll(() => db.close());

test('a supported Food forecast alerts even when sparse Gifts history makes the overall forecast unavailable', () => {
  seedRegularFoodHistory();
  spend('2026-09-12', 'Gifts', 50);
  for (const day of ['02', '07', '12']) spend(`2026-11-${day}`, 'Food', 100);

  const snapshot = analytics.getFinancialSnapshot(groupId);
  const food = snapshot.burnRates.find((rate) => rate.category === 'Food');
  expect(snapshot.projection).toBeNull();
  expect(food?.forecast_available).toBe(true);
  expect(food?.spent).toBe(300);
  expect(food?.spent).toBeLessThan(360); // Spending alone cannot trigger the measured 90% warning.
  expect(food?.status).toBe('critical');
  expect(food?.projected_total).toBeGreaterThan(400);

  const trigger = checkSmartTriggers(groupId, snapshot);
  expect(trigger).toMatchObject({
    type: 'budget_threshold',
    tier: 'alert',
    topic: 'budget_threshold:Food:100',
    data: { category: 'Food', projected: food?.projected_total, limit: 400, currency: 'EUR' },
  });
  expect(trigger?.data).not.toHaveProperty('spent');
});

test('category-local forecast support still cannot send a forecast alert before the first week is complete', () => {
  setSystemTime(new Date('2026-11-06T12:00:00Z'));
  seedRegularFoodHistory();
  spend('2026-09-12', 'Gifts', 50);
  spend('2026-11-02', 'Food', 150);
  spend('2026-11-03', 'Food', 150);

  const snapshot = analytics.getFinancialSnapshot(groupId);
  const food = snapshot.burnRates.find((rate) => rate.category === 'Food');
  expect(snapshot.projection).toBeNull();
  expect(food?.forecast_available).toBe(true);
  expect(food?.days_elapsed).toBe(6);
  expect(food?.spent).toBe(300);
  expect(food?.projected_total).toBeGreaterThan(400);
  expect(checkSmartTriggers(groupId, snapshot)?.type).not.toBe('budget_threshold');
});

test('an unsupported Food history does not produce a forecast alert', () => {
  spend('2026-09-12', 'Food', 50);
  for (const day of ['02', '07', '12']) spend(`2026-11-${day}`, 'Food', 100);

  const snapshot = analytics.getFinancialSnapshot(groupId);
  const food = snapshot.burnRates.find((rate) => rate.category === 'Food');
  expect(snapshot.projection).toBeNull();
  expect(food?.forecast_available).toBe(false);
  expect(food?.projected_total).toBe(food?.spent);
  expect(checkSmartTriggers(groupId, snapshot)?.type).not.toBe('budget_threshold');
});

test('measured near-limit spending alerts even when the historical norm keeps forecast status on track', () => {
  seedRegularFoodHistory(100);
  spend('2026-11-07', 'Food', 190);
  spend('2026-11-12', 'Food', 190);
  const snapshot = analytics.getFinancialSnapshot(groupId);
  const food = snapshot.burnRates.find((rate) => rate.category === 'Food');
  expect(food?.spent).toBe(380);
  expect(food?.status).toBe('on_track');
  expect(food?.forecast_available).toBe(true);
  const trigger = checkSmartTriggers(groupId, snapshot);
  expect(trigger).toMatchObject({
    type: 'budget_threshold',
    tier: 'alert',
    data: { category: 'Food', spent: 380, limit: 400, currency: 'EUR' },
  });
  expect(trigger?.data).not.toHaveProperty('projected');
});

test('measured near-limit spending alerts with irregular history and insufficient current activity', () => {
  spend('2026-05-02', 'Food', 500);
  spend('2026-07-17', 'Food', 10);
  spend('2026-09-01', 'Food', 10);
  spend('2026-11-12', 'Food', 368);
  const profile = buildCategoryProfiles(
    expenses.getMonthlyHistoryByCategory(groupId, '2026-05-01', '2026-11-01'),
  ).get('Food');
  expect(profile?.cv).toBeGreaterThan(1);
  expect(profile?.ema).toBeLessThan(400);
  const snapshot = analytics.getFinancialSnapshot(groupId);
  const food = snapshot.burnRates.find((rate) => rate.category === 'Food');
  expect(food?.spent).toBe(368);
  expect(food?.status).toBe('on_track');
  expect(food?.forecast_available).toBe(false);
  expect(food?.forecast_unavailable_reason).toBe('insufficient_activity');
  const trigger = checkSmartTriggers(groupId, snapshot);
  expect(trigger).toMatchObject({
    type: 'budget_threshold',
    tier: 'alert',
    data: { category: 'Food', spent: 368, limit: 400, currency: 'EUR' },
  });
  expect(trigger?.data).not.toHaveProperty('projected');
});

test('an on-track forecast below the measured warning threshold does not gain an alert', () => {
  seedRegularFoodHistory(100);
  spend('2026-11-07', 'Food', 178);
  spend('2026-11-12', 'Food', 178);
  const snapshot = analytics.getFinancialSnapshot(groupId);
  const food = snapshot.burnRates.find((rate) => rate.category === 'Food');
  expect(food?.spent).toBe(356);
  expect(food?.status).toBe('on_track');
  expect(food?.forecast_available).toBe(true);
  expect(checkSmartTriggers(groupId, snapshot)?.type).not.toBe('budget_threshold');
});

test('active-budget utilization excludes disabled and unbudgeted categories while full expense facts remain complete', () => {
  budgets.setBudget({
    group_id: groupId,
    category: 'Food',
    month: '2026-11',
    limit_amount: 300,
    currency: 'EUR',
  });
  budgets.setBudget({
    group_id: groupId,
    category: 'Rent',
    month: '2026-11',
    limit_amount: 0,
    currency: 'EUR',
  });
  spend('2026-11-12', 'Food', 100);
  spend('2026-11-12', 'Rent', 1000);
  spend('2026-11-12', 'Travel', 50);
  const snapshot = analytics.getFinancialSnapshot(groupId);
  expect(snapshot.budgetUtilization).toEqual({
    currency: 'EUR',
    categories: ['Food'],
    total_budget: 300,
    total_spent: 100,
    remaining: 200,
    utilization_percent: 33.3,
    remaining_percent: 66.7,
  });
  expect(snapshot.monthTrend.current_total).toBe(1150);
  expect(snapshot.burnRates.map((rate) => rate.category)).toEqual(['Food']);
  const prompt = formatSnapshotForPrompt(snapshot, groupId, 'EUR');
  expect(prompt).toContain('- Категории с бюджетами: Food');
  expect(prompt).not.toContain('БЮДЖЕТ ПРЕВЫШЕН');
  expect(computeOverallSeverity(snapshot)).not.toBe('concern');
  expect(computeOverallSeverity(snapshot)).not.toBe('critical');
  const facts = buildAdviceSourceFacts(snapshot, {
    type: 'manual',
    tier: 'deep',
    topic: 'manual',
    data: {},
  });
  expect(facts).toContain(
    'За текущий месяц по категориям с бюджетом («Food»): потрачено 100.00 EUR из 300.00 EUR; остаток 200.00 EUR.',
  );
  expect(facts).toContain('Все расходы за текущий месяц: 1150.00 EUR.');
});

test('only disabled budgets have no utilization percentage and retain all factual expenses', () => {
  db.run('DELETE FROM budgets');
  budgets.setBudget({
    group_id: groupId,
    category: 'Rent',
    month: '2026-11',
    limit_amount: 0,
    currency: 'EUR',
  });
  spend('2026-11-12', 'Food', 100);
  spend('2026-11-12', 'Rent', 1000);
  const snapshot = analytics.getFinancialSnapshot(groupId);
  expect(snapshot.budgetUtilization).toBeNull();
  expect(snapshot.burnRates).toEqual([]);
  expect(snapshot.monthTrend.current_total).toBe(1100);
  const prompt = formatSnapshotForPrompt(snapshot, groupId, 'EUR');
  expect(prompt).not.toContain('=== ИСПОЛЬЗОВАНИЕ БЮДЖЕТА ===');
  const facts = buildAdviceSourceFacts(snapshot, {
    type: 'manual',
    tier: 'deep',
    topic: 'manual',
    data: {},
  });
  expect(facts).toContain('Все расходы за текущий месяц: 1100.00 EUR.');
});

test('real native spending exactly at the limit yields a measured alert, then exceeded stays saver-only', () => {
  seedRegularFoodHistory(100);
  const half = new Big('200');
  spend('2026-11-07', 'Food', half.toNumber());
  spend('2026-11-12', 'Food', half.toNumber());
  const total = half.times(2).toNumber();
  const snapshot = analytics.getFinancialSnapshot(groupId);
  const food = snapshot.burnRates.find((rate) => rate.category === 'Food');
  expect(food?.spent).toBe(total);
  expect(food?.budget_limit).toBe(total);
  const trigger = checkSmartTriggers(groupId, snapshot);
  expect(trigger).toMatchObject({
    type: 'budget_threshold',
    topic: 'budget_threshold:Food:measured',
    data: { category: 'Food', spent: total, limit: total, currency: 'EUR' },
  });
  expect(trigger?.data).not.toHaveProperty('projected');

  spend('2026-11-15', 'Food', 1);
  const exceeded = analytics.getFinancialSnapshot(groupId);
  expect(exceeded.burnRates.find((rate) => rate.category === 'Food')?.spent).toBe(
    half.times(2).plus(1).toNumber(),
  );
  expect(checkSmartTriggers(groupId, exceeded)?.type).not.toBe('budget_threshold');
});

test.each([
  2, 6,
])('measured advice on day %i keeps facts but rejects a first-week forecast', (day) => {
  setSystemTime(new Date(`2026-11-${String(day).padStart(2, '0')}T12:00:00Z`));
  seedRegularFoodHistory();
  const purchase = new Big('190');
  spend('2026-11-01', 'Food', purchase.toNumber());
  spend('2026-11-02', 'Food', purchase.toNumber());
  const snapshot = analytics.getFinancialSnapshot(groupId);
  const food = snapshot.burnRates.find((rate) => rate.category === 'Food');
  const trigger = checkSmartTriggers(groupId, snapshot);
  expect(food?.forecast_available).toBe(true);
  expect(food?.spent).toBe(purchase.times(2).toNumber());
  expect(food?.days_elapsed).toBe(day);
  expect(trigger?.topic).toBe('budget_threshold:Food:measured');
  if (!food || !trigger) throw new Error('Expected measured budget fixture');
  const facts = buildAdviceSourceFacts(snapshot, trigger);
  const measured = 'За текущий месяц, «Food»: потрачено 380.00 EUR; бюджет 400.00 EUR.';
  const forecast = `Прогноз до конца текущего месяца, «Food»: ${new Big(food.projected_total).toFixed(2)} EUR.`;
  expect(validateAdvice({ tier: 'alert', advice: measured, sourceFacts: facts }).approved).toBe(
    true,
  );
  expect(validateAdvice({ tier: 'alert', advice: forecast, sourceFacts: facts }).approved).toBe(
    false,
  );
  expect(facts).not.toContain(forecast);

  // This automatic confidence gate does not change the requested manual overview contract.
  const manualFacts = buildAdviceSourceFacts(snapshot, {
    type: 'manual',
    tier: 'deep',
    topic: 'manual',
    data: {},
  });
  expect(
    validateAdvice({ tier: 'deep', advice: forecast, sourceFacts: manualFacts }).approved,
  ).toBe(true);
});

test('measured advice on day seven may select its qualified forecast', () => {
  setSystemTime(new Date('2026-11-07T12:00:00Z'));
  seedRegularFoodHistory();
  spend('2026-11-01', 'Food', 190);
  spend('2026-11-02', 'Food', 190);
  const snapshot = analytics.getFinancialSnapshot(groupId);
  const food = snapshot.burnRates.find((rate) => rate.category === 'Food');
  const trigger = checkSmartTriggers(groupId, snapshot);
  expect(food?.forecast_available).toBe(true);
  expect(food?.days_elapsed).toBe(7);
  expect(trigger?.topic).toBe('budget_threshold:Food:measured');
  if (!food || !trigger) throw new Error('Expected qualified measured budget fixture');
  const facts = buildAdviceSourceFacts(snapshot, trigger);
  const forecast = `Прогноз до конца текущего месяца, «Food»: ${new Big(food.projected_total).toFixed(2)} EUR.`;
  expect(facts).toContain(forecast);
  expect(
    validateAdvice({ tier: 'alert', advice: facts.join('\n'), sourceFacts: facts }).approved,
  ).toBe(true);
});

test('first-week exact-limit advice remains a factual measured warning', () => {
  setSystemTime(new Date('2026-11-02T12:00:00Z'));
  seedRegularFoodHistory();
  const half = new Big('190');
  const limit = half.times(2);
  budgets.setBudget({
    group_id: groupId,
    category: 'Food',
    month: '2026-11',
    limit_amount: limit.toNumber(),
    currency: 'EUR',
  });
  spend('2026-11-01', 'Food', half.toNumber());
  spend('2026-11-02', 'Food', half.toNumber());
  const snapshot = analytics.getFinancialSnapshot(groupId);
  const trigger = checkSmartTriggers(groupId, snapshot);
  expect(trigger?.topic).toBe('budget_threshold:Food:measured');
  if (!trigger) throw new Error('Expected exact-limit measured fixture');
  const facts = buildAdviceSourceFacts(snapshot, trigger);
  const measured = `За текущий месяц, «Food»: потрачено ${limit.toFixed(2)} EUR; бюджет ${limit.toFixed(2)} EUR.`;
  expect(validateAdvice({ tier: 'alert', advice: measured, sourceFacts: facts }).approved).toBe(
    true,
  );
  expect(facts.join('\n')).not.toContain('Прогноз');
});
