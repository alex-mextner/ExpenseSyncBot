/** Native budget alerts after a real in-memory save; external sheet and Telegram calls are mocked. */
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from 'bun:test';
import type { CurrencyCode } from '../../config/constants';
import { BudgetRepository } from '../../database/repositories/budget.repository';
import { ExpenseRepository } from '../../database/repositories/expense.repository';
import { GroupRepository } from '../../database/repositories/group.repository';
import type { PendingExpense } from '../../database/types';
import type { CreateAdviceLogData } from '../../services/analytics/types';
import { updateExchangeRates } from '../../services/currency/converter';
import { createTestDb } from '../../test-utils/db';
import { seedGroupAndUser } from '../../test-utils/fixtures';
import { createMockLogger } from '../../test-utils/mocks/logger';

const logMock = createMockLogger();
mock.module('../../utils/logger.ts', () => ({ createLogger: () => logMock, logger: logMock }));
const db = createTestDb();
const expenses = new ExpenseRepository(db);
const budgets = new BudgetRepository(db);
const groups = new GroupRepository(db);
const { groupId, userId } = seedGroupAndUser(db);
const group = groups.findById(groupId);
if (!group) throw new Error('synthetic group missing');
const configuredGroup = {
  ...group,
  spreadsheet_id: 'synthetic-sheet',
  google_refresh_token: 'synthetic-token',
  enabled_currencies: ['EUR', 'RSD', 'OMR', 'USD'] as CurrencyCode[],
};
let pending: PendingExpense | null = null;
const createAdvice = mock((data: CreateAdviceLogData) => ({ ...data, id: 1, created_at: '' }));
const hasTopic = mock(() => false);
mock.module('../../database', () => ({
  database: {
    expenses,
    budgets,
    groups: { findById: () => configuredGroup },
    pendingExpenses: { findById: () => pending, delete: mock(() => true) },
    adviceLogs: { create: createAdvice, hasTopicThisMonth: hasTopic },
    transaction: (fn: () => void) => db.transaction(fn)(),
  },
}));
const appendExpenseRows = mock(async () => undefined);
const sendMessage = mock(async (text: string) => ({ text }));
mock.module('../../services/google/sheets', () => ({
  appendExpenseRows,
  googleConn: mock(() => ({})),
}));
mock.module('../../services/bank/telegram-sender', () => ({ sendMessage }));
mock.module('./budget-sync', () => ({ silentSyncBudgets: mock(async () => 0) }));
mock.module('../../services/expense-recorder', () => ({
  getExpenseRecorder: () => {
    throw new Error('receipt path not used by batch fixture');
  },
}));
const { saveExpenseBatch } = await import('./expense-saver');

beforeEach(() => {
  db.run('DELETE FROM expenses');
  db.run('DELETE FROM budgets');
  setSystemTime(new Date('2026-03-15T12:00:00Z'));
  createAdvice.mockClear();
  hasTopic.mockReset().mockReturnValue(false);
  sendMessage.mockClear();
  appendExpenseRows.mockClear();
  logMock.error.mockClear();
  logMock.warn.mockClear();
});
afterEach(() => {
  expect(logMock.error).not.toHaveBeenCalled();
  expect(logMock.warn).not.toHaveBeenCalled();
  setSystemTime();
});
afterAll(() => db.close());
function prepare(amount: number, limit: number, currency: CurrencyCode) {
  pending = {
    id: 1,
    user_id: userId,
    message_id: 1,
    parsed_amount: amount,
    parsed_currency: currency,
    detected_category: 'Food',
    comment: 'synthetic native precision',
    status: 'confirmed',
    created_at: '',
  };
  budgets.setBudget({
    group_id: groupId,
    category: 'Food',
    month: '2026-03',
    limit_amount: limit,
    currency,
  });
  expenses.create({
    group_id: groupId,
    user_id: userId,
    date: '2026-03-14',
    category: 'Other',
    comment: 'excluded category',
    amount: 500,
    currency: 'EUR',
    eur_amount: 500,
  });
}

describe('native after-save budget alerts', () => {
  for (const item of [
    { currency: 'RSD' as const, amount: 3000.01, limit: 3000, normalized: 25.8 },
    { currency: 'OMR' as const, amount: 1.001, limit: 1, normalized: 2.32 },
  ]) {
    test(`${item.currency} excess cannot disappear in rounded EUR normalization`, async () => {
      prepare(item.amount, item.limit, item.currency);
      await saveExpenseBatch(userId, groupId, [1]);
      expect(appendExpenseRows).toHaveBeenCalledTimes(1);
      const saved = expenses.findByDateRange(groupId, '2026-03-15', '2026-03-15')[0];
      expect(saved?.amount).toBe(item.amount);
      expect(saved?.eur_amount).toBe(item.normalized);
      expect(createAdvice).toHaveBeenCalledTimes(1);
      const alert = createAdvice.mock.calls[0]?.[0];
      expect(alert?.topic).toBe('budget_threshold:Food:exceeded');
      expect(JSON.parse(alert?.trigger_data ?? '{}')).toEqual({
        category: 'Food',
        spent: item.amount,
        limit: item.limit,
        currency: item.currency,
      });
      expect(sendMessage.mock.calls[0]?.[0]).toContain('ПРЕВЫШЕН БЮДЖЕТ');
      expect(sendMessage.mock.calls[0]?.[0]).toContain(String(item.amount));
      expect(sendMessage.mock.calls[0]?.[0]).not.toContain('Other');
    });
  }

  test('the decimal OMR warning is emitted after saving 0.179 against a 0.200 limit', async () => {
    prepare(0.179, 0.2, 'OMR');
    await saveExpenseBatch(userId, groupId, [1]);
    expect(expenses.findByDateRange(groupId, '2026-03-15', '2026-03-15')[0]?.amount).toBe(0.179);
    expect(appendExpenseRows).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0]?.[0]).toContain('Приближение к лимиту бюджета');
    expect(sendMessage.mock.calls[0]?.[0]).toContain('0.179');
    expect(sendMessage.mock.calls[0]?.[0]).toContain('0.200');
    expect(sendMessage.mock.calls[0]?.[0]).toContain('(90%)');
    expect(createAdvice).not.toHaveBeenCalled();
  });

  test('decimal category rows retain the USD half-cent before the after-save alert', async () => {
    const fetchMock = spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ result: 'success', rates: { EUR: 1, USD: 1.25 } }),
    );
    try {
      await updateExchangeRates();
      prepare(0.24, 0.42, 'EUR');
      budgets.setBudget({
        group_id: groupId,
        category: 'Food',
        month: '2026-03',
        limit_amount: 0.42,
        currency: 'USD',
      });
      expenses.create({
        group_id: groupId,
        user_id: userId,
        date: '2026-03-10',
        category: 'Food',
        comment: 'decimal source row',
        amount: 0.1,
        currency: 'EUR',
        eur_amount: 0.1,
      });
      await saveExpenseBatch(userId, groupId, [1]);
      expect(appendExpenseRows).toHaveBeenCalledTimes(1);
      expect(createAdvice).toHaveBeenCalledTimes(1);
      const alert = createAdvice.mock.calls[0]?.[0];
      expect(alert?.topic).toBe('budget_threshold:Food:exceeded');
      // Independent decimal oracle: (0.10 + 0.24) * 1.25 = 0.425, half-up to 0.43 USD.
      expect(JSON.parse(alert?.trigger_data ?? '{}')).toEqual({
        category: 'Food',
        spent: 0.43,
        limit: 0.42,
        currency: 'USD',
      });
      expect(sendMessage.mock.calls[0]?.[0]).toContain('ПРЕВЫШЕН БЮДЖЕТ');
      expect(sendMessage.mock.calls[0]?.[0]).toContain('0.43');
      expect(sendMessage.mock.calls[0]?.[0]).not.toContain('Other');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      fetchMock.mockResolvedValue(Response.json({ result: 'success', rates: { EUR: 1 } }));
      await updateExchangeRates();
      fetchMock.mockRestore();
    }
  });

  test('foreign spending is converted only within the affected category', async () => {
    prepare(1900.01, 2000, 'RSD');
    expenses.create({
      group_id: groupId,
      user_id: userId,
      date: '2026-03-10',
      category: 'Food',
      comment: 'foreign currency',
      amount: 1,
      currency: 'EUR',
      eur_amount: 1,
    });
    await saveExpenseBatch(userId, groupId, [1]);
    const alert = createAdvice.mock.calls[0]?.[0];
    expect(JSON.parse(alert?.trigger_data ?? '{}')).toEqual({
      category: 'Food',
      spent: 2016.29,
      limit: 2000,
      currency: 'RSD',
    });
  });

  test('a disabled zero budget saves the expense without an exceeded alert or topic', async () => {
    prepare(10, 0, 'RSD');
    await saveExpenseBatch(userId, groupId, [1]);
    expect(appendExpenseRows).toHaveBeenCalledTimes(1);
    expect(expenses.findByDateRange(groupId, '2026-03-15', '2026-03-15')[0]?.amount).toBe(10);
    expect(createAdvice).not.toHaveBeenCalled();
    expect(hasTopic).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  test('an existing exceeded topic still deduplicates the alert', async () => {
    prepare(3000.01, 3000, 'RSD');
    hasTopic.mockReturnValue(true);
    await saveExpenseBatch(userId, groupId, [1]);
    expect(createAdvice).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });
});

test('a failed budget calculation cannot turn a committed batch into a failed save', async () => {
  prepare(100, 3000, 'RSD');
  expenses.create({
    group_id: groupId,
    user_id: userId,
    date: '2026-03-14',
    category: 'Other',
    comment: 'previous non-finite imported value',
    amount: Number.POSITIVE_INFINITY,
    currency: 'EUR',
    eur_amount: 0,
  });

  await expect(saveExpenseBatch(userId, groupId, [1])).resolves.toBeUndefined();

  expect(appendExpenseRows).toHaveBeenCalledTimes(1);
  const saved = expenses.findByDateRange(groupId, '2026-03-15', '2026-03-15');
  expect(saved).toHaveLength(1);
  expect(saved[0]?.amount).toBe(100);
  expect(saved[0]?.currency).toBe('RSD');
  expect(sendMessage).not.toHaveBeenCalled();
  expect(logMock.error).toHaveBeenCalledTimes(1);
  expect(logMock.error).toHaveBeenCalledWith(
    { err: expect.any(Error) },
    '[BUDGET] Failed to check or send post-save warning; expenses are saved',
  );
  logMock.error.mockClear();
});
