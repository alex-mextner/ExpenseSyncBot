/** Monthly budget tabs (Jan..Dec) inside the expense spreadsheet */

import { google, type sheets_v4 } from 'googleapis';
import { type CurrencyCode, isSupportedCurrency } from '../../config/constants';
import { createLogger } from '../../utils/logger.ts';
import { MONTH_ABBREVS, type MonthAbbr } from './month-abbr';
import { authClient, type GoogleConn, withSheetsRetry } from './sheets-core';

const logger = createLogger('sheets');

// ── Monthly budget tab functions ────────────────────────────────────────────

export interface BudgetRow {
  category: string;
  limit: number;
  currency: CurrencyCode;
}

const MONTH_TAB_HEADERS = ['Category', 'Limit', 'Currency'];

interface SheetReadOptions {
  signal?: AbortSignal;
  /** Destructive sync must never interpret an unavailable source as empty. */
  strict?: boolean;
}

/**
 * Check if a monthly budget tab (e.g. "Mar") exists in the spreadsheet
 */
export async function monthTabExists(
  conn: GoogleConn,
  spreadsheetId: string,
  month: MonthAbbr,
  options?: SheetReadOptions,
): Promise<boolean> {
  try {
    options?.signal?.throwIfAborted();
    const auth = authClient(conn);
    const sheets = google.sheets({ version: 'v4', auth });
    const spreadsheet = await withSheetsRetry(
      () =>
        options?.signal
          ? sheets.spreadsheets.get({ spreadsheetId }, { signal: options.signal })
          : sheets.spreadsheets.get({ spreadsheetId }),
      `monthTabExists ${month}`,
      options?.signal ? { signal: options.signal } : undefined,
    );
    options?.signal?.throwIfAborted();
    return !!spreadsheet.data.sheets?.find((s) => s.properties?.title === month);
  } catch (err) {
    logger.error({ err }, `[SHEETS] monthTabExists failed for ${month}`);
    if (options?.strict || options?.signal?.aborted) throw err;
    return false;
  }
}

/**
 * Fetch all month-abbreviation tabs (e.g. "Jan", "Feb", …) present in the
 * spreadsheet with a single `spreadsheets.get` call. Used to avoid the N× per-
 * month `monthTabExists` probe that hits Sheets quota in bulk-sync loops.
 *
 * Rethrows underlying errors (including 429/403) so the caller can classify
 * or retry at a higher level — this is deliberate, unlike the defensive
 * catch in `monthTabExists`.
 */
export async function listMonthTabs(conn: GoogleConn, spreadsheetId: string): Promise<MonthAbbr[]> {
  const auth = authClient(conn);
  const sheets = google.sheets({ version: 'v4', auth });
  const spreadsheet = await withSheetsRetry(
    () => sheets.spreadsheets.get({ spreadsheetId }),
    'listMonthTabs',
  );
  const titles = new Set(
    spreadsheet.data.sheets
      ?.map((s) => s.properties?.title)
      .filter((t): t is string => typeof t === 'string') ?? [],
  );
  return MONTH_ABBREVS.filter((abbr) => titles.has(abbr));
}

/**
 * Create an empty monthly budget tab with header row (Category | Limit | Currency)
 */
export async function createEmptyMonthTab(
  conn: GoogleConn,
  spreadsheetId: string,
  month: MonthAbbr,
): Promise<void> {
  const auth = authClient(conn);
  const sheets = google.sheets({ version: 'v4', auth });

  const addResponse = await withSheetsRetry(
    () =>
      sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: {
          requests: [
            {
              addSheet: {
                properties: {
                  title: month,
                  gridProperties: { frozenRowCount: 1 },
                },
              },
            },
          ],
        },
      }),
    `createEmptyMonthTab.addSheet ${month}`,
  );

  const sheetId = addResponse.data.replies?.[0]?.addSheet?.properties?.sheetId;
  if (sheetId === undefined || sheetId === null) {
    throw new Error(
      `Failed to get sheetId for new month tab "${month}" in spreadsheet ${spreadsheetId}`,
    );
  }

  await withSheetsRetry(
    () =>
      sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: {
          requests: [
            {
              updateCells: {
                rows: [
                  {
                    values: MONTH_TAB_HEADERS.map((header) => ({
                      userEnteredValue: { stringValue: header },
                      userEnteredFormat: {
                        textFormat: { bold: true },
                        backgroundColor: { red: 0.9, green: 0.9, blue: 0.9 },
                      },
                    })),
                  },
                ],
                fields: 'userEnteredValue,userEnteredFormat',
                start: { sheetId, rowIndex: 0, columnIndex: 0 },
              },
            },
            {
              autoResizeDimensions: {
                dimensions: {
                  sheetId,
                  dimension: 'COLUMNS',
                  startIndex: 0,
                  endIndex: 3,
                },
              },
            },
          ],
        },
      }),
    `createEmptyMonthTab.format ${month}`,
  );

  logger.info(`[SHEETS] Created empty month tab: ${month}`);
}

/** Empty cells stay absent; errors and other non-scalar values remain invalid. */
function effectiveCellValue(cell?: sheets_v4.Schema$CellData): unknown {
  const value = cell?.effectiveValue;
  if (!value) return undefined;
  if (value.numberValue != null) return value.numberValue;
  if (value.stringValue != null) return value.stringValue;
  if (value.boolValue != null) return value.boolValue;
  return Object.keys(value).length === 0 ? undefined : value;
}

/** Category identity matches the formatted labels used by the existing Sheet writer. */
function budgetCategory(cell?: sheets_v4.Schema$CellData): string | null | undefined {
  const value = effectiveCellValue(cell);
  const label = cell?.formattedValue?.trim();
  if (!label && (value == null || (typeof value === 'string' && !value.trim()))) return undefined;
  const validValue =
    typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
  return validValue && label ? label : null;
}

/** Parse a raw scalar limit without accepting formatted or partially numeric text. */
function budgetLimit(value: unknown): number {
  const limitText = typeof value === 'string' ? value.trim() : '';
  const limit =
    typeof value === 'number'
      ? value
      : /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(limitText)
        ? Number(limitText)
        : Number.NaN;
  return limit;
}

function budgetCurrency(value: unknown): CurrencyCode | null {
  const currency =
    value == null ? 'EUR' : typeof value === 'string' ? value.trim().toUpperCase() || 'EUR' : null;
  return currency !== null && isSupportedCurrency(currency) ? currency : null;
}

function invalidBudgetRow(location: string, reason: string, strict: boolean): undefined {
  if (strict) throw new Error(`Invalid budget row ${location}: ${reason}`);
  return undefined;
}

/** A missing category is an unused row; categorized malformed rows must fail destructive sync. */
function parseBudgetRow(
  row: sheets_v4.Schema$RowData,
  location: string,
  strict: boolean,
): BudgetRow | undefined {
  const category = budgetCategory(row.values?.[0]);
  if (category === undefined) return undefined;
  if (category === null) {
    return invalidBudgetRow(
      location,
      'category must be text or a finite number with a displayed label',
      strict,
    );
  }
  const limit = budgetLimit(effectiveCellValue(row.values?.[1]));
  if (!Number.isFinite(limit)) {
    return invalidBudgetRow(location, 'limit must be a finite number', strict);
  }
  const currency = budgetCurrency(effectiveCellValue(row.values?.[2]));
  if (currency === null) {
    return invalidBudgetRow(location, 'currency must be a supported code', strict);
  }
  return { category, limit, currency };
}

/** Readers share raw monetary parsing; destructive sync rejects any malformed categorized row. */
function parseBudgetRows(
  rows: sheets_v4.Schema$RowData[],
  month: MonthAbbr,
  strict: boolean,
): BudgetRow[] {
  const parsed: BudgetRow[] = [];
  for (const [index, row] of rows.entries()) {
    const location = `${month}!A${index + 2}:C${index + 2}`;
    const budget = parseBudgetRow(row, location, strict);
    if (budget) parsed.push(budget);
  }
  return parsed;
}

/** Validate the requested snapshot before treating missing row data as an empty budget tab. */
function budgetSnapshotRows(
  sheets: sheets_v4.Schema$Spreadsheet['sheets'],
  month: MonthAbbr,
): sheets_v4.Schema$RowData[] {
  const sheet = sheets?.find((item) => item.properties?.title === month);
  const grid = sheet?.data?.[0];
  if (
    !Array.isArray(sheet?.data) ||
    sheet.data.length !== 1 ||
    !grid ||
    grid.startRow !== 1 ||
    (grid.startColumn ?? 0) !== 0 ||
    (grid.rowData !== undefined && !Array.isArray(grid.rowData))
  ) {
    throw new Error(
      `Invalid budget snapshot for ${month}!A2:C: requested grid is missing or incomplete`,
    );
  }
  // A present requested grid with no rowData is a legitimate empty range.
  return grid.rowData ?? [];
}

/**
 * Read all budget rows from a monthly tab
 */
export async function readMonthBudget(
  conn: GoogleConn,
  spreadsheetId: string,
  month: MonthAbbr,
  options?: SheetReadOptions,
): Promise<BudgetRow[]> {
  options?.signal?.throwIfAborted();
  const auth = authClient(conn);
  const sheets = google.sheets({ version: 'v4', auth });

  try {
    const request = {
      spreadsheetId,
      ranges: [`${month}!A2:C`],
      // One snapshot binds displayed category identity to exact monetary cell values.
      fields:
        'sheets(properties(title),data(startRow,startColumn,rowData(values(effectiveValue,formattedValue))))',
    };
    const response = await withSheetsRetry(
      () =>
        options?.signal
          ? sheets.spreadsheets.get(request, { signal: options.signal })
          : sheets.spreadsheets.get(request),
      `readMonthBudget ${month}`,
      options?.signal ? { signal: options.signal } : undefined,
    );
    options?.signal?.throwIfAborted();

    return parseBudgetRows(
      budgetSnapshotRows(response.data.sheets, month),
      month,
      options?.strict ?? false,
    );
  } catch (err) {
    logger.error({ err }, `[SHEETS] readMonthBudget failed for ${month}`);
    if (options?.strict || options?.signal?.aborted) throw err;
    return [];
  }
}

/**
 * Write or update a single budget row in a monthly tab (upsert by category).
 *
 * By default, defensively ensures the month tab exists before writing —
 * costs one extra `spreadsheets.get`. Callers that already guaranteed the
 * tab (e.g. via a single upfront `listMonthTabs` + selective
 * `createEmptyMonthTab`) should pass `{ ensureTab: false }` to skip the
 * redundant probe; this is what keeps the 60/min read quota from being
 * burned during bulk budget sync.
 */
export async function writeMonthBudgetRow(
  conn: GoogleConn,
  spreadsheetId: string,
  month: MonthAbbr,
  row: BudgetRow,
  options?: { ensureTab?: boolean },
): Promise<void> {
  const ensureTab = options?.ensureTab ?? true;
  if (ensureTab) {
    const tabExists = await monthTabExists(conn, spreadsheetId, month);
    if (!tabExists) {
      await createEmptyMonthTab(conn, spreadsheetId, month);
    }
  }

  const auth = authClient(conn);
  const sheets = google.sheets({ version: 'v4', auth });

  const response = await withSheetsRetry(
    () =>
      sheets.spreadsheets.values.get({
        spreadsheetId,
        range: `${month}!A2:C`,
      }),
    `writeMonthBudgetRow.get ${month}`,
  );

  const existingRows = response.data.values ?? [];
  let targetRow = -1;
  for (let i = 0; i < existingRows.length; i++) {
    if (
      (existingRows[i]?.[0] as string | undefined)?.toLowerCase() === row.category.toLowerCase()
    ) {
      targetRow = i + 2; // 1-indexed + header row
      break;
    }
  }

  const values = [[row.category, row.limit, row.currency]];

  if (targetRow !== -1) {
    await withSheetsRetry(
      () =>
        sheets.spreadsheets.values.update({
          spreadsheetId,
          range: `${month}!A${targetRow}:C${targetRow}`,
          valueInputOption: 'RAW',
          requestBody: { values },
        }),
      `writeMonthBudgetRow.update ${month}`,
    );
  } else {
    await withSheetsRetry(
      () =>
        sheets.spreadsheets.values.append({
          spreadsheetId,
          range: `${month}!A2:C`,
          valueInputOption: 'RAW',
          requestBody: { values },
        }),
      `writeMonthBudgetRow.append ${month}`,
    );
  }
}

/**
 * Clone a monthly tab from one spreadsheet to another (cross-spreadsheet supported).
 * Uses the Google Sheets copyTo API, then renames the resulting sheet.
 */
export async function cloneMonthTab(
  conn: GoogleConn,
  sourceSpreadsheetId: string,
  sourceMonth: MonthAbbr,
  targetSpreadsheetId: string,
  targetMonth: MonthAbbr,
): Promise<void> {
  const auth = authClient(conn);
  const sheets = google.sheets({ version: 'v4', auth });

  // Find source sheet ID
  const sourceSpreadsheet = await withSheetsRetry(
    () => sheets.spreadsheets.get({ spreadsheetId: sourceSpreadsheetId }),
    `cloneMonthTab.getSource ${sourceMonth}`,
  );
  const sourceSheet = sourceSpreadsheet.data.sheets?.find(
    (s) => s.properties?.title === sourceMonth,
  );
  const sourceSheetId = sourceSheet?.properties?.sheetId;
  if (sourceSheetId === undefined || sourceSheetId === null) {
    throw new Error(`Source tab "${sourceMonth}" not found in ${sourceSpreadsheetId}`);
  }

  // Copy sheet to target spreadsheet
  const copyResponse = await withSheetsRetry(
    () =>
      sheets.spreadsheets.sheets.copyTo({
        spreadsheetId: sourceSpreadsheetId,
        sheetId: sourceSheetId,
        requestBody: { destinationSpreadsheetId: targetSpreadsheetId },
      }),
    `cloneMonthTab.copyTo ${sourceMonth}`,
  );

  const newSheetId = copyResponse.data.sheetId;
  if (newSheetId === undefined || newSheetId === null) {
    throw new Error('copyTo did not return a sheetId');
  }

  // Rename the copied sheet to targetMonth
  await withSheetsRetry(
    () =>
      sheets.spreadsheets.batchUpdate({
        spreadsheetId: targetSpreadsheetId,
        requestBody: {
          requests: [
            {
              updateSheetProperties: {
                properties: { sheetId: newSheetId, title: targetMonth },
                fields: 'title',
              },
            },
          ],
        },
      }),
    `cloneMonthTab.rename ${targetMonth}`,
  );

  logger.info(`[SHEETS] Cloned ${sourceMonth} → ${targetMonth}`);
}
