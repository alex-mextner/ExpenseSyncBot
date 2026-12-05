/** /push command handler — writes local expenses to Google Sheets and reconciles missing rows */
import { database } from '../../database';
import type { Expense } from '../../database/types';
import {
  bankProposalExpenseIds,
  protectedBankProposalExpenseIds,
  recoverBankProposalSheetDelivery,
} from '../../services/bank/proposal-sheet-delivery';
import { sendMessage } from '../../services/bank/telegram-sender';
import { getExpenseRecorder } from '../../services/expense-recorder';
import { googleConn, readExpensesFromSheet, type SheetRow } from '../../services/google/sheets';
import { createLogger } from '../../utils/logger.ts';
import type { GoogleConnectedGroup } from '../guards';
import type { Ctx } from '../types';

const logger = createLogger('push');

/**
 * Create unique key for expense comparison
 * Key: date|category|amount|currency
 */
function makeExpenseKey(date: string, category: string, amount: number, currency: string): string {
  return `${date}|${category}|${amount}|${currency}`;
}

/**
 * Extract key from SheetRow. Sheet rows are always single-currency here —
 * multi-currency rows are surfaced via `errors` before this runs. To avoid
 * relying on `Object.entries` iteration order (which is unspecified for
 * numeric-like keys), sort the currencies alphabetically and take the first.
 */
function makeSheetRowKey(row: SheetRow): string | null {
  const currencies = Object.keys(row.amounts).sort();
  if (currencies.length > 1) {
    // Invariant: multi-currency rows are pre-filtered via `errors` upstream.
    // If this ever fires, dedup will silently miss the row — surface it.
    logger.warn(
      { date: row.date, category: row.category, currencies },
      '[PUSH] makeSheetRowKey received multi-currency row — dedup may miss it',
    );
  }
  const currency = currencies[0];
  if (!currency) return null;
  const amount = row.amounts[currency];
  if (amount === undefined) return null;
  return makeExpenseKey(row.date, row.category, amount, currency);
}

/**
 * Extract key from DB Expense
 */
function makeDbExpenseKey(expense: Expense): string {
  return makeExpenseKey(expense.date, expense.category, expense.amount, expense.currency);
}

/** Keys of all single-currency rows already present in the sheet. */
function collectExistingSheetKeys(rows: SheetRow[]): Set<string> {
  const existingKeys = new Set<string>();
  for (const row of rows) {
    const key = makeSheetRowKey(row);
    if (key) {
      existingKeys.add(key);
    }
  }
  return existingKeys;
}

/** Push each expense one by one; a failure on one does not stop the rest. */
async function pushExpensesToSheet(
  groupId: number,
  expensesToAdd: Expense[],
): Promise<{ addedCount: number; errorCount: number }> {
  const recorder = getExpenseRecorder();
  let addedCount = 0;
  let errorCount = 0;

  for (const expense of expensesToAdd) {
    try {
      await recorder.pushToSheet(groupId, [expense]);
      addedCount++;

      // Log progress every 10 items
      if (addedCount % 10 === 0) {
        logger.info(`[PUSH] Progress: ${addedCount}/${expensesToAdd.length}`);
      }
    } catch (err) {
      errorCount++;
      logger.error({ err: err }, `[PUSH] Failed to add expense ${expense.id}`);
    }
  }
  return { addedCount, errorCount };
}

/**
 * /push command handler - push expenses from database to Google Sheet
 */
export async function handlePushCommand(
  ctx: Ctx['Command'],
  group: GoogleConnectedGroup,
): Promise<void> {
  void ctx;
  await sendMessage('🔄 Читаю данные из БД и Google Sheets...');

  try {
    logger.info(`[PUSH] Reading expenses from database for group ${group.id}`);
    const unresolvedBefore = protectedBankProposalExpenseIds(group.id);
    const recovery = await recoverBankProposalSheetDelivery(group.id);
    const unresolved = protectedBankProposalExpenseIds(group.id);
    const bankOwned = bankProposalExpenseIds(group.id);
    const reconciled = [...unresolvedBefore].filter((id) => !unresolved.has(id)).length;
    const deliveryNote =
      (reconciled > 0 ? `\n✓ Банковских записей подтверждено в таблице: ${reconciled}` : '') +
      (recovery.requeued > 0
        ? `\n↻ Банковских строк отправлено на восстановление: ${recovery.requeued}`
        : '') +
      (recovery.unresolved > 0 ? `\n⏳ Ожидают сверки с таблицей: ${recovery.unresolved}` : '');

    // Read all expenses from DB (use large limit to get all)
    const dbExpenses = database.expenses.findByGroupId(group.id, 100000);
    logger.info(`[PUSH] Found ${dbExpenses.length} expenses in database`);

    // Read all expenses from sheet
    logger.info(`[PUSH] Reading expenses from Google Sheet`);
    const sheetExpenses = await readExpensesFromSheet(googleConn(group), group.spreadsheet_id);
    logger.info(`[PUSH] Found ${sheetExpenses.expenses.length} expenses in sheet`);

    if (sheetExpenses.errors.length > 0) {
      logger.warn(`[PUSH] ${sheetExpenses.errors.length} rows with multi-currency amounts skipped`);
    }

    const existingKeys = collectExistingSheetKeys(sheetExpenses.expenses);

    // Filter DB expenses that don't exist in sheet
    const expensesToAdd = dbExpenses.filter(
      (expense) => !bankOwned.has(expense.id) && !existingKeys.has(makeDbExpenseKey(expense)),
    );

    logger.info(
      `[PUSH] ${expensesToAdd.length} expenses to add (${dbExpenses.length - expensesToAdd.length} already in sheet)`,
    );

    if (expensesToAdd.length === 0) {
      await sendMessage(
        (bankOwned.size > 0
          ? '✅ Проверка таблицы завершена.\n\n'
          : '✅ Все данные уже синхронизированы!\n\n') +
          `📊 В БД: ${dbExpenses.length}\n` +
          `📋 В таблице: ${sheetExpenses.expenses.length}\n` +
          `➕ Добавлено: 0` +
          deliveryNote,
      );
      return;
    }

    await sendMessage(`📤 Добавляю ${expensesToAdd.length} записей в таблицу...`);

    const { addedCount, errorCount } = await pushExpensesToSheet(group.id, expensesToAdd);

    logger.info(`[PUSH] ✅ Push completed: ${addedCount} added, ${errorCount} errors`);

    let message =
      `✅ Push завершён!\n\n` +
      `📊 В БД: ${dbExpenses.length}\n` +
      `📋 Было в таблице: ${sheetExpenses.expenses.length}\n` +
      `➕ Добавлено: ${addedCount}` +
      deliveryNote;

    if (errorCount > 0) {
      message += `\n⚠️ Ошибок: ${errorCount}`;
    }

    await sendMessage(message);
  } catch (error) {
    logger.error({ err: error }, '[PUSH] ❌ Push failed');
    await sendMessage(
      `❌ Ошибка push: ${error instanceof Error ? error.message : 'Unknown error'}`,
    );
  }
}
