/** Strict Sheets parsing must finish before any destructive budget diff is applied. */
import { afterEach, beforeEach, expect, mock, setSystemTime, test } from 'bun:test';
import {
  budgetGridResponse,
  logMock,
  mockSpreadsheetsGet,
  resetSheetsMocks,
  TEST_CONN,
  TEST_SPREADSHEET,
} from '../../services/google/sheets-test-support';

const existingBudgets = [
  { id: 11, category: 'Food', month: '2026-03', limit_amount: 500, currency: 'EUR' },
  { id: 12, category: 'Rent', month: '2026-03', limit_amount: 800, currency: 'EUR' },
];
const importFromSheet = mock((_input: unknown) => ({}));
const deleteLocal = mock((_id: number) => undefined);
const createCategory = mock((_input: unknown) => undefined);
const transaction = mock(<T>(fn: () => T): T => fn());

mock.module('../../database', () => ({
  database: {
    groups: { findById: () => ({ id: 41, google_refresh_token: 'synthetic-token' }) },
    groupSpreadsheets: { getByYear: () => TEST_SPREADSHEET },
    categories: { exists: () => true, create: createCategory },
    budgets: {
      findByGroupCategoryMonth: (_groupId: number, category: string) =>
        existingBudgets.find((budget) => budget.category === category) ?? null,
      getAllBudgetsForMonth: () => existingBudgets,
    },
    transaction,
  },
}));
mock.module('../../services/budget-manager', () => ({
  getBudgetManager: () => ({ importFromSheet, deleteLocal }),
}));
mock.module('../../services/bank/telegram-sender', () => ({
  sendMessage: mock(async () => ({ message_id: 1 })),
  withChatContext: async <T>(_chatId: number, _threadId: number | null, fn: () => Promise<T>) =>
    fn(),
}));

const { syncBudgetsDiff } = await import('./budget-sync');
const { readMonthBudget } = await import('../../services/google/sheets');

beforeEach(() => {
  resetSheetsMocks();
  importFromSheet.mockClear();
  deleteLocal.mockClear();
  createCategory.mockClear();
  transaction.mockClear();
  setSystemTime(new Date('2026-03-15T12:00:00Z'));
  mockSpreadsheetsGet.mockResolvedValue({
    data: { sheets: [{ properties: { sheetId: 4, title: 'Mar' } }] },
  });
});
afterEach(() => setSystemTime());

const malformedRows: Array<{ name: string; row: unknown[] }> = [
  { name: 'currency-prefixed limit', row: ['Rent', '€500', 'EUR'] },
  { name: 'currency-suffixed limit', row: ['Rent', '500 EUR', 'EUR'] },
  { name: 'omitted trailing limit', row: ['Rent'] },
  { name: 'empty limit', row: ['Rent', '', 'EUR'] },
  { name: 'whitespace limit', row: ['Rent', '  ', 'EUR'] },
  { name: 'non-finite text limit', row: ['Rent', 'Infinity', 'EUR'] },
  { name: 'non-finite numeric limit', row: ['Rent', Number.POSITIVE_INFINITY, 'EUR'] },
  { name: 'overflowed numeric text', row: ['Rent', '1e309', 'EUR'] },
  { name: 'boolean limit', row: ['Rent', true, 'EUR'] },
  { name: 'unsupported currency', row: ['Rent', '800', 'XYZ'] },
  { name: 'boolean category', row: [true, 800, 'EUR'] },
  { name: 'NaN category', row: [Number.NaN, 800, 'EUR'] },
  { name: 'infinite category', row: [Number.POSITIVE_INFINITY, 800, 'EUR'] },
  { name: 'object category', row: [{ label: 'Rent' }, 800, 'EUR'] },
  { name: 'error category', row: [{ errorValue: { type: 'REF' } }, 800, 'EUR'] },
  { name: 'error limit', row: ['Rent', { errorValue: { type: 'DIVIDE_BY_ZERO' } }, 'EUR'] },
  { name: 'error currency', row: ['Rent', 800, { errorValue: { type: 'REF' } }] },
];

test.each(malformedRows)('$name aborts the source snapshot before any budget mutation', async ({
  row,
}) => {
  mockSpreadsheetsGet.mockResolvedValue(budgetGridResponse('Mar', [['Food', '500', 'EUR'], row]));
  const result = await syncBudgetsDiff(41).then(
    (value) => ({ value, error: null }),
    (error: unknown) => ({ value: null, error }),
  );
  expect(deleteLocal).not.toHaveBeenCalled();
  expect(importFromSheet).not.toHaveBeenCalled();
  expect(createCategory).not.toHaveBeenCalled();
  expect(transaction).not.toHaveBeenCalled();
  expect(result.error).toBeInstanceOf(Error);
  expect(result.value).toBeNull();
  expect(logMock.error).toHaveBeenCalled();
});

test('strict parsing retains finite numeric cells, decimal text and explicit zero limits', async () => {
  mockSpreadsheetsGet.mockResolvedValue(
    budgetGridResponse('Mar', [
      [' Food ', 500.25, ' EUR '],
      ['Transport', ' 25.50 ', 'RSD'],
      ['ZeroNumber', 0, 'EUR'],
      ['ZeroText', '0', 'EUR'],
      ['Exponent', '5e2'],
      ['DefaultCurrency', '2.5', ''],
      [],
      ['  ', 'invalid'],
    ]),
  );
  expect(await readMonthBudget(TEST_CONN, TEST_SPREADSHEET, 'Mar', { strict: true })).toEqual([
    { category: 'Food', limit: 500.25, currency: 'EUR' },
    { category: 'Transport', limit: 25.5, currency: 'RSD' },
    { category: 'ZeroNumber', limit: 0, currency: 'EUR' },
    { category: 'ZeroText', limit: 0, currency: 'EUR' },
    { category: 'Exponent', limit: 500, currency: 'EUR' },
    { category: 'DefaultCurrency', limit: 2.5, currency: 'EUR' },
  ]);
});

test('non-strict readers skip malformed rows without accepting numeric prefixes', async () => {
  mockSpreadsheetsGet.mockResolvedValue(
    budgetGridResponse('Mar', [
      ['Food', '500', 'EUR'],
      ['Rent', '€500', 'EUR'],
      ['Missing'],
      ['Legacy', '12 EUR', 'EUR'],
    ]),
  );
  expect(await readMonthBudget(TEST_CONN, TEST_SPREADSHEET, 'Mar')).toEqual([
    { category: 'Food', limit: 500, currency: 'EUR' },
  ]);
});

function mockBudgetValueRendering(formattedRows: unknown[][], rawRows: unknown[][]): void {
  mockSpreadsheetsGet.mockResolvedValue(budgetGridResponse('Mar', rawRows, formattedRows));
}

test.each([
  false,
  true,
])('strict sync reads numeric limits independently of currency/locale display formats (signal: %s)', async (withSignal) => {
  mockBudgetValueRendering(
    [
      ['Food', '500,25 €', 'EUR'],
      ['Rent', '€800.00', 'EUR'],
      ['Zero', '0,00 €', 'EUR'],
    ],
    [
      ['Food', 500.25, 'EUR'],
      ['Rent', 800, 'EUR'],
      ['Zero', 0, 'EUR'],
    ],
  );
  const signal = withSignal ? new AbortController().signal : undefined;
  const result = await syncBudgetsDiff(41, signal);

  expect(result.updated).toEqual([
    { month: '2026-03', category: 'Food', limit: 500.25, currency: 'EUR', oldLimit: 500 },
  ]);
  expect(result.added).toEqual([{ month: '2026-03', category: 'Zero', limit: 0, currency: 'EUR' }]);
  expect(result.unchanged).toBe(1);
  expect(result.deleted).toEqual([]);
  expect(deleteLocal).not.toHaveBeenCalled();
  expect(importFromSheet).toHaveBeenCalledTimes(2);
  expect(importFromSheet).toHaveBeenCalledWith({
    groupId: 41,
    category: 'Food',
    month: '2026-03',
    amount: 500.25,
    currency: 'EUR',
  });
  expect(importFromSheet).toHaveBeenCalledWith({
    groupId: 41,
    category: 'Zero',
    month: '2026-03',
    amount: 0,
    currency: 'EUR',
  });
  expect(mockSpreadsheetsGet.mock.calls.at(-1)?.[0]).toEqual({
    spreadsheetId: TEST_SPREADSHEET,
    ranges: ['Mar!A2:C'],
    fields:
      'sheets(properties(title),data(startRow,startColumn,rowData(values(effectiveValue,formattedValue))))',
  });
  if (signal) expect(mockSpreadsheetsGet.mock.calls.at(-1)?.[1]).toEqual({ signal });
  else expect(mockSpreadsheetsGet.mock.calls.at(-1)).toHaveLength(1);
});

test('non-strict reads request raw values and skip malformed text limits', async () => {
  mockBudgetValueRendering(
    [
      ['Food', '500', 'EUR'],
      ['Rent', '€800.00', 'EUR'],
      ['Legacy', '12 EUR', 'EUR'],
    ],
    [
      ['Food', 500, 'EUR'],
      ['Rent', 800, 'EUR'],
      ['Legacy', '12 EUR', 'EUR'],
    ],
  );

  expect(await readMonthBudget(TEST_CONN, TEST_SPREADSHEET, 'Mar')).toEqual([
    { category: 'Food', limit: 500, currency: 'EUR' },
    { category: 'Rent', limit: 800, currency: 'EUR' },
  ]);
  expect(mockSpreadsheetsGet.mock.calls.at(-1)?.[0]).toEqual({
    spreadsheetId: TEST_SPREADSHEET,
    ranges: ['Mar!A2:C'],
    fields:
      'sheets(properties(title),data(startRow,startColumn,rowData(values(effectiveValue,formattedValue))))',
  });
});

test('a categorized raw text limit still aborts strict sync before any destructive diff', async () => {
  mockBudgetValueRendering(
    [
      ['Food', '€500.25', 'EUR'],
      ['Rent', '800 EUR', 'EUR'],
    ],
    [
      ['Food', 500.25, 'EUR'],
      ['Rent', '800 EUR', 'EUR'],
    ],
  );

  await expect(syncBudgetsDiff(41)).rejects.toThrow(/limit must be a finite number/);
  expect(deleteLocal).not.toHaveBeenCalled();
  expect(importFromSheet).not.toHaveBeenCalled();
  expect(createCategory).not.toHaveBeenCalled();
  expect(transaction).not.toHaveBeenCalled();
  expect(logMock.error).toHaveBeenCalled();
});
