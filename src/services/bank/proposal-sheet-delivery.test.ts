// Offline regressions for durable bank append recovery and preservation of bank-linked expenses.
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import type { GoogleConnectedGroup } from '../../bot/guards';
import type { Ctx } from '../../bot/types';
import type { BankProposalItem } from '../../database/bank-proposals.types';
import type { Expense } from '../../database/types';
import { clearTestDb, createTestDb } from '../../test-utils/db';
import { createMockLogger } from '../../test-utils/mocks/logger';
import type { ExpenseRowData, GoogleConn, SheetRow } from '../google/sheets';

const logger = createMockLogger();
mock.module('../../utils/logger.ts', () => ({ createLogger: () => logger, logger }));
let rowsBySheet = new Map<string, SheetRow[]>();
let failRead = false;
let onRead: (() => Promise<void>) | null = null;
const reads = mock(async (_conn: GoogleConn, sheetId: string) => {
  if (failRead) throw new Error('Synthetic read unavailable');
  const expenses = [...(rowsBySheet.get(sheetId) ?? [])];
  const hook = onRead;
  onRead = null;
  if (hook) await hook();
  return { expenses, errors: [], eurMismatches: [] };
});
mock.module('../google/sheets', () => ({
  readExpensesFromSheet: reads,
  googleConn: () => ({ refreshToken: 'synthetic', oauthClient: 'current' }),
  isRateLimitError: () => false,
}));
const sendMessage = mock(async (_text: string) => ({ message_id: 1 }));
mock.module('./telegram-sender', () => ({
  sendMessage,
  withChatContext: async <T>(_chat: number, _thread: number | null, fn: () => Promise<T>) => fn(),
}));
mock.module('../budget-manager', () => ({
  getBudgetManager: () => ({ importFromSheet: () => ({}) }),
}));
const db = createTestDb();
const { DatabaseService } = await import('../../database');
const service = new DatabaseService(db);
mock.module('../../database', () => ({ database: service, _budgetWriter: () => service.budgets }));
let failAfterAppend = false;
function sheetRow(expense: Expense): SheetRow {
  return {
    date: expense.date,
    category: expense.category,
    comment: expense.comment,
    amounts: { [expense.currency]: expense.amount },
    eurAmount: expense.eur_amount,
    rate: null,
  };
}
const push = mock(
  async (groupId: number, expenses: Expense[], options?: { spreadsheetId: string }) => {
    for (const expense of expenses) {
      const sheetId =
        options?.spreadsheetId ??
        service.groupSpreadsheets.getByYear(groupId, Number(expense.date.slice(0, 4))) ??
        service.groups.findById(groupId)?.spreadsheet_id;
      if (!sheetId) throw new Error('Synthetic missing sheet');
      rowsBySheet.set(sheetId, [...(rowsBySheet.get(sheetId) ?? []), sheetRow(expense)]);
    }
    if (failAfterAppend) throw new Error('Synthetic connection lost after committed append');
  },
);
const { buildAmountsRecord } = await import('../expense-recorder');
mock.module('../expense-recorder', () => ({
  getExpenseRecorder: () => ({ pushToSheet: push }),
  buildAmountsRecord,
}));
const {
  flushBankProposalSheetDelivery,
  protectedBankProposalExpenseIds,
  recoverBankProposalSheetDelivery,
  bindBankProposalSheetReplacement,
} = await import('./proposal-sheet-delivery');
const { syncExpenses, handleSyncCommand } = await import('../../bot/commands/sync');
const { handlePushCommand } = await import('../../bot/commands/push');
const { recreateSpreadsheet } = await import('../google/spreadsheet-repair');

afterAll(() => db.close());
beforeEach(() => {
  clearTestDb(db);
  rowsBySheet = new Map();
  failRead = false;
  onRead = null;
  failAfterAppend = false;
  reads.mockClear();
  push.mockClear();
  sendMessage.mockClear();
});

function seed(
  state: NonNullable<BankProposalItem['sheet_state']> = 'pending',
  date = '2026-11-30',
) {
  const group = service.groups.create({ telegram_group_id: -100777 });
  service.groups.update(group.telegram_group_id, {
    google_refresh_token: 'synthetic',
    spreadsheet_id: 'CURRENT',
  });
  const user = service.users.create({ telegram_id: 777, group_id: group.id });
  const expense = service.expenses.create({
    group_id: group.id,
    user_id: user.id,
    date,
    category: 'Tools',
    comment: 'Example tools: 2026-11-03 20 USD',
    amount: 20,
    currency: 'USD',
    eur_amount: 18,
  });
  const connection = service.bankConnections.create({
    group_id: group.id,
    bank_name: 'synthetic',
    display_name: 'Test',
  });
  db.query(`INSERT INTO bank_transactions (connection_id, external_id, date, amount, currency,
    merchant, raw_data, matched_expense_id, status) VALUES (?, 'test-bank-row', ?, 20, 'USD',
    'Example tools', '{}', ?, 'confirmed')`).run(connection.id, date, expense.id);
  const batch = Number(
    db
      .query(`INSERT INTO bank_proposal_batches (group_id, period_key)
    VALUES (?, 'monthly:test')`)
      .run(group.id).lastInsertRowid,
  );
  const id = Number(
    db
      .query(`INSERT INTO bank_proposal_items
    (group_id, batch_id, candidate_key, merchant_key, payload_json, source_hash, status,
      expense_id, sheet_state, sheet_spreadsheet_id)
    VALUES (?, ?, 'test-candidate', 'example', '{}', 'synthetic', 'recorded', ?, ?, ?)`)
      .run(group.id, batch, expense.id, state, state === 'pending' ? null : 'CURRENT')
      .lastInsertRowid,
  );
  return { groupId: group.id, batch, id, expense };
}
function delivery(id: number) {
  return db
    .query<
      { sheet_state: string; sheet_spreadsheet_id: string | null; expense_id: number | null },
      [number]
    >('SELECT sheet_state, sheet_spreadsheet_id, expense_id FROM bank_proposal_items WHERE id = ?')
    .get(id);
}
function bankLink(): number | null | undefined {
  return db
    .query<{ matched_expense_id: number | null }, []>(
      'SELECT matched_expense_id FROM bank_transactions',
    )
    .get()?.matched_expense_id;
}

test('lost append response preserves the local expense and bank link through sync; recovery never appends twice', async () => {
  const { groupId, id, expense } = seed();
  failAfterAppend = true;
  await flushBankProposalSheetDelivery(groupId);
  expect(delivery(id)?.sheet_state).toBe('unknown');
  const committedRows = rowsBySheet.get('CURRENT') ?? [];
  rowsBySheet.set('CURRENT', []);
  const sync = await syncExpenses(groupId);
  expect(sync.deleted).toEqual([]);
  expect(service.expenses.findById(expense.id)?.id).toBe(expense.id);
  expect(bankLink()).toBe(expense.id);
  await flushBankProposalSheetDelivery(groupId);
  expect(push).toHaveBeenCalledTimes(1);
  rowsBySheet.set('CURRENT', committedRows);
  await flushBankProposalSheetDelivery(groupId);
  expect(delivery(id)?.sheet_state).toBe('synced');
  expect(push).toHaveBeenCalledTimes(1);
  expect(service.expenses.findByGroupId(groupId, 100)).toHaveLength(1);
});

test('pending delivery reads and writes the expense year, with one append across concurrent flushes', async () => {
  const { groupId, id } = seed('pending', '2025-11-30');
  service.groupSpreadsheets.setYear(groupId, 2025, 'YEAR-2025');
  await Promise.all([
    flushBankProposalSheetDelivery(groupId),
    flushBankProposalSheetDelivery(groupId),
  ]);
  expect(reads.mock.calls[0]?.[1]).toBe('YEAR-2025');
  expect(delivery(id)).toMatchObject({ sheet_state: 'synced', sheet_spreadsheet_id: 'YEAR-2025' });
  expect(push).toHaveBeenCalledTimes(1);
  expect(rowsBySheet.get('CURRENT')).toBeUndefined();
});

test('sending recovery reconciles the pinned sheet after year mapping changed', async () => {
  const { groupId, id, expense } = seed('sending');
  rowsBySheet.set('CURRENT', [sheetRow(expense)]);
  service.groupSpreadsheets.setYear(groupId, 2026, 'RECONNECTED');
  await flushBankProposalSheetDelivery(groupId);
  expect(reads.mock.calls[0]?.[1]).toBe('CURRENT');
  expect(delivery(id)?.sheet_state).toBe('synced');
  expect(push).not.toHaveBeenCalled();
});

test('a failed read leaves pending work retryable without guessing whether append succeeded', async () => {
  const { groupId, id } = seed();
  failRead = true;
  await flushBankProposalSheetDelivery(groupId);
  expect(delivery(id)?.sheet_state).toBe('pending');
  expect(push).not.toHaveBeenCalled();
  failRead = false;
  await flushBankProposalSheetDelivery(groupId);
  expect(delivery(id)?.sheet_state).toBe('synced');
  expect(push).toHaveBeenCalledTimes(1);
});

test('one exact sheet row cannot reconcile two identical committed expenses', async () => {
  const { groupId, id, expense, batch } = seed('unknown');
  const second = service.expenses.create({ ...expense, comment: expense.comment });
  const secondId = Number(
    db
      .query(`INSERT INTO bank_proposal_items
    (group_id, batch_id, candidate_key, merchant_key, payload_json, source_hash, status,
      expense_id, sheet_state, sheet_spreadsheet_id)
    VALUES (?, ?, 'second', 'example', '{}', 'synthetic', 'recorded', ?, 'unknown', 'CURRENT')`)
      .run(groupId, batch, second.id).lastInsertRowid,
  );
  rowsBySheet.set('CURRENT', [sheetRow(expense)]);
  await flushBankProposalSheetDelivery(groupId);
  expect([delivery(id)?.sheet_state, delivery(secondId)?.sheet_state]).toEqual([
    'unknown',
    'unknown',
  ]);
  rowsBySheet.set('CURRENT', [sheetRow(expense), sheetRow(second)]);
  await flushBankProposalSheetDelivery(groupId);
  expect([delivery(id)?.sheet_state, delivery(secondId)?.sheet_state]).toEqual([
    'synced',
    'synced',
  ]);
  expect(push).not.toHaveBeenCalled();
});

test('an unrelated partial sheet row is imported separately from a fresh bank expense with no attempted delivery', async () => {
  const { groupId, expense } = seed('pending');
  rowsBySheet.set('CURRENT', [{ ...sheetRow(expense), comment: 'A different expense' }]);
  await syncExpenses(groupId);
  expect(service.expenses.findById(expense.id)?.comment).toBe(expense.comment);
  expect(bankLink()).toBe(expense.id);
  expect(service.expenses.findByGroupId(groupId, 100)).toHaveLength(2);
  expect(protectedBankProposalExpenseIds(groupId)).toEqual(new Set([expense.id]));
});

test('native row identity preserves a proposal expense id when its EUR formula drifts', async () => {
  const { groupId, expense } = seed('synced');
  rowsBySheet.set('CURRENT', [{ ...sheetRow(expense), eurAmount: 17.21 }]);
  await syncExpenses(groupId);
  expect(service.expenses.findById(expense.id)?.id).toBe(expense.id);
  expect(bankLink()).toBe(expense.id);
  expect(service.expenses.findByGroupId(groupId, 100)).toHaveLength(1);
});

test('sync retains a pending expense when append finishes during its older sheet read', async () => {
  const { groupId, id, expense } = seed();
  onRead = async () => {
    await flushBankProposalSheetDelivery(groupId);
  };
  await syncExpenses(groupId);
  expect(delivery(id)?.sheet_state).toBe('synced');
  expect(service.expenses.findById(expense.id)?.id).toBe(expense.id);
  expect(bankLink()).toBe(expense.id);
});

test('rollback preserves an unresolved original id and does not restore a duplicate from its snapshot', async () => {
  const { groupId, expense } = seed('unknown');
  service.syncSnapshots.saveSnapshot(groupId, [expense], []);
  const group = service.groups.findById(groupId);
  if (!group?.spreadsheet_id || !group.google_refresh_token)
    throw new Error('Expected connected fixture');
  await handleSyncCommand(
    { text: '/sync rollback' } as Ctx['Command'],
    group as GoogleConnectedGroup,
  );
  expect(service.expenses.findByGroupId(groupId, 100)).toHaveLength(1);
  expect(bankLink()).toBe(expense.id);
});

test('manual push never bypasses an unknown bank append and reports the unresolved delivery', async () => {
  const { groupId, expense } = seed('unknown');
  const group = service.groups.findById(groupId);
  if (!group?.spreadsheet_id || !group.google_refresh_token)
    throw new Error('Expected connected fixture');
  await handlePushCommand({} as Ctx['Command'], group as GoogleConnectedGroup);
  expect(push).not.toHaveBeenCalled();
  expect(bankLink()).toBe(expense.id);
  expect(sendMessage.mock.calls.map((call) => call[0]).join(' ')).toContain(
    'Ожидают сверки с таблицей: 1',
  );
});

function connectedGroup(groupId: number): GoogleConnectedGroup {
  const group = service.groups.findById(groupId);
  if (!group?.spreadsheet_id || !group.google_refresh_token)
    throw new Error('Expected connected fixture');
  return group as GoogleConnectedGroup;
}

test('a synced bank comment edit keeps its expense ID, proposal and bank link', async () => {
  const { groupId, id, expense } = seed('synced');
  rowsBySheet.set('CURRENT', [
    { ...sheetRow(expense), comment: 'Reviewed comment', eurAmount: 17.3 },
  ]);
  const result = await syncExpenses(groupId);
  expect(result.updated).toHaveLength(1);
  expect(service.expenses.findByGroupId(groupId, 100)).toHaveLength(1);
  expect(service.expenses.findById(expense.id)).toMatchObject({
    comment: 'Reviewed comment',
    eur_amount: 18,
  });
  expect(delivery(id)?.expense_id).toBe(expense.id);
  expect(bankLink()).toBe(expense.id);
});

test('a unique bank amount edit updates the linked row instead of retaining the old amount', async () => {
  const { groupId, id, expense } = seed('synced');
  rowsBySheet.set('CURRENT', [{ ...sheetRow(expense), amounts: { USD: 25 }, eurAmount: 22.5 }]);
  await syncExpenses(groupId);
  expect(service.expenses.findByGroupId(groupId, 100)).toHaveLength(1);
  expect(service.expenses.findById(expense.id)).toMatchObject({ amount: 25, eur_amount: 22.5 });
  expect(delivery(id)?.expense_id).toBe(expense.id);
  expect(bankLink()).toBe(expense.id);
});

test('rollback restores a synced bank snapshot in place without breaking its references', async () => {
  const { groupId, id, expense } = seed('synced');
  service.syncSnapshots.saveSnapshot(groupId, [expense], []);
  db.query('UPDATE expenses SET comment = ? WHERE id = ?').run('Edited after snapshot', expense.id);
  await handleSyncCommand({ text: '/sync rollback' } as Ctx['Command'], connectedGroup(groupId));
  expect(service.expenses.findByGroupId(groupId, 100)).toHaveLength(1);
  expect(service.expenses.findById(expense.id)?.comment).toBe(expense.comment);
  expect(delivery(id)?.expense_id).toBe(expense.id);
  expect(bankLink()).toBe(expense.id);
});

test('a truly deleted synced row closes the proposal and rollback restores its exact bank links', async () => {
  const { groupId, id } = seed('synced');
  rowsBySheet.set('CURRENT', []);
  await syncExpenses(groupId);
  expect(service.expenses.findByGroupId(groupId, 100)).toHaveLength(0);
  expect(
    db.query('SELECT status, expense_id FROM bank_proposal_items WHERE id = ?').get(id),
  ).toEqual({ status: 'skipped', expense_id: null });
  expect(
    db.query('SELECT status, matched_expense_id, evidence_revision FROM bank_transactions').get(),
  ).toEqual({
    status: 'skipped',
    matched_expense_id: null,
    evidence_revision: 1,
  });
  await handleSyncCommand({ text: '/sync rollback' } as Ctx['Command'], connectedGroup(groupId));
  const restored = service.expenses.findByGroupId(groupId, 100);
  expect(restored).toHaveLength(1);
  expect(delivery(id)?.expense_id).toBe(restored[0]?.id);
  expect(bankLink()).toBe(restored[0]?.id);
  expect(db.query('SELECT evidence_revision FROM bank_transactions').get()).toEqual({
    evidence_revision: 2,
  });
  expect(db.query('SELECT status FROM bank_proposal_items WHERE id = ?').get(id)).toEqual({
    status: 'recorded',
  });
});

test('manual push recovers a verified missing synced bank row once through the outbox', async () => {
  const { groupId, id, expense } = seed('synced');
  rowsBySheet.set('CURRENT', []);
  await handlePushCommand({} as Ctx['Command'], connectedGroup(groupId));
  await handlePushCommand({} as Ctx['Command'], connectedGroup(groupId));
  expect(push).toHaveBeenCalledTimes(1);
  expect(rowsBySheet.get('CURRENT')).toHaveLength(1);
  expect(delivery(id)?.sheet_state).toBe('synced');
  expect(bankLink()).toBe(expense.id);
});

test('recovery does not duplicate a synced row whose comment was edited in the sheet', async () => {
  const { groupId, expense } = seed('synced');
  rowsBySheet.set('CURRENT', [{ ...sheetRow(expense), comment: 'Changed in sheet' }]);
  const recovery = await recoverBankProposalSheetDelivery(groupId);
  expect(recovery.unresolved).toBe(1);
  expect(push).not.toHaveBeenCalled();
});

function replacementDeps(groupId: number, copied: Expense[], loseResponse = false) {
  return {
    createExpenseSpreadsheet: async () => ({
      spreadsheetId: 'REPLACEMENT',
      spreadsheetUrl: 'https://example.test/replacement',
    }),
    appendExpenseRows: async (_conn: GoogleConn, sheetId: string, rows: ExpenseRowData[]) => {
      rowsBySheet.set(
        sheetId,
        rows.map((row) => {
          const amounts: SheetRow['amounts'] = {};
          for (const [currency, amount] of Object.entries(row.amounts))
            if (amount !== null) amounts[currency] = amount;
          return { ...row, amounts, rate: row.rate ?? null };
        }),
      );
      if (loseResponse) throw new Error('Synthetic lost replacement acknowledgement');
    },
    writeMonthBudgetRow: async () => undefined,
    loadExpensesForYear: () => copied,
    loadBudgetsForYear: () => [],
    setSpreadsheetIdForYear: (_group: number, year: number, sheetId: string) => {
      service.transaction(() => {
        service.groupSpreadsheets.setYear(groupId, year, sheetId);
        bindBankProposalSheetReplacement(groupId, copied, sheetId);
      });
    },
    getExchangeRate: () => 0.8,
  };
}

test('recreation keeps disabled native currency and stored rate without a second imported expense', async () => {
  const { groupId, expense } = seed('synced');
  await recreateSpreadsheet(
    replacementDeps(groupId, [expense]),
    { refreshToken: 'synthetic', oauthClient: 'current' },
    { id: groupId, default_currency: 'EUR', enabled_currencies: ['EUR'] },
    { year: 2026, spreadsheetId: 'CURRENT', status: 'forbidden' },
  );
  expect(rowsBySheet.get('REPLACEMENT')?.[0]).toMatchObject({
    amounts: { USD: 20 },
    eurAmount: 18,
    rate: 0.9,
  });
  const { importExpensesFromSheet } = await import('../../bot/commands/sync');
  const imported = await importExpensesFromSheet(
    groupId,
    { refreshToken: 'synthetic', oauthClient: 'current' },
    'REPLACEMENT',
  );
  expect(imported.inserted).toBe(0);
  expect(service.expenses.findByGroupId(groupId, 100)).toHaveLength(1);
});

test.each([
  'unknown',
  'delete_unknown',
] as const)('confirmed replacement recovers %s on the old sheet and pins the existing expense', async (state) => {
  const { groupId, id, expense } = seed(state);
  await recreateSpreadsheet(
    replacementDeps(groupId, [expense]),
    { refreshToken: 'synthetic', oauthClient: 'current' },
    { id: groupId, default_currency: 'EUR', enabled_currencies: ['EUR'] },
    { year: 2026, spreadsheetId: 'CURRENT', status: 'not_found' },
  );
  expect(delivery(id)).toMatchObject({
    expense_id: expense.id,
    sheet_state: 'synced',
    sheet_spreadsheet_id: 'REPLACEMENT',
  });
  await flushBankProposalSheetDelivery(groupId);
  expect(push).not.toHaveBeenCalled();
  expect(bankLink()).toBe(expense.id);
});

test('uncertain replacement write keeps the original pin and never declares recovery complete', async () => {
  const { groupId, id, expense } = seed('unknown');
  await expect(
    recreateSpreadsheet(
      replacementDeps(groupId, [expense], true),
      { refreshToken: 'synthetic', oauthClient: 'current' },
      { id: groupId, default_currency: 'EUR', enabled_currencies: ['EUR'] },
      { year: 2026, spreadsheetId: 'CURRENT', status: 'not_found' },
    ),
  ).rejects.toThrow('Synthetic lost');
  expect(delivery(id)).toMatchObject({
    expense_id: expense.id,
    sheet_state: 'unknown',
    sheet_spreadsheet_id: 'CURRENT',
  });
  expect(service.groupSpreadsheets.getByYear(groupId, 2026)).toBe('CURRENT');
});

test('a competing bank match aborts the whole rollback before ordinary expenses can be changed', async () => {
  const { groupId, id, expense } = seed('synced');
  await syncExpenses(groupId);
  const competing = service.expenses.create({
    ...expense,
    comment: 'New separate committed expense',
    amount: 27,
    eur_amount: 24.3,
  });
  db.query("UPDATE bank_transactions SET matched_expense_id = ?, status = 'confirmed'").run(
    competing.id,
  );
  const before = service.expenses.findByGroupId(groupId, 100);
  await handleSyncCommand({ text: '/sync rollback' } as Ctx['Command'], connectedGroup(groupId));
  expect(service.expenses.findByGroupId(groupId, 100)).toEqual(before);
  expect(bankLink()).toBe(competing.id);
  expect(delivery(id)?.expense_id).toBeNull();
  expect(sendMessage.mock.calls.map((call) => call[0]).join(' ')).toContain('Ошибка при откате');
});

test('repeated delete and rollback cycles keep separate archived expense IDs for the same proposal', async () => {
  const { groupId, id } = seed('synced');
  await syncExpenses(groupId);
  await handleSyncCommand({ text: '/sync rollback' } as Ctx['Command'], connectedGroup(groupId));
  await flushBankProposalSheetDelivery(groupId);
  rowsBySheet.set('CURRENT', []);
  await syncExpenses(groupId);
  expect(
    db
      .query('SELECT COUNT(*) AS n FROM bank_proposal_sheet_deletions WHERE proposal_id = ?')
      .get(id),
  ).toEqual({ n: 2 });
  await handleSyncCommand({ text: '/sync rollback' } as Ctx['Command'], connectedGroup(groupId));
  const restored = service.expenses.findByGroupId(groupId, 100);
  expect(restored).toHaveLength(1);
  expect(delivery(id)?.expense_id).toBe(restored[0]?.id);
  expect(bankLink()).toBe(restored[0]?.id);
});

test('unavailable sheet reads never requeue a synced bank row as if it were absent', async () => {
  const { groupId, id } = seed('synced');
  failRead = true;
  const recovery = await recoverBankProposalSheetDelivery(groupId);
  expect(recovery).toEqual({ requeued: 0, unresolved: 1 });
  expect(delivery(id)?.sheet_state).toBe('synced');
  expect(push).not.toHaveBeenCalled();
});

test('two new merchant expenses with the same date and native amount each append once', async () => {
  const { groupId, id, batch, expense } = seed('pending');
  const second = service.expenses.create({
    ...expense,
    comment: 'Different merchant: 2026-11-30 20 USD',
  });
  const secondId = Number(
    db
      .query(`INSERT INTO bank_proposal_items
    (group_id, batch_id, candidate_key, merchant_key, payload_json, source_hash, status,
      expense_id, sheet_state, sheet_spreadsheet_id)
    VALUES (?, ?, 'different-merchant', 'different', '{}', 'synthetic', 'recorded', ?, 'pending', NULL)`)
      .run(groupId, batch, second.id).lastInsertRowid,
  );
  await flushBankProposalSheetDelivery(groupId);
  await flushBankProposalSheetDelivery(groupId);
  expect(delivery(id)?.sheet_state).toBe('synced');
  expect(delivery(secondId)?.sheet_state).toBe('synced');
  expect(push).toHaveBeenCalledTimes(2);
  expect(rowsBySheet.get('CURRENT')?.map((row) => row.comment)).toEqual([
    expense.comment,
    second.comment,
  ]);
  // A remaining row belongs to the other confirmed merchant, so it cannot block recovery of this one.
  rowsBySheet.set('CURRENT', [sheetRow(second)]);
  const recovery = await recoverBankProposalSheetDelivery(groupId);
  expect(recovery).toEqual({ requeued: 1, unresolved: 0 });
  expect(push).toHaveBeenCalledTimes(3);
  expect(rowsBySheet.get('CURRENT')).toHaveLength(2);
});

test('a date-only sheet edit survives push and sync without creating a duplicate bank expense', async () => {
  const { groupId, id, expense } = seed('synced');
  rowsBySheet.set('CURRENT', [{ ...sheetRow(expense), date: '2026-11-29' }]);
  await handlePushCommand({} as Ctx['Command'], connectedGroup(groupId));
  expect(push).not.toHaveBeenCalled();
  await syncExpenses(groupId);
  expect(service.expenses.findByGroupId(groupId, 100)).toHaveLength(1);
  expect(service.expenses.findById(expense.id)?.date).toBe('2026-11-29');
  expect(delivery(id)?.expense_id).toBe(expense.id);
  expect(bankLink()).toBe(expense.id);
});

test('sync then rollback then sync keeps one confirmed bank row after its comment was edited', async () => {
  const { groupId, id, expense } = seed('synced');
  rowsBySheet.set('CURRENT', [{ ...sheetRow(expense), comment: 'Edited sheet comment' }]);
  await syncExpenses(groupId);
  await handleSyncCommand({ text: '/sync rollback' } as Ctx['Command'], connectedGroup(groupId));
  expect(service.expenses.findById(expense.id)?.comment).toBe(expense.comment);
  await syncExpenses(groupId);
  const expenses = service.expenses.findByGroupId(groupId, 100);
  expect(expenses).toHaveLength(1);
  expect(expenses[0]).toMatchObject({
    id: expense.id,
    amount: 20,
    comment: 'Edited sheet comment',
  });
  expect(delivery(id)).toMatchObject({ expense_id: expense.id, sheet_state: 'synced' });
  expect(bankLink()).toBe(expense.id);
  expect(push).not.toHaveBeenCalled();
});

function addSyncedProposal(
  groupId: number,
  batch: number,
  expense: Expense,
  pin = 'CURRENT',
): number {
  return Number(
    db
      .query(`INSERT INTO bank_proposal_items
    (group_id, batch_id, candidate_key, merchant_key, payload_json, source_hash, status,
     expense_id, sheet_state, sheet_spreadsheet_id)
    VALUES (?, ?, ?, 'synthetic-other', '{}', 'synthetic', 'recorded', ?, 'synced', ?)`)
      .run(groupId, batch, `synthetic-${expense.id}`, expense.id, pin).lastInsertRowid,
  );
}

test('all ambiguous edited rows retain the same matching candidates across repeated syncs', async () => {
  const { groupId, id, batch, expense } = seed('synced', '2026-11-30');
  const second = service.expenses.create({ ...expense, date: '2026-11-28' });
  const secondId = addSyncedProposal(groupId, batch, second);
  rowsBySheet.set('CURRENT', [
    { ...sheetRow(expense), date: '2026-11-29' },
    { ...sheetRow(second), date: '2026-11-27' },
  ]);
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await syncExpenses(groupId);
    expect(result.added).toEqual([]);
    expect(result.deleted).toEqual([]);
    expect(
      service.expenses
        .findByGroupId(groupId, 100)
        .map((row) => row.id)
        .sort(),
    ).toEqual([expense.id, second.id].sort());
  }
  expect(delivery(id)?.expense_id).toBe(expense.id);
  expect(delivery(secondId)?.expense_id).toBe(second.id);
});

test('pinned sheet identity survives a cross-year date edit and excludes expenses pinned elsewhere', async () => {
  const { groupId, id, batch, expense } = seed('synced', '2026-01-01');
  service.groupSpreadsheets.setYear(groupId, 2026, 'CURRENT');
  service.groupSpreadsheets.setYear(groupId, 2025, 'OTHER');
  const other = service.expenses.create({
    ...expense,
    date: '2026-06-01',
    amount: 30,
    eur_amount: 27,
    comment: 'Other sheet merchant',
  });
  const otherId = addSyncedProposal(groupId, batch, other, 'OTHER');
  rowsBySheet.set('OTHER', [sheetRow(other)]);
  rowsBySheet.set('CURRENT', [{ ...sheetRow(expense), date: '2025-12-31' }]);
  await syncExpenses(groupId);
  await syncExpenses(groupId);
  await handleSyncCommand({ text: '/sync rollback' } as Ctx['Command'], connectedGroup(groupId));
  await syncExpenses(groupId);
  await handlePushCommand({} as Ctx['Command'], connectedGroup(groupId));
  expect(
    service.expenses
      .findByGroupId(groupId, 100)
      .map((row) => row.id)
      .sort(),
  ).toEqual([expense.id, other.id].sort());
  expect(service.expenses.findById(expense.id)?.date).toBe('2025-12-31');
  expect(delivery(id)).toMatchObject({ expense_id: expense.id, sheet_spreadsheet_id: 'CURRENT' });
  expect(delivery(otherId)).toMatchObject({
    expense_id: other.id,
    sheet_state: 'synced',
    sheet_spreadsheet_id: 'OTHER',
  });
  expect(push).not.toHaveBeenCalled();

  // Identical native rows on different pinned sheets each represent only their own owner.
  const edited = service.expenses.findById(expense.id);
  if (!edited) throw new Error('Expected date-edited bank expense');
  db.query(
    'UPDATE expenses SET date = ?, category = ?, comment = ?, amount = ?, currency = ?, eur_amount = ? WHERE id = ?',
  ).run(
    edited.date,
    edited.category,
    edited.comment,
    edited.amount,
    edited.currency,
    edited.eur_amount,
    other.id,
  );
  rowsBySheet.set('OTHER', [sheetRow({ ...edited, id: other.id })]);
  expect(await recoverBankProposalSheetDelivery(groupId)).toEqual({ requeued: 0, unresolved: 0 });
  expect(push).not.toHaveBeenCalled();

  // A genuine absence is restored to its confirmed pin, even when the edited date maps elsewhere.
  rowsBySheet.set('CURRENT', []);
  expect(await recoverBankProposalSheetDelivery(groupId)).toEqual({ requeued: 1, unresolved: 0 });
  expect(push).toHaveBeenLastCalledWith(groupId, [edited], { spreadsheetId: 'CURRENT' });
  expect(rowsBySheet.get('CURRENT')).toHaveLength(1);
  expect(rowsBySheet.get('OTHER')).toHaveLength(1);
  expect(await recoverBankProposalSheetDelivery(groupId)).toEqual({ requeued: 0, unresolved: 0 });
  expect(push).toHaveBeenCalledTimes(1);
  const finalSync = await syncExpenses(groupId);
  expect(finalSync.added).toEqual([]);
  expect(finalSync.deleted).toEqual([]);
  expect(service.expenses.findByGroupId(groupId, 100)).toHaveLength(2);
});

test('repeated archived rollback retains confirmed delivery after the restored sheet comment changes', async () => {
  const { groupId, id } = seed('synced');
  await syncExpenses(groupId);
  await handleSyncCommand({ text: '/sync rollback' } as Ctx['Command'], connectedGroup(groupId));
  await flushBankProposalSheetDelivery(groupId);
  const restored = service.expenses.findByGroupId(groupId, 100)[0];
  if (!restored) throw new Error('Expected restored expense');
  rowsBySheet.set('CURRENT', [{ ...sheetRow(restored), comment: 'Edited after restore' }]);
  await handleSyncCommand({ text: '/sync rollback' } as Ctx['Command'], connectedGroup(groupId));
  await handlePushCommand({} as Ctx['Command'], connectedGroup(groupId));
  await syncExpenses(groupId);
  expect(push).toHaveBeenCalledTimes(1);
  expect(rowsBySheet.get('CURRENT')).toHaveLength(1);
  expect(service.expenses.findByGroupId(groupId, 100)).toHaveLength(1);
  expect(delivery(id)).toMatchObject({
    expense_id: restored.id,
    sheet_state: 'synced',
    sheet_spreadsheet_id: 'CURRENT',
  });
  expect(bankLink()).toBe(restored.id);
});

test('a category-only edit followed by sync rollback push and sync never becomes a fresh append', async () => {
  const { groupId, id, expense } = seed('synced');
  rowsBySheet.set('CURRENT', [{ ...sheetRow(expense), category: 'Other category' }]);
  await syncExpenses(groupId);
  await handleSyncCommand({ text: '/sync rollback' } as Ctx['Command'], connectedGroup(groupId));
  await handlePushCommand({} as Ctx['Command'], connectedGroup(groupId));
  await syncExpenses(groupId);
  expect(push).not.toHaveBeenCalled();
  expect(rowsBySheet.get('CURRENT')).toHaveLength(1);
  expect(service.expenses.findByGroupId(groupId, 100)).toHaveLength(1);
  expect(service.expenses.findById(expense.id)?.category).toBe('Other category');
  expect(delivery(id)).toMatchObject({
    expense_id: expense.id,
    sheet_state: 'synced',
    sheet_spreadsheet_id: 'CURRENT',
  });
  expect(bankLink()).toBe(expense.id);
});

test('partial identical rows with different stored valuations remain unresolved instead of choosing an absent owner', async () => {
  const { groupId, batch, expense } = seed('synced');
  const second = service.expenses.create({ ...expense, eur_amount: 19 });
  addSyncedProposal(groupId, batch, second);
  rowsBySheet.set('CURRENT', [sheetRow(expense)]);
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await recoverBankProposalSheetDelivery(groupId)).toEqual({ requeued: 0, unresolved: 2 });
  }
  expect(push).not.toHaveBeenCalled();
  expect(rowsBySheet.get('CURRENT')).toHaveLength(1);
  expect(service.expenses.findById(expense.id)?.eur_amount).toBe(18);
  expect(service.expenses.findById(second.id)?.eur_amount).toBe(19);
});

test('fresh identical native expenses with different stored valuations each append their own valuation once', async () => {
  const { groupId, id, batch, expense } = seed('pending');
  const second = service.expenses.create({ ...expense, eur_amount: 19 });
  const secondId = addSyncedProposal(groupId, batch, second);
  db.query(
    "UPDATE bank_proposal_items SET sheet_state = 'pending', sheet_spreadsheet_id = NULL WHERE id = ?",
  ).run(secondId);
  await flushBankProposalSheetDelivery(groupId);
  await flushBankProposalSheetDelivery(groupId);
  expect(push).toHaveBeenCalledTimes(2);
  expect(rowsBySheet.get('CURRENT')?.map((row) => row.eurAmount)).toEqual([18, 19]);
  expect(delivery(id)?.sheet_state).toBe('synced');
  expect(delivery(secondId)?.sheet_state).toBe('synced');
});

test('sync holds partial identical native rows with different stored valuations and retains bank links across repeated syncs', async () => {
  const { groupId, id, batch, expense } = seed('synced');
  const second = service.expenses.create({ ...expense, eur_amount: 19 });
  const secondId = addSyncedProposal(groupId, batch, second);
  db.query(`INSERT INTO bank_transactions (connection_id, external_id, date, amount, currency,
    merchant, raw_data, matched_expense_id, status)
    SELECT connection_id, 'second-valued-row', date, amount, currency, merchant, raw_data, ?, 'confirmed'
    FROM bank_transactions LIMIT 1`).run(second.id);
  rowsBySheet.set('CURRENT', [sheetRow(second)]);
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await syncExpenses(groupId);
    expect(result.added).toEqual([]);
    expect(result.deleted).toEqual([]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]?.reason).toBe('ambiguous_bank_identity');
    expect(
      service.expenses
        .findByGroupId(groupId, 100)
        .map((row) => row.id)
        .sort(),
    ).toEqual([expense.id, second.id].sort());
    expect(service.expenses.findById(expense.id)?.eur_amount).toBe(18);
    expect(service.expenses.findById(second.id)?.eur_amount).toBe(19);
  }
  expect(delivery(id)?.expense_id).toBe(expense.id);
  expect(delivery(secondId)?.expense_id).toBe(second.id);
  expect(
    db
      .query<{ matched_expense_id: number }, []>(
        'SELECT matched_expense_id FROM bank_transactions ORDER BY id',
      )
      .all()
      .map((row) => row.matched_expense_id),
  ).toEqual([expense.id, second.id]);
  expect(push).not.toHaveBeenCalled();
  await handleSyncCommand({ text: '/sync' } as Ctx['Command'], connectedGroup(groupId));
  expect(sendMessage.mock.calls.map((call) => call[0]).join(' ')).toContain(
    'Синхронизация завершена с нерешёнными строками',
  );
  expect(sendMessage.mock.calls.map((call) => call[0]).join(' ')).toContain(
    'Неоднозначные банковские строки',
  );

  // Zero matching rows has no ambiguous surviving owner: an actual sheet deletion still applies.
  rowsBySheet.set('CURRENT', []);
  const deleted = await syncExpenses(groupId);
  expect(deleted.deleted).toHaveLength(2);
  expect(service.expenses.findByGroupId(groupId, 100)).toHaveLength(0);
  expect(delivery(id)?.expense_id).toBeNull();
  expect(delivery(secondId)?.expense_id).toBeNull();
});

test('a lost append response followed by a sheet comment edit remains unresolved across syncs without importing a duplicate', async () => {
  const { groupId, id, expense } = seed('pending');
  failAfterAppend = true;
  await flushBankProposalSheetDelivery(groupId);
  expect(delivery(id)).toMatchObject({ sheet_state: 'unknown', sheet_spreadsheet_id: 'CURRENT' });
  expect(rowsBySheet.get('CURRENT')).toHaveLength(1);
  rowsBySheet.set('CURRENT', [{ ...sheetRow(expense), comment: 'Edited after response was lost' }]);
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await syncExpenses(groupId);
    expect(result.added).toEqual([]);
    expect(result.deleted).toEqual([]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]?.reason).toBe('ambiguous_bank_identity');
    expect(service.expenses.findByGroupId(groupId, 100)).toHaveLength(1);
    expect(service.expenses.findById(expense.id)?.comment).toBe(expense.comment);
    expect(delivery(id)).toMatchObject({
      expense_id: expense.id,
      sheet_state: 'unknown',
      sheet_spreadsheet_id: 'CURRENT',
    });
    expect(bankLink()).toBe(expense.id);
  }
  await flushBankProposalSheetDelivery(groupId);
  expect(push).toHaveBeenCalledTimes(1);
  expect(rowsBySheet.get('CURRENT')).toHaveLength(1);
});

for (const scenario of [
  { field: 'comment', secondBank: true },
  { field: 'category', secondBank: false },
] as const) {
  test(`an edited ${scenario.field} survivor cannot choose between bank and competing owners`, async () => {
    const { groupId, id, batch, expense } = seed('synced');
    const second = service.expenses.create({ ...expense, eur_amount: 19 });
    const secondId = scenario.secondBank ? addSyncedProposal(groupId, batch, second) : null;
    if (scenario.secondBank) {
      db.query(`INSERT INTO bank_transactions (connection_id, external_id, date, amount, currency,
        merchant, raw_data, matched_expense_id, status)
        SELECT connection_id, 'edited-survivor-source', date, amount, currency, merchant, raw_data, ?, 'confirmed'
        FROM bank_transactions LIMIT 1`).run(second.id);
    }
    rowsBySheet.set('CURRENT', [{ ...sheetRow(second), [scenario.field]: 'Edited surviving row' }]);
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await syncExpenses(groupId);
      expect(result.added).toEqual([]);
      expect(result.deleted).toEqual([]);
      expect(result.updated).toEqual([]);
      expect(result.skipped[0]?.reason).toBe('ambiguous_bank_identity');
      expect(
        service.expenses
          .findByGroupId(groupId, 100)
          .map((row) => row.id)
          .sort(),
      ).toEqual([expense.id, second.id].sort());
      expect(service.expenses.findById(expense.id)).toMatchObject({
        category: expense.category,
        comment: expense.comment,
        eur_amount: 18,
      });
      expect(service.expenses.findById(second.id)).toMatchObject({
        category: second.category,
        comment: second.comment,
        eur_amount: 19,
      });
      expect(delivery(id)?.expense_id).toBe(expense.id);
      expect(bankLink()).toBe(expense.id);
      if (secondId !== null) {
        expect(delivery(secondId)?.expense_id).toBe(second.id);
        expect(
          db
            .query<{ matched_expense_id: number }, []>(
              "SELECT matched_expense_id FROM bank_transactions WHERE external_id = 'edited-survivor-source'",
            )
            .get()?.matched_expense_id,
        ).toBe(second.id);
      }
    }
  });
}

for (const state of ['unknown', 'sending'] as const) {
  test(`a currency-only sheet edit of a pinned ${state} append remains unresolved without a second expense`, async () => {
    const { groupId, id, expense } = seed(state);
    rowsBySheet.set('CURRENT', [
      { ...sheetRow(expense), amounts: { EUR: expense.amount }, eurAmount: expense.amount },
    ]);
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await syncExpenses(groupId);
      expect(result.added).toEqual([]);
      expect(result.deleted).toEqual([]);
      expect(result.skipped[0]?.reason).toBe('ambiguous_bank_identity');
      expect(service.expenses.findByGroupId(groupId, 100)).toHaveLength(1);
      expect(service.expenses.findById(expense.id)).toMatchObject({
        currency: 'USD',
        amount: 20,
        eur_amount: 18,
      });
      expect(delivery(id)).toMatchObject({
        expense_id: expense.id,
        sheet_state: state,
        sheet_spreadsheet_id: 'CURRENT',
      });
      expect(bankLink()).toBe(expense.id);
    }
    expect(push).not.toHaveBeenCalled();
  });
}

test('consumed bank edits do not remain eligible to block a later independent unmatched row', async () => {
  const { groupId, id, expense } = seed('synced');
  rowsBySheet.set('CURRENT', [
    { ...sheetRow(expense), comment: 'Edited bank comment' },
    { ...sheetRow(expense), comment: 'Separate ordinary expense' },
  ]);
  const result = await syncExpenses(groupId);
  expect(result.updated).toHaveLength(1);
  expect(result.added).toHaveLength(1);
  expect(result.skipped).toEqual([]);
  expect(service.expenses.findById(expense.id)?.comment).toBe('Edited bank comment');
  expect(service.expenses.findByGroupId(groupId, 100)).toHaveLength(2);
  expect(delivery(id)?.expense_id).toBe(expense.id);
  expect(bankLink()).toBe(expense.id);
});

test.each([
  'unknown',
  'delete_unknown',
] as const)('a partial equal-valued native group with a %s pinned owner retains both bank owners across syncs', async (state) => {
  const { groupId, id, batch, expense } = seed('synced');
  const second = service.expenses.create({ ...expense });
  const secondId = addSyncedProposal(groupId, batch, second);
  db.query('UPDATE bank_proposal_items SET sheet_state = ? WHERE id = ?').run(state, secondId);
  db.query(`INSERT INTO bank_transactions (connection_id, external_id, date, amount, currency,
    merchant, raw_data, matched_expense_id, status)
    SELECT connection_id, 'uncertain-delete-peer', date, amount, currency, merchant, raw_data, ?, 'confirmed'
    FROM bank_transactions LIMIT 1`).run(second.id);
  rowsBySheet.set('CURRENT', [sheetRow(expense)]);
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await syncExpenses(groupId);
    expect(result.added).toEqual([]);
    expect(result.deleted).toEqual([]);
    expect(result.updated).toEqual([]);
    expect(result.skipped[0]?.reason).toBe('ambiguous_bank_identity');
    expect(
      service.expenses
        .findByGroupId(groupId, 100)
        .map((row) => row.id)
        .sort(),
    ).toEqual([expense.id, second.id].sort());
    expect(delivery(id)).toMatchObject({
      expense_id: expense.id,
      sheet_state: 'synced',
      sheet_spreadsheet_id: 'CURRENT',
    });
    expect(delivery(secondId)).toMatchObject({
      expense_id: second.id,
      sheet_state: state,
      sheet_spreadsheet_id: 'CURRENT',
    });
    expect(bankLink()).toBe(expense.id);
    expect(
      db
        .query<{ matched_expense_id: number }, []>(
          "SELECT matched_expense_id FROM bank_transactions WHERE external_id = 'uncertain-delete-peer'",
        )
        .get()?.matched_expense_id,
    ).toBe(second.id);
  }
  expect(push).not.toHaveBeenCalled();
});

test('a stale append read cannot confirm a durable deletion claim, including later flushes', async () => {
  const { groupId, id, expense } = seed('unknown');
  rowsBySheet.set('CURRENT', [sheetRow(expense)]);
  onRead = async () => {
    db.query("UPDATE bank_proposal_items SET sheet_state = 'synced' WHERE id = ?").run(id);
    db.query("UPDATE bank_proposal_items SET sheet_state = 'delete_unknown' WHERE id = ?").run(id);
  };
  await flushBankProposalSheetDelivery(groupId);
  expect(delivery(id)).toMatchObject({
    sheet_state: 'delete_unknown',
    sheet_spreadsheet_id: 'CURRENT',
  });
  expect(protectedBankProposalExpenseIds(groupId).has(expense.id)).toBe(true);
  await flushBankProposalSheetDelivery(groupId);
  expect(reads).toHaveBeenCalledTimes(1);
  expect(push).not.toHaveBeenCalled();
  expect(bankLink()).toBe(expense.id);
});

test('a persisted deletion claim stays unresolved under ordinary recovery even when a matching row is visible', async () => {
  const { groupId, id, expense } = seed('delete_unknown');
  rowsBySheet.set('CURRENT', [sheetRow(expense)]);
  const result = await recoverBankProposalSheetDelivery(groupId);
  expect(result).toEqual({ requeued: 0, unresolved: 1 });
  expect(delivery(id)?.sheet_state).toBe('delete_unknown');
  expect(reads).not.toHaveBeenCalled();
  expect(push).not.toHaveBeenCalled();
  expect(bankLink()).toBe(expense.id);
});

for (const state of ['sending', 'unknown', 'delete_unknown'] as const) {
  test(`partial equal-valued coverage with a ${state} owner does not requeue or append its synced peer`, async () => {
    const { groupId, id, batch, expense } = seed(state);
    const second = service.expenses.create({ ...expense });
    const secondId = addSyncedProposal(groupId, batch, second);
    rowsBySheet.set('CURRENT', [sheetRow(second)]);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await recoverBankProposalSheetDelivery(groupId)).toEqual({
        requeued: 0,
        unresolved: 2,
      });
      expect(push).not.toHaveBeenCalled();
      expect(rowsBySheet.get('CURRENT')).toHaveLength(1);
      expect(delivery(id)).toMatchObject({
        expense_id: expense.id,
        sheet_state: state === 'sending' ? 'unknown' : state,
        sheet_spreadsheet_id: 'CURRENT',
      });
      expect(delivery(secondId)).toMatchObject({
        expense_id: second.id,
        sheet_state: 'synced',
        sheet_spreadsheet_id: 'CURRENT',
      });
      expect(service.expenses.findByGroupId(groupId, 100)).toHaveLength(2);
      expect(bankLink()).toBe(expense.id);
    }
    await handlePushCommand({} as Ctx['Command'], connectedGroup(groupId));
    expect(push).not.toHaveBeenCalled();
    expect(sendMessage.mock.calls.map((call) => call[0]).join(' ')).toContain(
      'Ожидают сверки с таблицей: 2',
    );
  });
}

for (const reverse of [false, true]) {
  test(`ordinary ambiguity is held before writes in ${reverse ? 'reverse' : 'forward'} sheet order`, async () => {
    const { groupId, id, expense } = seed('synced');
    const ordinary = service.expenses.create({ ...expense, comment: 'Ordinary owner' });
    const sheetRows = [
      { ...sheetRow(expense), comment: 'Third comment' },
      { ...sheetRow(ordinary), category: 'Edited category' },
    ];
    rowsBySheet.set('CURRENT', reverse ? sheetRows.reverse() : sheetRows);
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await syncExpenses(groupId);
      expect(result.added).toEqual([]);
      expect(result.deleted).toEqual([]);
      expect(result.updated).toEqual([]);
      expect(result.skipped).toHaveLength(2);
      expect(result.skipped.every((row) => row.reason === 'ambiguous_bank_identity')).toBe(true);
      expect(
        service.expenses
          .findByGroupId(groupId, 100)
          .map((row) => row.id)
          .sort(),
      ).toEqual([expense.id, ordinary.id].sort());
      expect(service.expenses.findById(ordinary.id)?.category).toBe(ordinary.category);
      expect(delivery(id)?.expense_id).toBe(expense.id);
      expect(bankLink()).toBe(expense.id);
    }
  });
}

test('recovery reports incomplete postwrite coverage when a differently valued ordinary peer remains absent', async () => {
  const { groupId, expense } = seed('synced');
  const ordinary = service.expenses.create({ ...expense, eur_amount: 19 });
  expect(await recoverBankProposalSheetDelivery(groupId)).toEqual({ requeued: 1, unresolved: 1 });
  expect(push).toHaveBeenCalledTimes(1);
  expect(rowsBySheet.get('CURRENT')).toHaveLength(1);
  expect(service.expenses.findByGroupId(groupId, 100)).toHaveLength(2);
  expect(service.expenses.findById(ordinary.id)?.eur_amount).toBe(19);
  await handlePushCommand({} as Ctx['Command'], connectedGroup(groupId));
  expect(sendMessage.mock.calls.map((call) => call[0]).join(' ')).toContain(
    'Ожидают сверки с таблицей: 1',
  );
  expect(push).toHaveBeenCalledTimes(1);
  expect(await recoverBankProposalSheetDelivery(groupId)).toEqual({ requeued: 0, unresolved: 1 });
});

for (const order of [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0],
] as const) {
  test(`transitive bank ambiguity is propagated before imports for sheet order ${order.join('-')}`, async () => {
    const { groupId, id, expense } = seed('synced');
    const ordinary = service.expenses.create({ ...expense, comment: 'Ordinary bridge' });
    const finalOwner = service.expenses.create({ ...ordinary, category: 'Second category' });
    const sheetRows = [
      { ...sheetRow(expense), comment: 'Shared third comment' },
      { ...sheetRow(ordinary), category: 'Third category' },
      {
        ...sheetRow(finalOwner),
        amounts: { EUR: finalOwner.amount },
        eurAmount: finalOwner.amount,
      },
    ];
    rowsBySheet.set(
      'CURRENT',
      order.map((index) => {
        const row = sheetRows[index];
        if (!row) throw new Error('Missing synthetic permutation row');
        return row;
      }),
    );
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await syncExpenses(groupId);
      expect(result.added).toEqual([]);
      expect(result.deleted).toEqual([]);
      expect(result.updated).toEqual([]);
      expect(result.skipped).toHaveLength(3);
      expect(result.skipped.every((row) => row.reason === 'ambiguous_bank_identity')).toBe(true);
      expect(
        service.expenses
          .findByGroupId(groupId, 100)
          .map((row) => row.id)
          .sort(),
      ).toEqual([expense.id, ordinary.id, finalOwner.id].sort());
      expect(service.expenses.findById(ordinary.id)).toMatchObject({
        category: ordinary.category,
        comment: ordinary.comment,
      });
      expect(service.expenses.findById(finalOwner.id)).toMatchObject({
        category: finalOwner.category,
        currency: finalOwner.currency,
      });
      expect(delivery(id)?.expense_id).toBe(expense.id);
      expect(bankLink()).toBe(expense.id);
    }
  });
}
