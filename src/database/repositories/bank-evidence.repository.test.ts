// Real SQLite checks for bank booking transitions and preserved accounting links.

import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { createTestDb } from '../../test-utils/db';
import { BankTransactionsRepository } from './bank-transactions.repository';

let db: Database;
let repo: BankTransactionsRepository;
beforeEach(() => {
  db = createTestDb();
  db.exec(`INSERT INTO groups(id, telegram_group_id) VALUES(1,-1001);
    INSERT INTO bank_connections(id,group_id,bank_name,display_name) VALUES(1,1,'test','Test');`);
  repo = new BankTransactionsRepository(db);
});
afterEach(() => db.close());

function data(hold: boolean | null) {
  return {
    connection_id: 1,
    external_id: 'stable-operation',
    account_id: 'card',
    date: '2026-11-25',
    amount: 20,
    currency: 'USD',
    sign_type: 'debit' as const,
    status: 'pending' as const,
    merchant: 'Example',
    raw_data: JSON.stringify({ hold }),
    invoice_amount: 18,
    invoice_currency: 'EUR',
  };
}

test('a late hold becomes booked once without replacing the operation ID', () => {
  const held = repo.storeEvidence(data(true), '2026-11-25T10:00:00Z');
  assert(held);
  expect(held.booked_at).toBeNull();
  const booked = repo.storeEvidence(data(false), '2026-12-04T10:00:00Z');
  assert(booked);
  expect(booked.id).toBe(held.id);
  expect(booked.booked_at).toBe('2026-12-04T10:00:00Z');
  expect(booked.invoice_amount).toBe(18);
  expect(repo.storeEvidence(data(false), '2026-12-04T10:30:00Z')).toBeNull();
  expect(repo.findById(held.id, 1)?.booked_at).toBe('2026-12-04T10:00:00Z');
});

test('unknown state never becomes booked and a stale hold cannot undo settlement', () => {
  const unknown = repo.storeEvidence(data(null), '2026-11-25T10:00:00Z');
  assert(unknown);
  expect(unknown.booked_at).toBeNull();
  repo.storeEvidence(data(false), '2026-12-04T10:00:00Z');
  expect(repo.storeEvidence(data(true), '2026-12-04T11:00:00Z')).toBeNull();
  expect(JSON.parse(repo.findById(unknown.id, 1)?.raw_data ?? '{}').hold).toBe(false);
});

test('bank refresh preserves an already recorded expense and its links', () => {
  db.exec(`INSERT INTO users(id,telegram_id,group_id) VALUES(1,10,1);
    INSERT INTO expenses(id,group_id,user_id,date,category,comment,amount,currency,eur_amount)
    VALUES(1,1,1,'2026-11-25','Tools','Example',20,'USD',18);`);
  const tx = repo.storeEvidence(data(false), '2026-11-25T10:00:00Z');
  assert(tx);
  repo.setMatchedExpense(tx.id, 1, 1);
  repo.updateStatus(tx.id, 1, 'confirmed');
  repo.storeEvidence({ ...data(false), amount: 21 }, '2026-12-04T10:00:00Z');
  expect(repo.findById(tx.id, 1)).toMatchObject({
    amount: 20,
    matched_expense_id: 1,
    status: 'confirmed',
  });
});

test('historical snapshots remain ineligible for live delivery, while their held rows can later settle live', () => {
  const historical = repo.storeEvidence(data(false), '2026-12-04T10:00:00Z', 'historical');
  assert(historical);
  expect(historical.booking_origin).toBe('historical');
  repo.storeEvidence(data(false), '2026-12-04T10:30:00Z', 'live');
  expect(repo.findById(historical.id, 1)?.booking_origin).toBe('historical');
  const hold = { ...data(true), external_id: 'historical-held' };
  const held = repo.storeEvidence(hold, '2026-12-04T10:00:00Z', 'historical');
  assert(held);
  const booked = repo.storeEvidence(
    { ...hold, raw_data: '{"hold":false}' },
    '2026-12-05T10:00:00Z',
    'live',
  );
  assert(booked);
  expect(booked).toMatchObject({
    id: held.id,
    booking_origin: 'live',
    booked_at: '2026-12-05T10:00:00Z',
  });
});

test('held refunds refresh their booked evidence without reopening expense actions', () => {
  const heldData = {
    ...data(true),
    external_id: 'refund-1',
    sign_type: 'credit' as const,
    status: 'skipped_reversal' as const,
    amount: 5,
    invoice_amount: 4.5,
    raw_data: JSON.stringify({ hold: true, refund_of_external_id: 'stable-operation' }),
  };
  const held = repo.storeEvidence(heldData, '2026-11-26T10:00:00Z');
  if (!held) throw new Error('Expected held refund');
  const booked = repo.storeEvidence(
    {
      ...heldData,
      amount: 6,
      invoice_amount: 5.4,
      raw_data: JSON.stringify({ hold: false, refund_of_external_id: 'stable-operation' }),
    },
    '2026-12-04T10:00:00Z',
  );
  expect(booked).toMatchObject({
    id: held.id,
    status: 'skipped_reversal',
    amount: 6,
    booked_at: '2026-12-04T10:00:00Z',
  });
  expect(JSON.parse(repo.findById(held.id, 1)?.raw_data ?? '{}')).toMatchObject({
    hold: false,
    refund_of_external_id: 'stable-operation',
  });
});

test('economic corrections invalidate old card buttons, while metadata refreshes do not', () => {
  const tx = repo.storeEvidence(data(false), '2026-11-25T10:00:00Z');
  if (!tx) throw new Error('Expected debit');
  repo.setTelegramMessageId(tx.id, 700);
  const corrected = repo.storeEvidence({ ...data(false), amount: 25 }, '2026-12-04T10:00:00Z');
  expect(corrected).toMatchObject({ amount: 25, telegram_message_id: 700, evidence_revision: 1 });
  repo.storeEvidence(
    { ...data(false), amount: 25, raw_data: '{"hold":false,"bank_note":"updated"}' },
    '2026-12-04T10:30:00Z',
  );
  expect(repo.findById(tx.id, 1)?.evidence_revision).toBe(1);
});
