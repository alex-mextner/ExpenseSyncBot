/** Raw budget values stay consistent across strict and silent writers despite Sheet formatting. */
import { afterAll, afterEach, beforeEach, expect, mock, setSystemTime, test } from 'bun:test';
import type { sheets_v4 } from 'googleapis';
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

function sheetValue(
  raw: number | string,
  formatted: string,
  category: { raw: number | string; formatted: string } = { raw: 'Food', formatted: 'Food' },
): void {
  mockSpreadsheetsGet.mockResolvedValue({
    data: {
      sheets: [
        {
          properties: { sheetId: 4, title: 'Mar' },
          data: [
            {
              startRow: 1,
              rowData: [
                {
                  values: [
                    {
                      effectiveValue:
                        typeof category.raw === 'number'
                          ? { numberValue: category.raw }
                          : { stringValue: category.raw },
                      formattedValue: category.formatted,
                    },
                    {
                      effectiveValue:
                        typeof raw === 'number' ? { numberValue: raw } : { stringValue: raw },
                      formattedValue: formatted,
                    },
                    { effectiveValue: { stringValue: 'EUR' }, formattedValue: 'EUR' },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  });
  mockValuesGet.mockImplementation(async (request: unknown) => {
    const unformatted =
      request !== null &&
      typeof request === 'object' &&
      'valueRenderOption' in request &&
      request.valueRenderOption === 'UNFORMATTED_VALUE';
    return {
      data: {
        values: [
          [unformatted ? category.raw : category.formatted, unformatted ? raw : formatted, 'EUR'],
        ],
      },
    };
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
  expect(mockSpreadsheetsGet.mock.calls.at(-1)?.[0]).toMatchObject({
    spreadsheetId: TEST_SPREADSHEET,
    ranges: ['Mar!A2:C'],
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

test.each([
  { name: 'date', raw: 46096, formatted: '15.03.2026' },
  { name: 'percentage', raw: 0.15, formatted: '15%' },
  { name: 'grouped number', raw: 2025, formatted: '2,025' },
])('strict and silent sync preserve an existing $name category identity', async (category) => {
  const existing = budgets.setBudget({
    group_id: groupId,
    category: category.formatted,
    month: '2026-03',
    limit_amount: 100,
    currency: 'EUR',
  });
  const absent = budgets.setBudget({
    group_id: groupId,
    category: 'Removed',
    month: '2026-03',
    limit_amount: 90,
    currency: 'EUR',
  });
  const otherMonth = budgets.setBudget({
    group_id: groupId,
    category: category.formatted,
    month: '2026-02',
    limit_amount: 75,
    currency: 'EUR',
  });
  sheetValue(500.25, '500,25 €', category);

  const first = await syncBudgetsDiff(groupId);
  expect(budgets.findById(existing.id)).toMatchObject({
    category: category.formatted,
    month: '2026-03',
    limit_amount: 500.25,
    currency: 'EUR',
  });
  expect(budgets.getAllBudgetsForMonth(groupId, '2026-03').map((row) => row.category)).toEqual([
    category.formatted,
  ]);
  expect(first.added).toEqual([]);
  expect(first.updated).toEqual([
    {
      month: '2026-03',
      category: category.formatted,
      limit: 500.25,
      currency: 'EUR',
      oldLimit: 100,
    },
  ]);
  expect(first.deleted).toEqual([
    { month: '2026-03', category: 'Removed', limit: 90, currency: 'EUR' },
  ]);
  expect(budgets.findById(absent.id)).toBeNull();
  expect(budgets.findById(otherMonth.id)).toMatchObject({
    category: category.formatted,
    limit_amount: 75,
  });

  expect(await silentSyncBudgets(TEST_CONN, groupId)).toBe(0);
  const next = await syncBudgetsDiff(groupId);
  expect(next.added).toEqual([]);
  expect(next.updated).toEqual([]);
  expect(next.deleted).toEqual([]);
  expect(next.unchanged).toBe(1);
  expect(budgets.findById(existing.id)).toMatchObject({
    category: category.formatted,
    limit_amount: 500.25,
  });
  expect(logMock.error).not.toHaveBeenCalled();
  expect(logMock.warn).not.toHaveBeenCalled();
});

const incompleteSnapshots: { name: string; data: sheets_v4.Schema$Spreadsheet }[] = [
  { name: 'missing sheets', data: {} },
  { name: 'empty sheets list', data: { sheets: [] } },
  {
    name: 'a different sheet',
    data: { sheets: [{ properties: { title: 'Apr' }, data: [{ startRow: 1 }] }] },
  },
  { name: 'missing grid data', data: { sheets: [{ properties: { title: 'Mar' } }] } },
  { name: 'empty grid data list', data: { sheets: [{ properties: { title: 'Mar' }, data: [] }] } },
  {
    name: 'a partial column range',
    data: { sheets: [{ properties: { title: 'Mar' }, data: [{ startRow: 1, startColumn: 1 }] }] },
  },
  {
    name: 'a shifted row range',
    data: { sheets: [{ properties: { title: 'Mar' }, data: [{ startRow: 2 }] }] },
  },
];

test.each(
  incompleteSnapshots,
)('$name is not an empty budget snapshot and cannot delete stored budgets', async ({ data }) => {
  storeLimit(900);
  mockSpreadsheetsGet
    .mockResolvedValueOnce({ data: { sheets: [{ properties: { sheetId: 4, title: 'Mar' } }] } })
    .mockResolvedValue({ data });
  mockValuesGet.mockResolvedValue({ data: { values: [] } });
  const outcome = await syncBudgetsDiff(groupId).then(
    () => ({ error: null }),
    (error: unknown) => ({ error }),
  );
  expect(storedLimit()).toBe(900);
  expect(outcome.error).toBeInstanceOf(Error);
  expect(logMock.error).toHaveBeenCalled();
});

test('a successfully read empty requested grid still reconciles deleted budgets', async () => {
  storeLimit(900);
  mockSpreadsheetsGet.mockResolvedValue({
    data: { sheets: [{ properties: { title: 'Mar' }, data: [{ startRow: 1 }] }] },
  });
  mockValuesGet.mockResolvedValue({ data: { values: [] } });
  const result = await syncBudgetsDiff(groupId);
  expect(result.deleted).toEqual([
    { month: '2026-03', category: 'Food', limit: 900, currency: 'EUR' },
  ]);
  expect(storedLimit()).toBeUndefined();
  expect(logMock.error).not.toHaveBeenCalled();
  expect(logMock.warn).not.toHaveBeenCalled();
});
