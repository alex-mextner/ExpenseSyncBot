// /reconnect command — re-authorize Google account, ensure spreadsheets exist, full bidirectional sync

import { format } from 'date-fns';
import { google } from 'googleapis';
import { InlineKeyboard } from 'gramio';
import { database } from '../../database';
import type { Budget, Expense, Group } from '../../database/types';
import {
  bankProposalExpenseIds,
  bindBankProposalSheetReplacement,
  protectedBankProposalExpenseIds,
  recoverBankProposalSheetDelivery,
} from '../../services/bank/proposal-sheet-delivery';
import { sendMessage } from '../../services/bank/telegram-sender';
import { getBudgetManager } from '../../services/budget-manager';
import { getExchangeRate } from '../../services/currency/converter';
import { getExpenseRecorder } from '../../services/expense-recorder';
import {
  type MonthAbbr,
  monthAbbrFromDate,
  monthIndexFromAbbr,
} from '../../services/google/month-abbr';
import { generateAuthUrl, getAuthenticatedClient } from '../../services/google/oauth';
import {
  appendExpenseRows,
  createEmptyMonthTab,
  createExpenseSpreadsheet,
  type GoogleConn,
  googleConn,
  listMonthTabs,
  readExpensesFromSheet,
  readMonthBudget,
  type SheetRow,
  withSheetsRetry,
  writeMonthBudgetRow,
} from '../../services/google/sheets';
import {
  type AuditEntry,
  auditAllYears,
  type RecreateResult,
  recreateLostSpreadsheets,
} from '../../services/google/spreadsheet-repair';
import { createLogger } from '../../utils/logger.ts';
import { pluralize } from '../../utils/pluralize';
import type { Ctx } from '../types';
import { importExpensesFromSheet } from './sync';

const logger = createLogger('reconnect');

/**
 * /reconnect command handler — re-authorize Google without recreating the spreadsheet,
 * then run full bidirectional sync: Sheet → DB, DB → Sheet, budgets → Sheet.
 */
export async function handleReconnectCommand(ctx: Ctx['Command']): Promise<void> {
  const chatId = ctx.chat?.id;
  const chatType = ctx.chat?.type;
  const isGroup = chatType === 'group' || chatType === 'supergroup';

  if (!chatId || !isGroup) {
    await sendMessage('❌ Эта команда работает только в группах.');
    return;
  }

  const group = database.groups.findByTelegramGroupId(chatId);
  if (!group) {
    await sendMessage('❌ Группа не настроена. Используй /connect');
    return;
  }

  if (!group.spreadsheet_id) {
    await sendMessage('❌ Таблица не создана. Используй /connect для первоначальной настройки.');
    return;
  }

  logger.info(`[CMD] /reconnect for group ${group.id} (chat ${chatId})`);

  const authUrl = generateAuthUrl(group.id);
  const authKeyboard = new InlineKeyboard().url('🔐 Переподключить Google', authUrl);

  // Critical send: if this fails the user has no way to recover.
  // sendMessage returns null on error (telegram-sender swallows + logs).
  const sent = await sendMessage(
    '🔄 <b>Переподключение Google аккаунта</b>\n\n' +
      'Таблица и данные сохранятся — обновится только авторизация.\n\n' +
      '1. Нажми на кнопку ниже\n' +
      '2. Разреши доступ к Google Sheets\n' +
      '3. Вернись сюда — бот синхронизирует данные',
    { reply_markup: authKeyboard },
  );

  if (!sent) {
    logger.error(`[CMD] Failed to deliver /reconnect OAuth prompt for group ${group.id}`);
    return;
  }

  // OAuth flow continues asynchronously: the callback server saves the token to DB,
  // then notifies the group. After that, fullSyncAfterReconnect can be triggered
  // manually via /sync or automatically by the callback handler.
  logger.info(`[CMD] OAuth URL sent for reconnect, group ${group.id}`);
}

// ── Full bidirectional sync ──

interface FullSyncReport {
  snapshotId: string | null;
  snapshotExpenses: number;
  snapshotBudgets: number;
  sheetBackupUrl: string | null;
  yearCreated: number | null;
  sheetToDbExpenses: number;
  /** Sheet rows skipped because the group had no user to own them (#184). */
  sheetRowsSkippedNoOwner: number;
  dbToSheetExpenses: number;
  sheetToBudgets: number;
  budgetTabsCreated: string[];
  budgetRowsWritten: number;
  audit: AuditEntry[];
  recreated: RecreateResult[];
}

/**
 * Probe a single spreadsheet via spreadsheets.get to test access. Throws on
 * any failure (404, 403, network, etc.) so the surrounding `auditAllYears`
 * can classify it.
 *
 * Wrapped in withSheetsRetry so a transient 429 during audit doesn't get
 * misclassified as unknown_error. With the current backoff schedule the
 * probe waits up to ~62s before giving up — long enough for a per-minute
 * quota window to reset.
 */
export async function probeSpreadsheetAccess(
  conn: GoogleConn,
  spreadsheetId: string,
): Promise<void> {
  const auth = getAuthenticatedClient(conn.refreshToken, conn.oauthClient);
  const sheets = google.sheets({ version: 'v4', auth });
  await withSheetsRetry(() => sheets.spreadsheets.get({ spreadsheetId }), `probe ${spreadsheetId}`);
}

/**
 * Audit every spreadsheet registered for the group and recreate any that the
 * bot can no longer reach (404 / 403). Each recreated spreadsheet is freshly
 * created with the new OAuth token, so `drive.file` scope owns it
 * unambiguously. Data is repopulated from the local DB.
 *
 * Returns the audit + recreate results so the caller can include them in a
 * user-facing report.
 */
export async function auditAndRepairSpreadsheets(
  group: Group,
): Promise<{ audit: AuditEntry[]; recreated: RecreateResult[] }> {
  if (!group.google_refresh_token) {
    return { audit: [], recreated: [] };
  }

  const conn = googleConn(group);
  const registered = database.groupSpreadsheets.listAll(group.id);
  if (registered.length === 0) {
    return { audit: [], recreated: [] };
  }

  const audit = await auditAllYears(probeSpreadsheetAccess, conn, registered);
  const lost = audit.filter((a) => a.status === 'not_found' || a.status === 'forbidden');
  if (lost.length === 0) {
    return { audit, recreated: [] };
  }

  logger.warn(
    { groupId: group.id, lost: lost.map((a) => ({ year: a.year, status: a.status })) },
    '[REPAIR] Lost spreadsheets detected — recreating',
  );

  const copiedByYear = new Map<number, Expense[]>();
  const recreated = await recreateLostSpreadsheets(
    {
      createExpenseSpreadsheet,
      appendExpenseRows,
      writeMonthBudgetRow,
      loadExpensesForYear: (groupId, year) => {
        const expenses = database.expenses
          .findByGroupId(groupId, 100000)
          .filter((e) => e.date.startsWith(`${year}-`));
        copiedByYear.set(year, expenses);
        return expenses;
      },
      loadBudgetsForYear: (groupId, year) =>
        database.budgets.findByGroupId(groupId).filter((b) => b.month.startsWith(`${year}-`)),
      setSpreadsheetIdForYear: (groupId, year, spreadsheetId) =>
        database.transaction(() => {
          database.groupSpreadsheets.setYear(groupId, year, spreadsheetId);
          bindBankProposalSheetReplacement(groupId, copiedByYear.get(year) ?? [], spreadsheetId);
        }),
      getExchangeRate,
    },
    conn,
    group,
    audit,
  );

  return { audit, recreated };
}

/**
 * Full bidirectional sync after reconnect. Runs from the OAuth callback
 * once the new refresh token has been persisted. Reads chatId/threadId
 * from the surrounding chatStorage context (caller must wrap in
 * withChatContext).
 *
 * 1. Ensure current-year spreadsheet exists
 * 2. Sheet → DB expenses (import only, never deletes)
 * 3. DB → Sheet expenses (push missing)
 * 4. Sheet → DB budgets (import from all month tabs)
 * 5. DB → Sheet budgets (ensure tabs + write rows)
 */
export async function fullSyncAfterReconnect(groupId: number): Promise<void> {
  const report: FullSyncReport = {
    snapshotId: null,
    snapshotExpenses: 0,
    snapshotBudgets: 0,
    sheetBackupUrl: null,
    yearCreated: null,
    sheetToDbExpenses: 0,
    sheetRowsSkippedNoOwner: 0,
    dbToSheetExpenses: 0,
    sheetToBudgets: 0,
    budgetTabsCreated: [],
    budgetRowsWritten: 0,
    audit: [],
    recreated: [],
  };

  try {
    await sendMessage('🔄 Полная синхронизация...');

    let freshGroup = database.groups.findById(groupId);
    if (!freshGroup?.google_refresh_token) {
      await sendMessage('❌ Токен не найден. Попробуй /reconnect ещё раз.');
      return;
    }

    // Step -1: Snapshot DB state BEFORE any spreadsheet changes. This is NOT
    // auto-rollback — we never restore automatically because we can't
    // distinguish "bad sync corrupted DB" from "user added expenses between
    // snapshot and failure". Instead the snapshot is a manual recovery point:
    // if the user sees data loss after /reconnect, they run `/sync rollback`
    // (handled in sync.ts) to restore from the latest snapshot.
    //
    // Limit bump: findByGroupId caps the result. 1M is effectively unbounded
    // for realistic group sizes while still defending against runaway queries.
    const snapshotExpenses = database.expenses.findByGroupId(freshGroup.id, 1_000_000);
    const snapshotBudgets = database.budgets.findByGroupId(freshGroup.id);
    report.snapshotId = database.syncSnapshots.saveSnapshot(
      freshGroup.id,
      snapshotExpenses,
      snapshotBudgets,
    );
    report.snapshotExpenses = snapshotExpenses.length;
    report.snapshotBudgets = snapshotBudgets.length;

    // Step 0: Audit all year spreadsheets for access. If any are unreachable
    // (file deleted, scope downgraded, permissions revoked) — recreate them
    // BEFORE any backup/sync attempts that would just fail with the same 404.
    const { audit, recreated } = await auditAndRepairSpreadsheets(freshGroup);
    report.audit = audit;
    report.recreated = recreated;

    if (recreated.length > 0) {
      // Reload group — recreate updated group_spreadsheets, so the JOIN result
      // (group.spreadsheet_id) for the current year is now the new ID.
      const reloaded = database.groups.findById(groupId);
      if (reloaded) freshGroup = reloaded;
    }

    if (!freshGroup.spreadsheet_id) {
      await sendMessage(
        formatFullSyncReport(report) +
          '\n\n❌ После проверки таблиц активной таблицы нет. Используй /connect.',
      );
      return;
    }

    const conn = googleConn(freshGroup);

    // Step 1: Backup current-year spreadsheet — but only if it wasn't just
    // recreated (the new sheet has only DB data, nothing to back up).
    const currentYear = new Date().getFullYear();
    const wasRecreatedThisYear = recreated.some((r) => r.year === currentYear);
    if (!wasRecreatedThisYear) {
      report.sheetBackupUrl = await backupSpreadsheet(conn, freshGroup.spreadsheet_id);
    }

    // Step 2: Ensure current-year spreadsheet exists (no-op if recreate or
    // legacy setYear already wrote a row for this year).
    report.yearCreated = await ensureCurrentYearSpreadsheet(freshGroup);

    // Step 3: Sheet → DB expenses (add-only, never deletes)
    const importResult = await importExpensesFromSheet(
      freshGroup.id,
      conn,
      freshGroup.spreadsheet_id,
    );
    report.sheetToDbExpenses = importResult.inserted;
    report.sheetRowsSkippedNoOwner = importResult.skippedNoOwner;

    // Step 4: DB → Sheet expenses (push missing)
    const expensePush = await pushMissingExpensesToSheet(freshGroup);
    report.dbToSheetExpenses = expensePush.pushed;

    // Step 5: Sheet → DB budgets (import from all month tabs)
    report.sheetToBudgets = await importBudgetsFromSheet(freshGroup);

    // Step 6: DB → Sheet budgets (ensure tabs + write rows)
    const budgetResult = await syncBudgetsToSheet(freshGroup);
    report.budgetTabsCreated = budgetResult.tabsCreated;
    report.budgetRowsWritten = budgetResult.rowsWritten;

    const unresolved = Math.max(
      expensePush.unresolved,
      protectedBankProposalExpenseIds(groupId).size,
    );
    await sendMessage(
      formatFullSyncReport(report) +
        (unresolved > 0 ? `\n\n⏳ Ожидают сверки с таблицей: ${unresolved}` : ''),
    );
  } catch (err) {
    logger.error({ err }, '[RECONNECT] Full sync failed');
    await sendMessage(
      '⚠️ Аккаунт подключён, но синхронизация не удалась.\n' +
        'Попробуй /repair (проверка таблиц) или /sync позже.\n' +
        'Если заметишь потерю данных — /sync rollback откатит последний снэпшот.',
    );
  }
}

// ── Backups ──

const BACKUP_NAME_PREFIX = 'Expenses Tracker — backup';

/**
 * Copy the Google spreadsheet via Drive API. Deletes previous backups first
 * (recoverable from trash).
 *
 * Drive API shares the same per-user quota as Sheets in our usage patterns,
 * so each sub-call is wrapped in withSheetsRetry — 429s are transient and
 * auto-recoverable.
 */
async function backupSpreadsheet(conn: GoogleConn, spreadsheetId: string): Promise<string | null> {
  try {
    const auth = getAuthenticatedClient(conn.refreshToken, conn.oauthClient);
    const drive = google.drive({ version: 'v3', auth });

    // Delete previous backups (they go to trash, recoverable for 30 days)
    await deletePreviousBackups(drive);

    const timestamp = format(new Date(), 'yyyy-MM-dd HH:mm');
    const copy = await withSheetsRetry(
      () =>
        drive.files.copy({
          fileId: spreadsheetId,
          requestBody: { name: `${BACKUP_NAME_PREFIX} ${timestamp}` },
        }),
      'backupSpreadsheet.copy',
    );
    const backupId = copy.data.id;
    if (!backupId) {
      logger.error('[RECONNECT] Drive backup returned no file ID');
      return null;
    }
    const url = `https://docs.google.com/spreadsheets/d/${backupId}`;
    logger.info(`[RECONNECT] Sheet backup created: ${url}`);
    return url;
  } catch (err) {
    logger.error({ err }, '[RECONNECT] Sheet backup failed');
    return null;
  }
}

/** Find and trash previous backup spreadsheets by name prefix. */
async function deletePreviousBackups(drive: ReturnType<typeof google.drive>): Promise<void> {
  try {
    const res = await withSheetsRetry(
      () =>
        drive.files.list({
          q: `name contains '${BACKUP_NAME_PREFIX}' and mimeType = 'application/vnd.google-apps.spreadsheet' and trashed = false`,
          fields: 'files(id, name)',
          pageSize: 50,
        }),
      'deletePreviousBackups.list',
    );
    const files = res.data.files ?? [];
    for (const file of files) {
      if (file.id) {
        await withSheetsRetry(
          () =>
            drive.files.update({
              fileId: file.id as string,
              requestBody: { trashed: true },
            }),
          `deletePreviousBackups.trash ${file.id}`,
        );
        logger.info(`[RECONNECT] Trashed old backup: ${file.name} (${file.id})`);
      }
    }
  } catch (err) {
    logger.error({ err }, '[RECONNECT] Failed to clean old backups');
  }
}

/**
 * If the current year has no spreadsheet, create one and register it.
 * Returns the year if created, null otherwise.
 */
async function ensureCurrentYearSpreadsheet(group: Group): Promise<number | null> {
  const currentYear = new Date().getFullYear();
  const existing = database.groupSpreadsheets.getByYear(group.id, currentYear);
  if (existing) return null;

  if (!group.google_refresh_token) return null;

  logger.info(`[RECONNECT] Creating ${currentYear} spreadsheet for group ${group.id}`);
  const { spreadsheetId } = await createExpenseSpreadsheet(
    googleConn(group),
    group.default_currency,
    group.enabled_currencies,
  );

  database.groupSpreadsheets.setYear(group.id, currentYear, spreadsheetId);

  // Update group's active spreadsheet_id to the new one
  database.groups.update(group.telegram_group_id, { spreadsheet_id: spreadsheetId });

  logger.info(`[RECONNECT] Created ${currentYear} spreadsheet: ${spreadsheetId}`);
  return currentYear;
}

/**
 * Push DB expenses missing from the current-year spreadsheet.
 *
 * Scoped deliberately to the CURRENT year:
 * - We compare DB expenses only against the current-year sheet (that's what
 *   `group.spreadsheet_id` resolves to via the LEFT JOIN).
 * - Since `pushToSheet` now routes each expense to its own year sheet, we
 *   MUST restrict the input to current-year expenses. Without that, a 2024
 *   DB expense would be flagged "missing from current sheet" (which is
 *   trivially true — current sheet is 2026) and then get appended to the
 *   2024 sheet, where it already exists — a duplicate.
 * - Prior-year sheets are handled by the recreate flow (which repopulates
 *   them from DB wholesale) or by running /push manually per year.
 *
 * Returns count of pushed expenses.
 */
async function pushMissingExpensesToSheet(
  group: Group,
): Promise<{ pushed: number; unresolved: number }> {
  if (!group.google_refresh_token || !group.spreadsheet_id)
    return { pushed: 0, unresolved: protectedBankProposalExpenseIds(group.id).size };

  const recovery = await recoverBankProposalSheetDelivery(group.id);
  const bankOwned = bankProposalExpenseIds(group.id);
  const currentYear = new Date().getFullYear();
  const currentYearPrefix = `${currentYear}-`;

  const allDbExpenses = database.expenses.findByGroupId(group.id, 100000);
  const dbExpenses = allDbExpenses.filter(
    (e) => e.date.startsWith(currentYearPrefix) && !bankOwned.has(e.id),
  );
  if (dbExpenses.length === 0) return { pushed: 0, unresolved: recovery.unresolved };

  const { expenses: sheetExpenses } = await readExpensesFromSheet(
    googleConn(group),
    group.spreadsheet_id,
  );

  const sheetKeys = new Set<string>();
  for (const row of sheetExpenses) {
    const key = sheetRowKey(row);
    if (key) sheetKeys.add(key);
  }

  const missing: Expense[] = [];
  for (const expense of dbExpenses) {
    const key = `${expense.date}|${expense.category}|${expense.amount}|${expense.currency}`;
    if (!sheetKeys.has(key)) {
      missing.push(expense);
    }
  }

  if (missing.length === 0) return { pushed: 0, unresolved: recovery.unresolved };

  logger.info(`[RECONNECT] Pushing ${missing.length} missing current-year expenses to sheet`);
  const recorder = getExpenseRecorder();
  try {
    await recorder.pushToSheet(group.id, missing);
  } catch (err) {
    logger.error({ err }, '[RECONNECT] Failed to push missing expenses to sheet');
    return { pushed: 0, unresolved: recovery.unresolved };
  }
  return { pushed: missing.length, unresolved: recovery.unresolved };
}

/** Build dedup key from first currency in the row (multi-currency rows are filtered upstream) */
function sheetRowKey(row: SheetRow): string | null {
  for (const [currency, amount] of Object.entries(row.amounts)) {
    return `${row.date}|${row.category}|${amount}|${currency}`;
  }
  return null;
}

/**
 * Import budgets from all month tabs in the current-year spreadsheet into DB.
 * Only adds/updates, never deletes. Returns count of imported/updated budgets.
 */
async function importBudgetsFromSheet(group: Group): Promise<number> {
  if (!group.google_refresh_token || !group.spreadsheet_id) return 0;

  const conn = googleConn(group);
  const currentYear = new Date().getFullYear();
  const spreadsheetId =
    database.groupSpreadsheets.getByYear(group.id, currentYear) ?? group.spreadsheet_id;

  // One round trip to list existing month tabs instead of 12 monthTabExists
  // calls. A January-only sheet used to cost 12 reads; now it costs 1 — the
  // main reason /reconnect burned through the 60/min read quota.
  const existingTabs = await listMonthTabs(conn, spreadsheetId);
  let imported = 0;

  for (const monthAbbr of existingTabs) {
    const budgetsFromSheet = await readMonthBudget(conn, spreadsheetId, monthAbbr);
    if (budgetsFromSheet.length === 0) continue;

    const monthIndex = monthIndexFromAbbr(monthAbbr);
    const monthStr = `${currentYear}-${String(monthIndex).padStart(2, '0')}`;

    for (const b of budgetsFromSheet) {
      if (!database.categories.exists(group.id, b.category)) {
        database.categories.create({ group_id: group.id, name: b.category });
      }

      const existing = database.budgets.findByGroupCategoryMonth(group.id, b.category, monthStr);
      const hasChanged =
        !existing || existing.limit_amount !== b.limit || existing.currency !== b.currency;

      if (hasChanged) {
        getBudgetManager().importFromSheet({
          groupId: group.id,
          category: b.category,
          month: monthStr,
          amount: b.limit,
          currency: b.currency,
        });
        imported++;
      }
    }
  }

  logger.info(`[RECONNECT] Imported ${imported} budgets from sheet for group ${group.id}`);
  return imported;
}

function groupBudgetsByMonthAbbr(budgets: Budget[], year: number): Map<MonthAbbr, Budget[]> {
  const budgetsByMonth = new Map<MonthAbbr, Budget[]>();
  for (const budget of budgets) {
    const monthIndex = Number.parseInt(budget.month.slice(5, 7), 10) - 1;
    const abbr = monthAbbrFromDate(new Date(year, monthIndex, 1));
    const arr = budgetsByMonth.get(abbr);
    if (arr) {
      arr.push(budget);
    } else {
      budgetsByMonth.set(abbr, [budget]);
    }
  }
  return budgetsByMonth;
}

/**
 * Write each budget row (upserts by category); returns how many succeeded.
 * ensureTab: false — the tab is guaranteed by the caller's listMonthTabs /
 * createEmptyMonthTab guard, so skip the redundant per-row monthTabExists read.
 */
async function writeBudgetRows(
  conn: GoogleConn,
  spreadsheetId: string,
  monthAbbr: MonthAbbr,
  budgets: Budget[],
): Promise<number> {
  let written = 0;
  for (const budget of budgets) {
    try {
      await writeMonthBudgetRow(
        conn,
        spreadsheetId,
        monthAbbr,
        {
          category: budget.category,
          limit: budget.limit_amount,
          currency: budget.currency,
        },
        { ensureTab: false },
      );
      written++;
    } catch (err) {
      logger.error({ err }, `[RECONNECT] Failed to write budget ${budget.category}/${monthAbbr}`);
    }
  }
  return written;
}

/**
 * Ensure budget month tabs exist in the current-year spreadsheet and push DB budgets.
 */
async function syncBudgetsToSheet(
  group: Group,
): Promise<{ tabsCreated: string[]; rowsWritten: number }> {
  if (!group.google_refresh_token || !group.spreadsheet_id) {
    return { tabsCreated: [], rowsWritten: 0 };
  }

  const conn = googleConn(group);
  const currentYear = new Date().getFullYear();
  const spreadsheetId =
    database.groupSpreadsheets.getByYear(group.id, currentYear) ?? group.spreadsheet_id;

  // Get all DB budgets for current year
  const currentYearBudgets = database.budgets
    .findByGroupId(group.id)
    .filter((b) => b.month.startsWith(`${currentYear}-`));
  if (currentYearBudgets.length === 0) return { tabsCreated: [], rowsWritten: 0 };

  const budgetsByMonth = groupBudgetsByMonthAbbr(currentYearBudgets, currentYear);

  const tabsCreated: string[] = [];
  let rowsWritten = 0;

  // One list call up front instead of N monthTabExists probes (one per budget
  // month). We mutate this set on creation so subsequent iterations see the
  // just-created tab without another round trip.
  const existingTabs = new Set(await listMonthTabs(conn, spreadsheetId));

  for (const [monthAbbr, budgets] of budgetsByMonth) {
    if (!existingTabs.has(monthAbbr)) {
      await createEmptyMonthTab(conn, spreadsheetId, monthAbbr);
      existingTabs.add(monthAbbr);
      tabsCreated.push(monthAbbr);
      logger.info(`[RECONNECT] Created budget tab ${monthAbbr} for group ${group.id}`);
    }
    rowsWritten += await writeBudgetRows(conn, spreadsheetId, monthAbbr, budgets);
  }

  return { tabsCreated, rowsWritten };
}

function formatBackupSection(report: FullSyncReport): string[] {
  if (!report.snapshotId && !report.sheetBackupUrl) return [];
  const lines: string[] = ['💾 Бекапы:'];
  if (report.snapshotId) {
    lines.push(
      `  БД: ${report.snapshotExpenses} ${pluralize(report.snapshotExpenses, 'расход', 'расхода', 'расходов')} + ${report.snapshotBudgets} ${pluralize(report.snapshotBudgets, 'бюджет', 'бюджета', 'бюджетов')}`,
    );
  }
  if (report.sheetBackupUrl) lines.push(`  Таблица: ${report.sheetBackupUrl}`);
  lines.push('');
  return lines;
}

/** Why spreadsheets were lost, inferred from the audit statuses. */
function lostSpreadsheetReasonHints(audit: FullSyncReport['audit']): string[] {
  const lostStatuses = new Set(audit.filter((a) => a.status !== 'ok').map((a) => a.status));
  const reasonHints: string[] = [];
  if (lostStatuses.has('not_found')) {
    reasonHints.push(
      '• таблица удалена/в Корзине',
      '• новый набор разрешений Google не видит старую таблицу',
    );
  }
  if (lostStatuses.has('forbidden')) {
    reasonHints.push('• бот лишился доступа (отозван в Google Account)');
  }
  return reasonHints;
}

function formatRecreatedSection(report: FullSyncReport): string[] {
  if (report.recreated.length === 0) return [];
  const reasonHints = lostSpreadsheetReasonHints(report.audit);
  const lines: string[] = ['🔧 <b>Восстановление таблиц</b>'];
  if (reasonHints.length > 0) {
    lines.push('Возможные причины:');
    for (const h of reasonHints) lines.push(h);
  }
  lines.push('');
  for (const r of report.recreated) {
    lines.push(
      `🆕 ${r.year}: новая таблица создана\n` +
        `   ${r.newSpreadsheetUrl}\n` +
        `   Залито: ${r.expensesCopied} ${pluralize(r.expensesCopied, 'расход', 'расхода', 'расходов')}, ${r.budgetsCopied} ${pluralize(r.budgetsCopied, 'бюджет', 'бюджета', 'бюджетов')}`,
    );
  }
  lines.push('');
  lines.push('ℹ️ Старые таблицы остались в твоём Google Drive — удали их вручную, если нужно.');
  lines.push('');
  return lines;
}

function formatExpenseSyncSection(report: FullSyncReport): string[] {
  const lines: string[] = [];
  // Sheet → DB expenses
  if (report.sheetToDbExpenses > 0) {
    lines.push(
      `\n📥 Таблица → БД: +${report.sheetToDbExpenses} ${pluralize(report.sheetToDbExpenses, 'расход добавлен', 'расхода добавлено', 'расходов добавлено')}`,
    );
  } else if (report.sheetRowsSkippedNoOwner > 0) {
    // The primary #184 case (0 imported, N skipped): the skip IS the outcome — saying
    // «синхронизированы» would obscure that nothing was imported.
    lines.push(
      `⏭️ Таблица → БД: пропущено ${report.sheetRowsSkippedNoOwner} ${pluralize(report.sheetRowsSkippedNoOwner, 'строка', 'строки', 'строк')} — в группе нет ни одного участника; они добавятся после того, как кто-нибудь сделает /start`,
    );
  } else {
    lines.push('\n📥 Таблица → БД: расходы синхронизированы');
  }

  // DB → Sheet expenses
  if (report.dbToSheetExpenses > 0) {
    lines.push(
      `📤 БД → Таблица: +${report.dbToSheetExpenses} ${pluralize(report.dbToSheetExpenses, 'расход добавлен', 'расхода добавлено', 'расходов добавлено')}`,
    );
  } else {
    lines.push('📤 БД → Таблица: всё синхронизировано');
  }
  return lines;
}

function formatBudgetSyncSection(report: FullSyncReport): string[] {
  const lines: string[] = [];
  // Budgets Sheet → DB
  if (report.sheetToBudgets > 0) {
    lines.push(`\n📥 Бюджеты из таблицы: +${report.sheetToBudgets} импортировано`);
  }

  // Budgets DB → Sheet
  if (report.budgetTabsCreated.length > 0 || report.budgetRowsWritten > 0) {
    lines.push('📤 Бюджеты в таблицу:');
    if (report.budgetTabsCreated.length > 0) {
      lines.push(`  Созданы вкладки: ${report.budgetTabsCreated.join(', ')}`);
    }
    if (report.budgetRowsWritten > 0) {
      lines.push(`  Записано: ${report.budgetRowsWritten} записей`);
    }
  }
  return lines;
}

export function formatFullSyncReport(report: FullSyncReport): string {
  const lines: string[] = ['✅ Синхронизация завершена!\n'];
  lines.push(...formatBackupSection(report));
  lines.push(...formatRecreatedSection(report));
  if (report.yearCreated) {
    lines.push(`📅 Создана таблица за ${report.yearCreated}`);
  }
  lines.push(...formatExpenseSyncSection(report));
  lines.push(...formatBudgetSyncSection(report));
  lines.push('\nВсё готово! Бот снова синхронизирует расходы с таблицей.');

  return lines.join('\n');
}
