// Tests for BankTransactionsRepository — covers insert deduplication, filtering, and group_id security.
import type { Database } from 'bun:sqlite';
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { clearTestDb, createTestDb } from '../../test-utils/db';
import { BankConnectionsRepository } from './bank-connections.repository';
import { BankTransactionsRepository } from './bank-transactions.repository';
import { GroupRepository } from './group.repository';

let db: Database;
let repo: BankTransactionsRepository;
let connectionId: number;
let groupId: number;

db = createTestDb();
repo = new BankTransactionsRepository(db);
const connRepo = new BankConnectionsRepository(db);
const groupRepo = new GroupRepository(db);

afterAll(() => db.close());

beforeEach(() => {
  clearTestDb(db);
  const group = groupRepo.create({ telegram_group_id: Date.now() });
  groupId = group.id;
  connectionId = connRepo.create({
    group_id: group.id,
    bank_name: 'tbc',
    display_name: 'TBC',
    status: 'active',
  }).id;
});

const baseTx = {
  connection_id: 0, // set in tests
  external_id: 'ext-001',
  date: '2026-03-27',
  amount: 45.0,
  sign_type: 'debit' as const,
  currency: 'GEL',
  raw_data: '{}',
  status: 'pending' as const,
};

describe('BankTransactionsRepository', () => {
  test('insertIgnore inserts new transaction', () => {
    const tx = repo.insertIgnore({ ...baseTx, connection_id: connectionId });
    expect(tx).not.toBeNull();
    expect(tx?.amount).toBe(45.0);
    expect(tx?.status).toBe('pending');
  });

  test('insertIgnore returns null on duplicate external_id', () => {
    repo.insertIgnore({ ...baseTx, connection_id: connectionId });
    const duplicate = repo.insertIgnore({ ...baseTx, connection_id: connectionId });
    expect(duplicate).toBeNull();
  });

  test('findPendingByConnectionId returns only pending', () => {
    repo.insertIgnore({ ...baseTx, connection_id: connectionId });
    repo.insertIgnore({
      ...baseTx,
      connection_id: connectionId,
      external_id: 'ext-002',
      status: 'confirmed',
    });
    const pending = repo.findPendingByConnectionId(connectionId);
    expect(pending).toHaveLength(1);
    expect(pending.at(0)?.external_id).toBe('ext-001');
  });

  test('findById requires correct groupId (security)', () => {
    const tx = repo.insertIgnore({ ...baseTx, connection_id: connectionId });
    expect(tx).not.toBeNull();
    if (!tx) return;
    expect(repo.findById(tx.id, groupId)).not.toBeNull();
    expect(repo.findById(tx.id, groupId + 999)).toBeNull();
  });

  test('findByGroupId scopes to group', () => {
    repo.insertIgnore({ ...baseTx, connection_id: connectionId });
    const results = repo.findByGroupId(groupId, {});
    expect(results).toHaveLength(1);
  });

  test('findByGroupId filters by status', () => {
    repo.insertIgnore({
      ...baseTx,
      connection_id: connectionId,
      external_id: 'e1',
      status: 'pending',
    });
    repo.insertIgnore({
      ...baseTx,
      connection_id: connectionId,
      external_id: 'e2',
      status: 'confirmed',
    });
    const pending = repo.findByGroupId(groupId, { status: 'pending' });
    expect(pending).toHaveLength(1);
  });

  test('updateStatus changes status', () => {
    const tx = repo.insertIgnore({ ...baseTx, connection_id: connectionId });
    expect(tx).not.toBeNull();
    if (!tx) return;
    repo.updateStatus(tx.id, groupId, 'confirmed');
    expect(repo.findById(tx.id, groupId)?.status).toBe('confirmed');
  });

  test('setTelegramMessageId stores message id', () => {
    const tx = repo.insertIgnore({ ...baseTx, connection_id: connectionId });
    expect(tx).not.toBeNull();
    if (!tx) return;
    repo.setTelegramMessageId(tx.id, 12345);
    expect(repo.findById(tx.id, groupId)?.telegram_message_id).toBe(12345);
  });

  test('setEditInProgress toggles flag', () => {
    const tx = repo.insertIgnore({ ...baseTx, connection_id: connectionId });
    expect(tx).not.toBeNull();
    if (!tx) return;
    repo.setEditInProgress(tx.id, true);
    expect(repo.findById(tx.id, groupId)?.edit_in_progress).toBe(1);
    repo.setEditInProgress(tx.id, false);
    expect(repo.findById(tx.id, groupId)?.edit_in_progress).toBe(0);
  });

  test('confirm-claim transaction prevents duplicate expense on concurrent calls (TOCTOU)', () => {
    const tx = repo.insertIgnore({ ...baseTx, connection_id: connectionId });
    expect(tx).not.toBeNull();
    if (!tx) return;

    // Mirrors the handleBankConfirmCallback atomic claim pattern.
    const claimTx = db.transaction(() => {
      const freshTx = repo.findById(tx.id, groupId);
      if (!freshTx) return null;
      if (freshTx.status !== 'pending') return false as const;
      repo.updateStatus(tx.id, groupId, 'confirmed');
      return freshTx;
    });

    // First caller claims the transaction successfully.
    const first = claimTx();
    expect(first).not.toBeNull();
    expect(first).not.toBe(false);
    expect(first !== null && first !== false && first.id).toBe(tx.id);

    // Second caller sees status='confirmed' — returns false, no duplicate.
    const second = claimTx();
    expect(second).toBe(false);
  });

  test('confirm-claim transaction returns null for nonexistent tx', () => {
    const claimTx = db.transaction(() => {
      const freshTx = repo.findById(999999, groupId);
      if (!freshTx) return null;
      if (freshTx.status !== 'pending') return false as const;
      repo.updateStatus(999999, groupId, 'confirmed');
      return freshTx;
    });

    expect(claimTx()).toBeNull();
  });

  describe('findUnmatched', () => {
    test('excludes transactions linked via matched_receipt_id (Variant A)', () => {
      // Unlinked tx — must appear
      repo.insertIgnore({
        ...baseTx,
        connection_id: connectionId,
        external_id: 'unlinked',
      });
      // Receipt-linked tx — must NOT appear (1:N link via matched_receipt_id only)
      db.exec(`
        INSERT INTO receipts (group_id, image_path, total_amount, currency, date, created_at)
        VALUES (${groupId}, '/tmp/r.jpg', 45, 'GEL', '2026-03-27', '2026-03-27T00:00:00Z')
      `);
      const receipt = db.query<{ id: number }, []>('SELECT last_insert_rowid() as id').get() as {
        id: number;
      };
      db.exec(`
        INSERT INTO bank_transactions
          (connection_id, external_id, date, amount, currency, raw_data, status, matched_receipt_id)
        VALUES (${connectionId}, 'receipt-linked', '2026-03-27', 45, 'GEL', '{}', 'confirmed', ${receipt.id})
      `);

      const unmatched = repo.findUnmatched(groupId, '2026-03-01', '2026-03-31');
      expect(unmatched).toHaveLength(1);
      expect(unmatched[0]?.external_id).toBe('unlinked');
    });
  });
});

describe('own-transfer notice delivery', () => {
  test('only updates the message of a queued own transfer', () => {
    const ordinary = repo.insertIgnore({
      ...baseTx,
      connection_id: connectionId,
      status: 'skipped',
    });
    if (!ordinary) throw new Error('Expected the ordinary transaction to be inserted');
    repo.setOwnTransferMessageId(ordinary.id, 42);
    expect(repo.findById(ordinary.id, groupId)?.telegram_message_id).toBeNull();
  });

  test('an undelivered own transfer stays queued without entering the expense pipeline', () => {
    const transfer = repo.insertIgnore({
      ...baseTx,
      connection_id: connectionId,
      status: 'skipped',
      raw_data: JSON.stringify({ own_transfer: {}, notify: true }),
    });
    if (!transfer) throw new Error('Expected the transfer to be inserted');
    expect(repo.findUnsentOwnTransfers(connectionId)).toEqual([transfer]);
    expect(repo.findPendingByConnectionId(connectionId)).toEqual([]);
    expect(repo.findUnmatched(groupId, baseTx.date, baseTx.date)).toEqual([]);

    repo.setOwnTransferMessageId(transfer.id, 42);
    repo.setOwnTransferMessageId(transfer.id, 43);
    expect(repo.findById(transfer.id, groupId)?.telegram_message_id).toBe(42);
    expect(repo.findUnsentOwnTransfers(connectionId)).toEqual([]);
  });
});

describe('storeOwnTransfer', () => {
  const credit = { accountId: 'destination', externalId: 'incoming-leg' };
  const rawTransfer = JSON.stringify({ own_transfer: { to: credit }, notify: true });

  test('keeps one record when both legs were independently seen by the old sync', () => {
    const debit = repo.insertIgnore({
      ...baseTx,
      connection_id: connectionId,
      account_id: 'source',
    });
    if (!debit) throw new Error('Expected the unconfirmed debit to be inserted');
    repo.setPrefill(debit.id, 'Old category', '');
    repo.setTelegramMessageId(debit.id, 31);
    repo.insertIgnore({
      ...baseTx,
      connection_id: connectionId,
      external_id: credit.externalId,
      account_id: credit.accountId,
      status: 'skipped_reversal',
      sign_type: 'credit',
    });

    const transfer = {
      ...baseTx,
      connection_id: connectionId,
      account_id: 'source',
      raw_data: rawTransfer,
    };
    repo.storeOwnTransfer(transfer, credit);
    repo.storeOwnTransfer(transfer, credit);
    repo.setTelegramMessageId(debit.id, 99);
    repo.setPrefill(debit.id, 'Late category', '');

    expect(repo.findByGroupId(groupId, {})).toMatchObject([
      {
        id: debit.id,
        status: 'skipped',
        sign_type: 'debit',
        telegram_message_id: null,
        prefill_category: null,
        raw_data: rawTransfer,
      },
    ]);
    expect(repo.findUnsentOwnTransfers(connectionId).map(({ id }) => id)).toEqual([debit.id]);
    repo.setOwnTransferMessageId(debit.id, 42);
    repo.setTelegramMessageId(debit.id, 100);
    expect(repo.findById(debit.id, groupId)?.telegram_message_id).toBe(42);
  });

  test('preserves a previously confirmed debit', () => {
    const debit = repo.insertIgnore({
      ...baseTx,
      connection_id: connectionId,
      status: 'confirmed',
    });
    if (!debit) throw new Error('Expected the confirmed debit to be inserted');
    repo.storeOwnTransfer(
      { ...baseTx, connection_id: connectionId, raw_data: rawTransfer },
      credit,
    );
    expect(repo.findByGroupId(groupId, {})).toEqual([debit]);
    expect(repo.findUnsentOwnTransfers(connectionId)).toEqual([]);
  });
});
