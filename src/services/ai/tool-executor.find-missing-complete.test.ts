/** Complete-period bank matching regression; the >1000-row fixture runs on managed compute. */
import { afterAll, afterEach, expect, mock, setSystemTime, test } from 'bun:test';
import { ExpenseRepository } from '../../database/repositories/expense.repository';
import { createTestDb } from '../../test-utils/db';
import { seedGroupAndUser } from '../../test-utils/fixtures';
import { createMockLogger } from '../../test-utils/mocks/logger';

const log = createMockLogger();
mock.module('../../utils/logger', () => ({ createLogger: () => log, logger: log }));
const { ctx, executeTool, mockBankTransactions, mockExpenses, mockRecord, resetAllMocks } =
  await import('./tool-executor.test-support');
const db = createTestDb();
const expenses = new ExpenseRepository(db);
const { groupId, userId } = seedGroupAndUser(db);
afterAll(() => db.close());
afterEach(() => {
  expect(log.warn).not.toHaveBeenCalled();
  expect(log.error).not.toHaveBeenCalled();
  setSystemTime();
});

function spend(date: string, amount: number): void {
  expenses.create({
    group_id: groupId,
    user_id: userId,
    date,
    category: 'Food',
    comment: 'synthetic complete-period match',
    amount,
    currency: 'EUR',
    eur_amount: amount,
  });
}

test('a real match beyond the default expense page is omitted while a genuinely missing bank transaction remains', async () => {
  resetAllMocks();
  setSystemTime(new Date('2026-11-15T12:00:00Z'));
  expect(ctx.groupId).toBe(groupId);
  spend('2026-11-01', 77.7);
  const seedLaterRows = db.transaction(() => {
    for (let i = 0; i < 1001; i++) spend('2026-11-10', 10);
  });
  seedLaterRows();
  mockExpenses.findByDateRange.mockImplementation((id, start, end, limit = 1000) =>
    expenses.findByDateRange(id, start, end, limit),
  );
  mockBankTransactions.findUnmatched.mockReturnValue([
    {
      id: 601,
      date: '2026-11-01',
      amount: 77.7,
      currency: 'EUR',
      merchant: 'Synthetic matched merchant',
      merchant_normalized: null,
      status: 'pending',
      sign_type: 'debit',
      connection_id: 1,
    },
    {
      id: 602,
      date: '2026-11-02',
      amount: 88.8,
      currency: 'EUR',
      merchant: 'Synthetic missing merchant',
      merchant_normalized: null,
      status: 'pending',
      sign_type: 'debit',
      connection_id: 1,
    },
  ]);
  expect(expenses.findByDateRange(groupId, '2026-11-01', '2026-11-30')).toHaveLength(1000);
  expect(expenses.findByDateRange(groupId, '2026-11-01', '2026-11-30', -1)).toHaveLength(1002);

  const result = await executeTool('find_missing_expenses', { period: 'current_month' }, ctx);
  expect(result.success).toBe(true);
  expect(result.data).toEqual([
    {
      tx_id: 602,
      date: '2026-11-02',
      amount: 88.8,
      currency: 'EUR',
      merchant: 'Synthetic missing merchant',
      status: 'missing',
      probable_expense_id: null,
    },
  ]);
  expect(mockExpenses.findByDateRange).toHaveBeenCalledWith(
    groupId,
    '2026-11-01',
    '2026-11-30',
    -1,
  );
  expect(mockRecord).not.toHaveBeenCalled();
});
