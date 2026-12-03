/** Formatted budget category labels must survive reads and updates with exact numeric limits. */
import { beforeEach, expect, test } from 'bun:test';
import type { sheets_v4 } from 'googleapis';
import {
  logMock,
  mockSpreadsheetsGet,
  mockValuesAppend,
  mockValuesGet,
  mockValuesUpdate,
  resetSheetsMocks,
  TEST_CONN,
  TEST_SPREADSHEET,
} from './sheets-test-support';

const { readMonthBudget, writeMonthBudgetRow } = await import('./sheets-month-tabs');

// One synthetic API snapshot: the empty row also checks the writer's row alignment.
const rowData: sheets_v4.Schema$RowData[] = [
  {
    values: [
      { effectiveValue: { numberValue: 46096 }, formattedValue: '15.03.2026' },
      { effectiveValue: { numberValue: 500.25 }, formattedValue: '500,25 €' },
      { effectiveValue: { stringValue: 'EUR' }, formattedValue: 'EUR' },
    ],
  },
  {},
  {
    values: [
      { effectiveValue: { numberValue: 0.15 }, formattedValue: '15%' },
      { effectiveValue: { numberValue: 0 }, formattedValue: '0,00 €' },
      { effectiveValue: { stringValue: 'EUR' }, formattedValue: 'EUR' },
    ],
  },
  {
    values: [
      { effectiveValue: { numberValue: 2025 }, formattedValue: '2,025' },
      { effectiveValue: { numberValue: 1500.25 }, formattedValue: '1.500,25 RSD' },
      { effectiveValue: { stringValue: 'RSD' }, formattedValue: 'RSD' },
    ],
  },
];

beforeEach(() => {
  resetSheetsMocks();
  mockSpreadsheetsGet.mockResolvedValue({
    data: {
      sheets: [{ properties: { title: 'Apr' }, data: [{ startRow: 1, rowData }] }],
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
        values: unformatted
          ? [[46096, 500.25, 'EUR'], [], [0.15, 0, 'EUR'], [2025, 1500.25, 'RSD']]
          : [
              ['15.03.2026', '500,25 €', 'EUR'],
              [],
              ['15%', '0,00 €', 'EUR'],
              ['2,025', '1.500,25 RSD', 'RSD'],
            ],
      },
    };
  });
});

test.each([
  false,
  true,
])('keeps displayed numeric category identity and raw limits in one snapshot (strict: %s)', async (strict) => {
  const signal = new AbortController().signal;
  expect(await readMonthBudget(TEST_CONN, TEST_SPREADSHEET, 'Apr', { strict, signal })).toEqual([
    { category: '15.03.2026', limit: 500.25, currency: 'EUR' },
    { category: '15%', limit: 0, currency: 'EUR' },
    { category: '2,025', limit: 1500.25, currency: 'RSD' },
  ]);
  expect(mockSpreadsheetsGet.mock.calls).toEqual([
    [
      {
        spreadsheetId: TEST_SPREADSHEET,
        ranges: ['Apr!A2:C'],
        fields:
          'sheets(properties(title),data(startRow,startColumn,rowData(values(effectiveValue,formattedValue))))',
      },
      { signal },
    ],
  ]);
  expect(mockValuesGet).not.toHaveBeenCalled();
  expect(logMock.error).not.toHaveBeenCalled();
  expect(logMock.warn).not.toHaveBeenCalled();
});

test('a budget read writes back to each existing formatted category row instead of appending duplicates', async () => {
  const rows = await readMonthBudget(TEST_CONN, TEST_SPREADSHEET, 'Apr', { strict: true });
  for (const row of rows) {
    await writeMonthBudgetRow(TEST_CONN, TEST_SPREADSHEET, 'Apr', row, { ensureTab: false });
  }
  expect(mockValuesAppend).not.toHaveBeenCalled();
  expect(mockValuesUpdate.mock.calls.map((call) => call[0])).toEqual([
    {
      spreadsheetId: TEST_SPREADSHEET,
      range: 'Apr!A2:C2',
      valueInputOption: 'RAW',
      requestBody: { values: [['15.03.2026', 500.25, 'EUR']] },
    },
    {
      spreadsheetId: TEST_SPREADSHEET,
      range: 'Apr!A4:C4',
      valueInputOption: 'RAW',
      requestBody: { values: [['15%', 0, 'EUR']] },
    },
    {
      spreadsheetId: TEST_SPREADSHEET,
      range: 'Apr!A5:C5',
      valueInputOption: 'RAW',
      requestBody: { values: [['2,025', 1500.25, 'RSD']] },
    },
  ]);
  expect(logMock.error).not.toHaveBeenCalled();
  expect(logMock.warn).not.toHaveBeenCalled();
});
