// Single entry point for writing expenses to Google Sheets + local database

import type { CurrencyCode } from '../config/constants';
import type { ExpenseRepository } from '../database/repositories/expense.repository';
import type { ExpenseItemsRepository } from '../database/repositories/expense-items.repository';
import type { GroupRepository } from '../database/repositories/group.repository';
import type { GroupSpreadsheetRepository } from '../database/repositories/group-spreadsheet.repository';
import type { Expense } from '../database/types';
import { createLogger } from '../utils/logger.ts';
import type { ExpenseRowData, GoogleConn } from './google/sheets';

let _instance: ExpenseRecorder | null = null;

/**
 * Get the singleton ExpenseRecorder wired with real production deps.
 * Lazily created on first call to avoid import-order issues.
 */
export function getExpenseRecorder(): RecorderApi {
  if (!_instance) {
    // Lazy-import to break circular dependency chains
    const { database } = require('../database');
    const {
      appendExpenseRow,
      appendExpenseRows,
      findAndDeleteExpenseRow,
    } = require('./google/sheets');
    const { convertToEUR, getExchangeRate } = require('./currency/converter');

    _instance = new ExpenseRecorder({
      groups: database.groups,
      expenses: database.expenses,
      expenseItems: database.expenseItems,
      groupSpreadsheets: database.groupSpreadsheets,
      sheetWriter: { appendExpenseRow, appendExpenseRows, findAndDeleteExpenseRow },
      eurConverter: { convertToEUR, getExchangeRate },
      runInTransaction: (fn: () => void) => database.transaction(fn),
    });
  }
  return _instance;
}

const logger = createLogger('expense-recorder');

/**
 * Identifying fields used to locate a sheet row when DELETING an expense.
 *
 * Notes on fields:
 * - EUR amount is intentionally excluded — sheet stores it as an INDIRECT
 *   formula, so the recomputed value can drift from DB-stored eur_amount
 *   across exchange-rate changes.
 * - Comment IS included (unlike the dedup key used in sync's
 *   pushMissingExpensesToSheet, which uses only (date, category, amount,
 *   currency)). The reason for asymmetry: push-dedup should be fuzzy —
 *   "don't duplicate-push an expense that's already in the sheet even with
 *   a different comment". Delete, in contrast, should be precise — "remove
 *   THIS particular row, not an unrelated expense that happens to share
 *   date+category+amount".
 * - If multiple rows match, the first (topmost) one wins. Repeated delete
 *   calls handle duplicate scenarios naturally.
 */
export interface DeleteRowCriteria {
  date: string;
  category: string;
  comment: string;
  amount: number;
  currency: CurrencyCode;
}

/**
 * Abstraction over Google Sheets writes — injected for testability.
 * `appendExpenseRow` is used for single-row writes (manual expenses).
 * `appendExpenseRows` is used for multi-row batch writes (receipts) — one API call
 * regardless of row count, so the Google Sheets 60 writes/min/user quota isn't
 * exhausted by large receipts.
 * `findAndDeleteExpenseRow` removes a single matching row from the sheet —
 * symmetric counterpart to append, used by AI delete_expense and any future
 * delete UX. Returns the 1-based row index that was deleted, or null if no
 * matching row was found.
 */
export interface SheetWriter {
  appendExpenseRow(conn: GoogleConn, spreadsheetId: string, data: ExpenseRowData): Promise<void>;
  appendExpenseRows(conn: GoogleConn, spreadsheetId: string, rows: ExpenseRowData[]): Promise<void>;
  findAndDeleteExpenseRow(
    conn: GoogleConn,
    spreadsheetId: string,
    criteria: DeleteRowCriteria,
  ): Promise<{ deletedRowIndex: number | null }>;
}

/**
 * Abstraction over EUR conversion — injected for testability
 */
export interface EurConverter {
  convertToEUR(amount: number, fromCurrency: CurrencyCode): number;
  getExchangeRate(currency: CurrencyCode): number;
}

/**
 * Input for recording a single expense
 */
export interface RecordExpenseData {
  date: string;
  category: string;
  comment: string;
  amount: number;
  currency: CurrencyCode;
}

/** Writes the local row inside the proposal's existing SQLite transaction; delivery is separate. */
export function recordBankProposalExpense(
  expenses: Pick<ExpenseRepository, 'create'>,
  groupId: number,
  userId: number,
  data: RecordExpenseData,
  eurAmount: number,
): Expense {
  if (
    !Number.isFinite(data.amount) ||
    data.amount <= 0 ||
    !Number.isFinite(eurAmount) ||
    eurAmount < 0
  ) {
    throw new Error('Bank proposal amounts must be finite and positive');
  }
  return expenses.create({ group_id: groupId, user_id: userId, ...data, eur_amount: eurAmount });
}
/**
 * Input for recording a receipt item (one physical line on the receipt)
 */
export interface RecordReceiptItem {
  name: string;
  nameOriginal?: string | null;
  quantity: number;
  price: number;
  total: number;
  currency: CurrencyCode;
  category: string;
}

/**
 * Input for recording a full receipt. Receipt items are grouped by category
 * into one expense per category. The `date` is the receipt date (from the
 * receipt itself, not today) and applies to every created expense.
 *
 * Exactly one of `receiptId` or `receiptFileId` may be passed — they target
 * different linking strategies (`receipts` table row vs Telegram `file_id`
 * directly). Both may also be null for anonymous flows.
 */
export interface RecordReceiptData {
  date: string;
  items: RecordReceiptItem[];
  receiptId?: number | null;
  receiptFileId?: string | null;
}

/**
 * Result of recording an expense
 */
export interface RecordExpenseResult {
  expense: Expense;
  eurAmount: number;
}

/**
 * Result of recording a receipt. `expenses` contains one row per category
 * that had items (aligned with sheet writes). `categoriesAffected` is a
 * deduplicated list of categories — convenient for downstream budget checks.
 */
export interface RecordReceiptResult {
  expenses: RecordExpenseResult[];
  categoriesAffected: string[];
}

interface ExpenseRecorderDeps {
  groups: GroupRepository;
  expenses: ExpenseRepository;
  expenseItems: ExpenseItemsRepository;
  /**
   * Needed so delete (and future per-year writes) can target the correct
   * spreadsheet by the expense's year — not the group's current-year sheet.
   */
  groupSpreadsheets: GroupSpreadsheetRepository;
  sheetWriter: SheetWriter;
  eurConverter: EurConverter;
  /**
   * Synchronous transaction wrapper. Production passes `database.transaction`;
   * tests pass a no-op that just invokes the callback (bun:sqlite in-memory
   * DBs support transactions but tests already create isolated DBs per file).
   */
  runInTransaction: (fn: () => void) => void;
}

/**
 * Build amounts record mapping each enabled currency to amount or null
 */
export function buildAmountsRecord(
  amount: number,
  currency: CurrencyCode,
  enabledCurrencies: CurrencyCode[],
): Record<string, number | null> {
  const amounts: Record<string, number | null> = {};
  for (const code of enabledCurrencies) {
    amounts[code] = code === currency ? amount : null;
  }
  return amounts;
}

/**
 * Build the full comment string for a receipt-derived expense. All items
 * for the category are listed with quantity and price. No truncation —
 * callers are responsible for truncating when displaying in Telegram.
 */
export function buildReceiptComment(items: RecordReceiptItem[]): string {
  const parts = items.map((i) => `${i.name} (${i.quantity}x${i.price})`);
  return `Чек: ${parts.join(', ')}`;
}

/**
 * Public API surface of ExpenseRecorder — use this interface for DI and testing
 */
export interface RecorderApi {
  record(groupId: number, userId: number, data: RecordExpenseData): Promise<RecordExpenseResult>;
  recordReceipt(
    groupId: number,
    userId: number,
    data: RecordReceiptData,
  ): Promise<RecordReceiptResult>;
  pushToSheet(
    groupId: number,
    expenseList: Expense[],
    options?: { spreadsheetId: string },
  ): Promise<void>;
  deleteFromSheet(
    groupId: number,
    expense: Expense,
    options?: { spreadsheetId: string },
  ): Promise<{ deletedRowIndex: number | null }>;
}

/**
 * Consolidates all expense writing: EUR conversion, sheet append, DB insert.
 * All callers (message handler, receipt handler, push) go through this service.
 */
export class ExpenseRecorder implements RecorderApi {
  private groups: GroupRepository;
  private expenses: ExpenseRepository;
  private expenseItems: ExpenseItemsRepository;
  private groupSpreadsheets: GroupSpreadsheetRepository;
  private sheetWriter: SheetWriter;
  private eurConverter: EurConverter;
  private runInTransaction: (fn: () => void) => void;

  constructor(deps: ExpenseRecorderDeps) {
    this.groups = deps.groups;
    this.expenses = deps.expenses;
    this.expenseItems = deps.expenseItems;
    this.groupSpreadsheets = deps.groupSpreadsheets;
    this.sheetWriter = deps.sheetWriter;
    this.eurConverter = deps.eurConverter;
    this.runInTransaction = deps.runInTransaction;
  }

  /**
   * Record a single expense to Google Sheets + local DB
   */
  async record(
    groupId: number,
    userId: number,
    data: RecordExpenseData,
  ): Promise<RecordExpenseResult> {
    const { conn, spreadsheetId, enabledCurrencies } = this.resolveWriteConfigForDate(
      groupId,
      data.date,
    );

    const rate = this.eurConverter.getExchangeRate(data.currency);
    const eurAmount = this.eurConverter.convertToEUR(data.amount, data.currency);
    const amounts = buildAmountsRecord(data.amount, data.currency, enabledCurrencies);

    // Write to Google Sheets if connected
    if (conn && spreadsheetId) {
      logger.info({ data: { ...data, eurAmount, rate } }, `[RECORD] Writing expense to sheet`);

      await this.sheetWriter.appendExpenseRow(conn, spreadsheetId, {
        date: data.date,
        category: data.category,
        comment: data.comment,
        amounts,
        eurAmount,
        rate,
      });
    } else {
      logger.info(
        { data: { ...data, eurAmount, rate } },
        `[RECORD] Saving expense locally (no Google Sheets)`,
      );
    }

    const expense = this.expenses.create({
      group_id: groupId,
      user_id: userId,
      date: data.date,
      category: data.category,
      comment: data.comment,
      amount: data.amount,
      currency: data.currency,
      eur_amount: eurAmount,
    });

    logger.info(
      `[RECORD] Expense ${expense.id} saved (${data.amount} ${data.currency} → ${eurAmount} EUR)`,
    );

    return { expense, eurAmount };
  }

  /**
   * Record a receipt: groups items by category, one expense per category,
   * one batched sheet write for all categories, one DB transaction.
   *
   * This is the sole entry point for receipt writes — both the bot's
   * `saveReceiptExpenses` and the Mini App's `/api/receipt/confirm` endpoint
   * route through it so both paths write to the sheet identically.
   *
   * Atomicity: the sheet write is issued first. If it throws (429, network,
   * auth), the DB transaction never runs — no partial state. If the sheet
   * write succeeds and the DB insert then fails, we have orphan sheet rows,
   * but that's the same behaviour as `record()` today (DB insert is extremely
   * unlikely to fail for valid inputs, and atomicity is a best-effort guarantee
   * at this layer).
   */
  async recordReceipt(
    groupId: number,
    userId: number,
    data: RecordReceiptData,
  ): Promise<RecordReceiptResult> {
    if (data.items.length === 0) {
      return { expenses: [], categoriesAffected: [] };
    }

    const { conn, spreadsheetId, enabledCurrencies } = this.resolveWriteConfigForDate(
      groupId,
      data.date,
    );

    // Group items by (category, currency). We group by both — not category
    // alone — because a receipt may legitimately contain items in different
    // currencies under the same category (e.g. duty-free purchases with
    // mixed EUR/USD prices). Grouping only by category and then picking the
    // first item's currency would silently sum "10 EUR + 100 RSD" as
    // "110 EUR" — a real corruption bug. Splitting by currency creates one
    // sheet row per (category, currency) pair, which is the correct shape.
    const byKey = new Map<
      string,
      { category: string; currency: CurrencyCode; items: RecordReceiptItem[] }
    >();
    for (const item of data.items) {
      const key = `${item.category}\u0000${item.currency}`;
      const existing = byKey.get(key);
      if (existing) {
        existing.items.push(item);
      } else {
        byKey.set(key, { category: item.category, currency: item.currency, items: [item] });
      }
    }

    // Build per-(category, currency) batches (pure computation, no I/O)
    interface CategoryBatch {
      category: string;
      items: RecordReceiptItem[];
      totalAmount: number;
      currency: CurrencyCode;
      comment: string;
      eurAmount: number;
      rate: number;
      row: ExpenseRowData;
    }

    const batches: CategoryBatch[] = [];
    for (const { category, currency, items } of byKey.values()) {
      const totalAmount = items.reduce((sum, i) => sum + i.total, 0);
      const comment = buildReceiptComment(items);
      const rate = this.eurConverter.getExchangeRate(currency);
      const eurAmount = this.eurConverter.convertToEUR(totalAmount, currency);
      const amounts = buildAmountsRecord(totalAmount, currency, enabledCurrencies);

      batches.push({
        category,
        items,
        totalAmount,
        currency,
        comment,
        eurAmount,
        rate,
        row: {
          date: data.date,
          category,
          comment,
          amounts,
          eurAmount,
          rate,
        },
      });
    }

    if (batches.length === 0) {
      return { expenses: [], categoriesAffected: [] };
    }

    // One batched sheet write for all category rows
    if (conn && spreadsheetId) {
      logger.info(
        { rowCount: batches.length, itemCount: data.items.length, date: data.date },
        '[RECORD_RECEIPT] Writing receipt to sheet',
      );
      await this.sheetWriter.appendExpenseRows(
        conn,
        spreadsheetId,
        batches.map((b) => b.row),
      );
    } else {
      logger.info(
        { rowCount: batches.length, itemCount: data.items.length },
        '[RECORD_RECEIPT] Saving receipt locally (no Google Sheets)',
      );
    }

    // Single DB transaction: one expense per category + all expense items
    const results: RecordExpenseResult[] = [];
    this.runInTransaction(() => {
      for (const batch of batches) {
        const expense = this.expenses.create({
          group_id: groupId,
          user_id: userId,
          date: data.date,
          category: batch.category,
          comment: batch.comment,
          amount: batch.totalAmount,
          currency: batch.currency,
          eur_amount: batch.eurAmount,
          receipt_id: data.receiptId ?? null,
          receipt_file_id: data.receiptFileId ?? null,
        });

        for (const item of batch.items) {
          this.expenseItems.create({
            expense_id: expense.id,
            name_ru: item.name,
            name_original: item.nameOriginal ?? null,
            quantity: item.quantity,
            price: item.price,
            total: item.total,
          });
        }

        results.push({ expense, eurAmount: batch.eurAmount });
      }
    });

    // Dedupe categories — multiple batches can share one category when a
    // receipt has mixed currencies in the same category, but budget checks
    // downstream need the distinct category list.
    const categoriesAffected = Array.from(new Set(batches.map((b) => b.category)));

    logger.info(
      `[RECORD_RECEIPT] Recorded ${results.length} expense rows from ${data.items.length} items`,
    );

    return { expenses: results, categoriesAffected };
  }

  /**
   * Remove a single matching row from Google Sheets — symmetric counterpart
   * to `record()`. Used by AI delete_expense and any future delete UX.
   *
   * No-op (returns deletedRowIndex=null) when the group has no Google connection.
   * Errors from the sheet layer (404, auth, network) propagate so the caller
   * can decide whether to still proceed with DB deletion.
   */
  async deleteFromSheet(
    groupId: number,
    expense: Expense,
    options?: { spreadsheetId: string },
  ): Promise<{ deletedRowIndex: number | null }> {
    // Resolve the target sheet symmetrically with writes: year-specific if
    // registered, otherwise fall back to the current-year sheet. Without the
    // fallback, a 2024 expense written into the current sheet (because there
    // was no 2024 registration at write time) would be marked "not found in
    // sheet" on delete, the DB row would be removed, and /sync would then
    // resurrect it from the still-present row in the current sheet.
    const config = this.resolveWriteConfigForDate(groupId, expense.date);
    const spreadsheetId = options?.spreadsheetId ?? config.spreadsheetId;
    if (options && !options.spreadsheetId.trim())
      throw new Error('Missing confirmed spreadsheet target');
    const { conn } = config;
    if (!conn || !spreadsheetId) {
      return { deletedRowIndex: null };
    }

    const result = await this.sheetWriter.findAndDeleteExpenseRow(conn, spreadsheetId, {
      date: expense.date,
      category: expense.category,
      comment: expense.comment,
      amount: expense.amount,
      currency: expense.currency as CurrencyCode,
    });

    logger.info(
      {
        expenseId: expense.id,
        spreadsheetId,
        deletedRowIndex: result.deletedRowIndex,
      },
      `[DELETE] Sheet row delete attempt`,
    );

    return result;
  }

  /**
   * Push existing DB expenses to sheet (no new DB entries)
   */
  async pushToSheet(
    groupId: number,
    expenseList: Expense[],
    options?: { spreadsheetId: string },
  ): Promise<void> {
    const base = this.getGroupConfig(groupId);
    if (!base.conn || !base.spreadsheetId) {
      throw new Error(`Group ${groupId} not connected to Google Sheets`);
    }

    if (options && !options.spreadsheetId.trim()) {
      throw new Error('Missing confirmed spreadsheet target');
    }
    if (expenseList.length === 0) return;

    const { conn, enabledCurrencies } = base;

    // Split expenses by their YEAR so each year's rows go to the correct
    // spreadsheet. Expense list may span multiple years (e.g. /reconnect
    // after long inactivity, or /push with a custom range).
    const byYear = new Map<string, Expense[]>();
    for (const expense of expenseList) {
      const year = expense.date.slice(0, 4);
      const arr = byYear.get(year);
      if (arr) {
        arr.push(expense);
      } else {
        byYear.set(year, [expense]);
      }
    }

    for (const [year, expenses] of byYear) {
      // Confirmed bank deliveries retain their actual sheet even when a date is edited.
      const targetSheet =
        options?.spreadsheetId ??
        this.resolveWriteConfigForDate(groupId, `${year}-01-01`).spreadsheetId;
      if (!targetSheet) continue;

      const rows = expenses.map((expense) => ({
        date: expense.date,
        category: expense.category,
        comment: expense.comment,
        amounts: buildAmountsRecord(expense.amount, expense.currency, [
          ...new Set([...enabledCurrencies, expense.currency as CurrencyCode]),
        ]),
        eurAmount: expense.eur_amount,
        ...(expense.currency === 'EUR'
          ? { rate: 1 }
          : expense.amount > 0
            ? { rate: expense.eur_amount / expense.amount }
            : {}),
      }));

      await this.sheetWriter.appendExpenseRows(conn, targetSheet, rows);
      logger.info(
        `[PUSH] Pushed ${rows.length} expenses for ${year} to sheet ${targetSheet} (1 batched call)`,
      );
    }
  }

  private getGroupConfig(groupId: number): {
    conn: GoogleConn | null;
    spreadsheetId: string | null;
    enabledCurrencies: CurrencyCode[];
  } {
    const group = this.groups.findById(groupId);
    if (!group) {
      throw new Error(`Group ${groupId} not found`);
    }
    return {
      conn: group.google_refresh_token
        ? {
            refreshToken: group.google_refresh_token,
            oauthClient: group.oauth_client,
          }
        : null,
      spreadsheetId: group.spreadsheet_id,
      enabledCurrencies: group.enabled_currencies,
    };
  }

  /**
   * Resolve sheet config for a WRITE that has a specific date (record,
   * recordReceipt, pushToSheet). Backdated expenses must land in the
   * spreadsheet for THEIR year, not the group's current-year sheet —
   * otherwise a 2024 expense added in 2026 would end up in the 2026 sheet.
   *
   * Fallback: if the expense's year has no registered spreadsheet (e.g.
   * user only started with the bot this year), fall back to the current
   * spreadsheet so the row isn't silently lost.
   */
  private resolveWriteConfigForDate(
    groupId: number,
    dateString: string,
  ): {
    conn: GoogleConn | null;
    spreadsheetId: string | null;
    enabledCurrencies: CurrencyCode[];
  } {
    const base = this.getGroupConfig(groupId);
    const year = Number.parseInt(dateString.slice(0, 4), 10);
    if (!Number.isFinite(year)) return base;

    const yearSpreadsheetId = this.groupSpreadsheets.getByYear(groupId, year);
    if (yearSpreadsheetId) {
      return { ...base, spreadsheetId: yearSpreadsheetId };
    }

    // No year-specific sheet — fall back to current-year sheet with a warning
    if (base.spreadsheetId && base.spreadsheetId !== null) {
      logger.warn(
        { groupId, date: dateString, year, fallbackSpreadsheetId: base.spreadsheetId },
        '[RESOLVE] No spreadsheet registered for expense year — writing to current-year sheet',
      );
    }
    return base;
  }
}
