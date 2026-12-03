/** Active-budget utilization uses the same exact category normalization as budget writes. */
import { afterAll, afterEach, beforeEach, expect, mock, setSystemTime, test } from 'bun:test';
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
const groups = new GroupRepository(db);
const { groupId, userId } = seedGroupAndUser(db, { groupId: -424242, userId: 424242 });
mock.module('../../database', () => ({
  _budgetWriter: () => budgets,
  database: {
    db,
    expenses,
    budgets,
    groups,
    bankAccounts: { findByGroupId: () => [] },
    bankTransactions: { findByGroupId: () => [] },
  },
}));
const writeMonthBudgetRow = mock(async () => {});
mock.module('../google/sheets', () => ({
  googleConn: mock(() => null),
  writeMonthBudgetRow,
}));
const { BudgetManager } = await import('../budget-manager');
const { spendingAnalytics } = await import('./spending-analytics');

beforeEach(() => {
  db.run('DELETE FROM expenses');
  db.run('DELETE FROM budgets');
  db.run('UPDATE groups SET default_currency = ? WHERE id = ?', ['EUR', groupId]);
  setSystemTime(new Date('2026-11-15T12:00:00Z'));
  log.error.mockClear();
  log.warn.mockClear();
  writeMonthBudgetRow.mockClear();
});
afterEach(() => {
  expect(log.error).not.toHaveBeenCalled();
  expect(log.warn).not.toHaveBeenCalled();
  expect(writeMonthBudgetRow).not.toHaveBeenCalled();
  setSystemTime();
});
afterAll(() => db.close());

function spend(category: string, amount: number) {
  expenses.create({
    group_id: groupId,
    user_id: userId,
    category,
    amount,
    eur_amount: amount,
    currency: 'EUR',
    date: '2026-11-12',
    comment: 'synthetic category fixture',
  });
}
async function limit(category: string, amount: number) {
  await new BudgetManager().set({
    groupId,
    category,
    amount,
    currency: 'EUR',
    month: '2026-11',
  });
}

test('a normalized budget includes differently cased expense rows without absorbing other categories', async () => {
  await limit('FOOD', 100);
  await limit('Disabled', 0);
  expect(budgets.getAllBudgetsForMonth(groupId, '2026-11').map((row) => row.category)).toContain(
    'Food',
  );
  spend('FOOD', 30);
  spend('Food delivery', 90);
  spend('Disabled', 12);
  spend('Unbudgeted', 70);
  expect(spendingAnalytics.getFinancialSnapshot(groupId).budgetUtilization).toEqual({
    currency: 'EUR',
    categories: ['Food'],
    total_budget: 100,
    total_spent: 30,
    remaining: 70,
    utilization_percent: 30,
    remaining_percent: 70,
  });
});

test('two distinct normalized category names retain independent active limits and spending', async () => {
  await limit('FOOD', 100);
  await limit('FOOD DELIVERY', 200);
  spend('food', 30);
  spend('Food Delivery', 90);
  spend('Food delivery extra', 70);
  const utilization = spendingAnalytics.getFinancialSnapshot(groupId).budgetUtilization;
  expect(utilization?.categories.slice().sort()).toEqual(['Food', 'Food delivery']);
  expect(utilization).toMatchObject({
    currency: 'EUR',
    total_budget: 300,
    total_spent: 120,
    remaining: 180,
    utilization_percent: 40,
    remaining_percent: 60,
  });
});
