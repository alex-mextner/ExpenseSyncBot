// Exercise the edit callback and transfer reconciliation against the real SQLite repositories.
import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import type { TelegramMessage } from '@gramio/types';
import { database } from '../../database';
import * as senderModule from '../../services/bank/telegram-sender';
import { clearTestDb } from '../../test-utils/db';
import { handleBankEditCallback } from './bank/confirm-callbacks';

const db = database.getDb();
let groupId: number;
let connectionId: number;
let transactionId: number;
const chatId = -100100;
const spies: { mockRestore: () => void }[] = [];

const transferData = () => ({
  connection_id: connectionId,
  external_id: 'own-debit',
  account_id: 'from',
  date: '2026-11-29',
  amount: 25,
  sign_type: 'debit' as const,
  currency: 'GEL',
  raw_data: JSON.stringify({
    own_transfer: { from: { accountId: 'from' }, to: { accountId: 'to' } },
    notify: true,
  }),
});

function promoteTransfer(): void {
  database.bankTransactions.storeOwnTransfer(transferData(), {
    externalId: 'own-credit',
    accountId: 'to',
  });
}

function callbackContext() {
  return {
    from: { id: 42 },
    answerCallbackQuery: mock((_data?: unknown) => Promise.resolve()),
  };
}

beforeEach(() => {
  clearTestDb(db);
  groupId = database.groups.create({ telegram_group_id: chatId }).id;
  connectionId = database.bankConnections.create({
    group_id: groupId,
    bank_name: 'tbc-ge',
    display_name: 'TBC',
    status: 'active',
  }).id;
  const inserted = database.bankTransactions.insertIgnore({
    ...transferData(),
    raw_data: '{}',
    status: 'pending',
  });
  if (!inserted) throw new Error('Pending transaction fixture was not inserted');
  transactionId = inserted.id;
  spies.push(
    spyOn(senderModule, 'sendMessage').mockResolvedValue({ message_id: 100 } as TelegramMessage),
  );
});

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

afterAll(() => db.close());

describe('bank edit claim', () => {
  test('keeps the pending read and edit claim atomic against transfer promotion', async () => {
    const findById = database.bankTransactions.findById.bind(database.bankTransactions);
    const readSpy = spyOn(database.bankTransactions, 'findById').mockImplementation((id, owner) => {
      const row = findById(id, owner);
      // A second writer can promote the row in an unprotected read/write gap.
      if (id === transactionId && !db.inTransaction) promoteTransfer();
      return row;
    });
    spies.push(readSpy);
    const ctx = callbackContext();
    await handleBankEditCallback(
      ctx as unknown as Parameters<typeof handleBankEditCallback>[0],
      transactionId,
      chatId,
    );
    readSpy.mockRestore();

    // Reconciliation after the claim must preserve the user's active edit too.
    promoteTransfer();
    const row = findById(transactionId, groupId);
    expect(row?.status).toBe('pending');
    expect(row?.edit_in_progress).toBe(1);
    expect(row?.telegram_message_id).toBe(100);
    expect(senderModule.sendMessage).toHaveBeenCalledTimes(1);
  });

  test('rejects an edit when transfer promotion wins first', async () => {
    promoteTransfer();
    const ctx = callbackContext();
    await handleBankEditCallback(
      ctx as unknown as Parameters<typeof handleBankEditCallback>[0],
      transactionId,
      chatId,
    );

    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: 'Транзакция уже обработана' });
    expect(senderModule.sendMessage).not.toHaveBeenCalled();
    const row = database.bankTransactions.findById(transactionId, groupId);
    expect(row?.status).toBe('skipped');
    expect(row?.edit_in_progress).toBe(0);
  });

  test('keeps another active edit as the only edit for the connection', async () => {
    const other = database.bankTransactions.insertIgnore({
      ...transferData(),
      external_id: 'other',
      raw_data: '{}',
      status: 'pending',
    });
    if (!other) throw new Error('Other edit fixture was not inserted');
    database.bankTransactions.setEditInProgress(other.id, true);
    const ctx = callbackContext();
    await handleBankEditCallback(
      ctx as unknown as Parameters<typeof handleBankEditCallback>[0],
      transactionId,
      chatId,
    );

    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({
      text: 'Сначала заверши текущее исправление',
    });
    expect(senderModule.sendMessage).not.toHaveBeenCalled();
    expect(database.bankTransactions.findById(transactionId, groupId)?.edit_in_progress).toBe(0);
    expect(database.bankTransactions.findById(other.id, groupId)?.edit_in_progress).toBe(1);
  });
});
