/** Auto-sync reads must distinguish unavailable Sheets from genuinely empty data. */
import { beforeEach, expect, test } from 'bun:test';
import {
  logMock,
  mockSpreadsheetsGet,
  mockValuesGet,
  resetSheetsMocks,
  TEST_CONN,
  TEST_SPREADSHEET,
} from './sheets-test-support';

const { monthTabExists, readMonthBudget, readExpensesFromSheet } = await import('./sheets');
beforeEach(resetSheetsMocks);

test('strict month lookup propagates a failed read instead of reporting an absent month', async () => {
  const error = new Error('Sheets unavailable');
  mockSpreadsheetsGet.mockRejectedValue(error);
  await expect(monthTabExists(TEST_CONN, TEST_SPREADSHEET, 'Nov', { strict: true })).rejects.toBe(
    error,
  );
});

test('strict budget read propagates a failed read instead of an empty deletion snapshot', async () => {
  const error = new Error('Sheets unavailable');
  mockSpreadsheetsGet.mockRejectedValue(error);
  await expect(readMonthBudget(TEST_CONN, TEST_SPREADSHEET, 'Nov', { strict: true })).rejects.toBe(
    error,
  );
  expect(logMock.error).toHaveBeenCalled();
});

test('expense source forwards cancellation and refuses a response received after abort', async () => {
  const controller = new AbortController();
  let requestOptions: unknown;
  mockValuesGet.mockImplementation(async (_params, options) => {
    requestOptions = options;
    controller.abort(new Error('expired sync'));
    return { data: { values: [] } };
  });
  await expect(
    readExpensesFromSheet(TEST_CONN, TEST_SPREADSHEET, controller.signal),
  ).rejects.toThrow('expired sync');
  expect(requestOptions).toMatchObject({ signal: controller.signal });
});

test('budget source forwards cancellation and refuses a response received after abort', async () => {
  const controller = new AbortController();
  let requestOptions: unknown;
  mockSpreadsheetsGet.mockImplementation(async (_params, options) => {
    requestOptions = options;
    controller.abort(new Error('expired sync'));
    return { data: { sheets: [] } };
  });
  await expect(
    readMonthBudget(TEST_CONN, TEST_SPREADSHEET, 'Nov', {
      strict: true,
      signal: controller.signal,
    }),
  ).rejects.toThrow('expired sync');
  expect(requestOptions).toMatchObject({ signal: controller.signal });
  expect(logMock.error).toHaveBeenCalled();
});
