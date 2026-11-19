/** Complete expense totals and pagination across the repository's default 1000-row boundary. */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  mock,
  setSystemTime,
  test,
} from 'bun:test';
import { ExpenseRepository } from '../../database/repositories/expense.repository';
import { GroupRepository } from '../../database/repositories/group.repository';
import { createTestDb } from '../../test-utils/db';
import { seedGroupAndUser } from '../../test-utils/fixtures';
import { createMockLogger } from '../../test-utils/mocks/logger';
import type { AgentContext } from './types';

const logMock = createMockLogger();
mock.module('../../utils/logger.ts', () => ({ createLogger: () => logMock, logger: logMock }));
const db = createTestDb();
const expenses = new ExpenseRepository(db);
const groups = new GroupRepository(db);
const { groupId, userId } = seedGroupAndUser(db);
mock.module('../../database', () => ({ database: { expenses, groups } }));
const { executeGetExpenses } = await import('./tool-executor/expenses-report');
const context: AgentContext = {
  groupId,
  userId,
  telegramUserId: 1,
  chatId: 1,
  telegramGroupId: 1,
  userName: 'synthetic',
  userFullName: 'Synthetic fixture',
  customPrompt: null,
};
let oldestId = 0;
beforeAll(() => {
  setSystemTime(new Date('2026-03-15T12:00:00Z'));
  db.transaction(() => {
    for (let index = 0; index < 1000; index++) {
      expenses.create({
        group_id: groupId,
        user_id: userId,
        date: '2026-03-15',
        category: 'Food',
        comment: 'synthetic current row',
        amount: 1,
        currency: 'EUR',
        eur_amount: 1,
      });
    }
    oldestId = expenses.create({
      group_id: groupId,
      user_id: userId,
      date: '2026-03-01',
      category: 'Legacy',
      comment: 'synthetic oldest row',
      amount: 7,
      currency: 'EUR',
      eur_amount: 7,
    }).id;
    expenses.create({
      group_id: groupId,
      user_id: userId,
      date: '2026-02-01',
      category: 'Food',
      comment: 'outside requested period',
      amount: 500,
      currency: 'EUR',
      eur_amount: 500,
    });
    const other = seedGroupAndUser(db);
    expenses.create({
      group_id: other.groupId,
      user_id: other.userId,
      date: '2026-03-15',
      category: 'Food',
      comment: 'outside requested group',
      amount: 500,
      currency: 'EUR',
      eur_amount: 500,
    });
  })();
});
beforeEach(() => {
  logMock.error.mockClear();
  logMock.warn.mockClear();
});
afterEach(() => {
  expect(logMock.error).not.toHaveBeenCalled();
  expect(logMock.warn).not.toHaveBeenCalled();
});
afterAll(() => {
  setSystemTime();
  db.close();
});

test('every detail page carries the complete filtered total beyond 1000 rows', async () => {
  const result = await executeGetExpenses({ period: '2026-03', page_size: 100 }, context);
  expect(result.success).toBe(true);
  expect(result.output).toContain('Showing 1–100 of 1001 expenses (page 1 of 11)');
  expect(result.output).toContain('Total for all 1001 expenses: 1007.00 EUR');
  expect(result.output).toContain('More pages: 2–11');
});

test('the last page can retrieve the older row beyond the repository default limit', async () => {
  const result = await executeGetExpenses({ period: '2026-03', page: 11, page_size: 100 }, context);
  expect(result.success).toBe(true);
  expect(result.output).toContain('Showing 1001–1001 of 1001 expenses (page 11 of 11)');
  expect(result.output).toContain(`[id:${oldestId}] 2026-03-01 | Legacy | 7.00 EUR`);
  expect(result.output).toContain('Total for all 1001 expenses: 1007.00 EUR');
});

test('summary totals include every row and still exclude other groups and periods', async () => {
  const result = await executeGetExpenses({ period: '2026-03', summary_only: true }, context);
  expect(result.output).toContain('Total: 1007.00 EUR');
  expect(result.output).toContain('Food: 1000.00 EUR (1000 ops)');
  expect(result.output).toContain('Legacy: 7.00 EUR (1 ops)');
});

test('category filtering cannot hide the only match beyond the first 1000 rows', async () => {
  const result = await executeGetExpenses(
    { period: '2026-03', category: 'Legacy', summary_only: true },
    context,
  );
  expect(result.output).toContain('Total: 7.00 EUR');
  expect(result.output).toContain('Legacy: 7.00 EUR (1 ops)');
  expect(result.output).not.toContain('Food:');
});
