/** Raw budget values stay consistent across strict and silent writers despite Sheet formatting. */
import { afterAll, afterEach, beforeEach, expect, mock, setSystemTime, test } from 'bun:test';
import { BudgetRepository } from '../../database/repositories/budget.repository';
import { GroupRepository } from '../../database/repositories/group.repository';
import {
  logMock,
  mockSpreadsheetsGet,
  mockValuesGet,
  resetSheetsMocks,
  TEST_CONN,
  TEST_SPREADSHEET,
} from '../../services/google/sheets-test-support';
import { createTestDb } from '../../test-utils/db';
import { seedGroupAndUser } from '../../test-utils/fixtures';

const db = createTestDb();
const budgets = new BudgetRepository(db);
const groups = new GroupRepository(db);
const { groupId } = seedGroupAndUser(db);
db.run('UPDATE groups SET google_refresh_token = ? WHERE id = ?', ['synthetic-token', groupId]);
mock.module('../../database', () => ({
  database: {
    db,
    groups,
    budgets,
    groupSpreadsheets: { getByYear: () => TEST_SPREADSHEET },
    categories: { exists: () => true, create: mock() },
    transaction: <T>(fn: () => T): T => db.transaction(fn)(),
  },
  _budgetWriter: () => budgets,
}));
mock.module('../../services/bank/telegram-sender', () => ({
  sendMessage: mock(async () => ({ message_id: 1 })),
  withChatContext: async <T>(_chatId: number, _threadId: number | null, fn: () => Promise<T>) =>
    fn(),
}));

// Keep the real reader, retry wrapper, BudgetManager, repositories and both sync writers.
const { silentSyncBudgets, syncBudgetsDiff } = await import('./budget-sync');

function sheetValue(raw: number | string, formatted: string): void {
  mockValuesGet.mockImplementation(async (request: unknown) => {
    const unformatted =
      request !== null &&
      typeof request === 'object' &&
      'valueRenderOption' in request &&
      request.valueRenderOption === 'UNFORMATTED_VALUE';
    return { data: { values: [['Food', unformatted ? raw : formatted, 'EUR']] } };
  });
}
function storeLimit(amount: number): void {
  budgets.setBudget({
    group_id: groupId,
    category: 'Food',
    month: '2026-03',
    limit_amount: amount,
    currency: 'EUR',
  });
}
function storedLimit(): number | undefined {
  return budgets.findByGroupCategoryMonth(groupId, 'Food', '2026-03')?.limit_amount;
}

beforeEach(() => {
  resetSheetsMocks();
  db.run('DELETE FROM budgets');
  setSystemTime(new Date('2026-03-15T12:00:00Z'));
  mockSpreadsheetsGet.mockResolvedValue({
    data: { sheets: [{ properties: { sheetId: 4, title: 'Mar' } }] },
  });
});
afterEach(() => setSystemTime());
afterAll(() => db.close());

const formats = [
  {
    name: 'decimal comma and currency suffix',
    raw: 500.25,
    formatted: '500,25 €',
    expected: 500.25,
  },
  { name: 'grouping comma', raw: 1500, formatted: '1,500', expected: 1500 },
  {
    name: 'grouping dot and decimal comma',
    raw: 1500.25,
    formatted: '1.500,25',
    expected: 1500.25,
  },
  { name: 'currency prefix', raw: 800, formatted: '€800.00', expected: 800 },
  { name: 'explicit zero', raw: 0, formatted: '0,00 €', expected: 0 },
  { name: 'complete exponent text', raw: '5e2', formatted: '5e2', expected: 500 },
];

test.each(formats)('silent writer imports the raw value for $name', async ({
  raw,
  formatted,
  expected,
}) => {
  sheetValue(raw, formatted);
  expect(await silentSyncBudgets(TEST_CONN, groupId)).toBe(1);
  expect(storedLimit()).toBe(expected);
  expect(mockValuesGet.mock.calls[0]?.[0]).toMatchObject({
    valueRenderOption: 'UNFORMATTED_VALUE',
  });
  expect(logMock.error).not.toHaveBeenCalled();
  expect(logMock.warn).not.toHaveBeenCalled();
});

test.each(
  formats.slice(0, 3),
)('strict then silent sync does not flip limits or report another update for $name', async ({
  raw,
  formatted,
  expected,
}) => {
  storeLimit(100);
  sheetValue(raw, formatted);
  const first = await syncBudgetsDiff(groupId);
  expect(first.updated).toHaveLength(1);
  expect(storedLimit()).toBe(expected);

  expect(await silentSyncBudgets(TEST_CONN, groupId)).toBe(0);
  expect(storedLimit()).toBe(expected);
  const next = await syncBudgetsDiff(groupId);
  expect(next.updated).toEqual([]);
  expect(next.added).toEqual([]);
  expect(next.deleted).toEqual([]);
  expect(next.unchanged).toBe(1);
  expect(logMock.error).not.toHaveBeenCalled();
  expect(logMock.warn).not.toHaveBeenCalled();
});

test('a malformed raw limit is never imported by silent sync and still aborts strict deletion', async () => {
  storeLimit(900);
  sheetValue('800 EUR', '800 EUR');
  expect(await silentSyncBudgets(TEST_CONN, groupId)).toBe(0);
  expect(storedLimit()).toBe(900);
  expect(logMock.error).not.toHaveBeenCalled();
  await expect(syncBudgetsDiff(groupId)).rejects.toThrow(/limit must be a finite number/);
  expect(storedLimit()).toBe(900);
  expect(logMock.error).toHaveBeenCalled();
});
