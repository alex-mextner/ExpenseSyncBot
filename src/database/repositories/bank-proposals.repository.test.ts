// Exercises durable bank proposals against the real SQLite schema and transactions.

import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { createTestDb } from '../../test-utils/db';
import { BankProposalsRepository } from './bank-proposals.repository';

let db: Database;
beforeEach(() => {
  db = createTestDb();
});
afterEach(() => {
  db.close();
});

test('bank proposal migration creates persistent review state and keeps notifications disabled', () => {
  const tables = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'bank_proposal_%'",
    )
    .all()
    .map((row) => row.name);
  expect(tables).toContain('bank_proposal_settings');
  expect(tables).toContain('bank_proposal_batches');
  expect(tables).toContain('bank_proposal_items');
});

test('reading proposal settings creates an isolated disabled default', () => {
  db.query('INSERT INTO groups (id, telegram_group_id) VALUES (1, -1001)').run();
  const repo = new BankProposalsRepository(db);
  expect(repo.settings(1)).toMatchObject({ enabled: 0, timezone: 'Europe/Belgrade' });
  expect(repo.settings(999)).toBeNull();
});

// A synthetic booked debit, never a copied production transaction.
function seed() {
  db.exec(`
    INSERT INTO groups (id, telegram_group_id) VALUES (1, -1001), (2, -1002);
    INSERT INTO users (id, telegram_id, group_id) VALUES (1, 11, 1);
    INSERT INTO categories (id, group_id, name) VALUES (1, 1, 'Tools'), (2, 2, 'Other group');
    INSERT INTO bank_connections (id, group_id, bank_name, display_name) VALUES (1, 1, 'test', 'Test');
    INSERT INTO bank_transactions
      (id, connection_id, external_id, date, amount, currency, merchant, raw_data)
      VALUES (1, 1, 'booked-1', '2026-11-03', 20, 'USD', 'Example service', '{"hold":false}'),
             (2, 1, 'booked-2', '2026-11-17', 15, 'USD', 'Example service', '{"hold":false}');
  `);
  return new BankProposalsRepository(db);
}

function candidate() {
  return {
    key: 'monthly:2026-11:example:USD',
    kind: 'monthly' as const,
    merchantKey: 'example',
    merchantName: 'Example service',
    date: '2026-11-30',
    transactionIds: [1, 2],
    matchedTransactionIds: [],
    amount: 35,
    currency: 'USD' as const,
    usdAmount: 35,
    eurAmount: 32,
    reason: '',
    mcc: null,
  };
}

function prepare(repo: BankProposalsRepository) {
  const batch = repo.ensureBatch(1, 'monthly:2026-11', 7);
  repo.bindMessage(batch.id, 1, 900);
  const item = repo.upsert(1, batch.id, candidate());
  if (!item) throw new Error('Expected a proposal');
  repo.setCategories(item.id, 1, [1]);
  const found = repo.find(item.id, 1);
  assert(found);
  return found;
}

function writeExpense() {
  return Number(
    db
      .query(`
    INSERT INTO expenses (group_id, user_id, date, category, comment, amount, currency, eur_amount)
    VALUES (1, 1, '2026-11-30', 'Tools', 'Example service', 35, 'USD', 32)
  `)
      .run().lastInsertRowid,
  );
}

test('proposal upsert is durable and changes revision only when its facts change', () => {
  const repo = seed();
  const item = prepare(repo);
  const same = repo.upsert(1, item.batch_id, candidate());
  assert(same);
  expect(same.id).toBe(item.id);
  expect(same.revision).toBe(item.revision);
  const changed = repo.upsert(1, item.batch_id, { ...candidate(), reason: 'New evidence' });
  assert(changed);
  expect(changed.revision).toBe(item.revision + 1);
  expect(new BankProposalsRepository(db).find(item.id, 1)?.payload.reason).toBe('New evidence');
  expect(repo.find(item.id, 2)).toBeNull();
});

test('category ownership is checked before it can be selected', () => {
  const repo = seed();
  const item = prepare(repo);
  expect(repo.selectCategory(item.id, 1, item.revision, 2)).toBe(false);
  expect(repo.find(item.id, 1)?.category_id).toBe(1);
  expect(repo.selectCategory(item.id, 1, item.revision, 1)).toBe(true);
});

test('an uncertain Telegram send is not blindly retried after a restart', () => {
  const repo = seed();
  const batch = repo.ensureBatch(1, 'monthly:2026-11', 7);
  expect(repo.claimDelivery(batch.id, 1)).toBe(true);
  repo.markDeliveryUnknown(batch.id, 1);
  expect(new BankProposalsRepository(db).claimDelivery(batch.id, 1)).toBe(false);
  expect(repo.ensureBatch(1, 'monthly:2026-11', 7).id).toBe(batch.id);
});

test('recording is atomic and a double click returns the same expense', () => {
  const repo = seed();
  const item = prepare(repo);
  const first = repo.confirm(item.id, 1, item.revision, 900, 7, candidate, writeExpense);
  expect(first.status).toBe('recorded');
  const second = repo.confirm(item.id, 1, item.revision, 900, 7, candidate, writeExpense);
  expect(second.status).toBe('already_recorded');
  expect(db.query('SELECT COUNT(*) AS n FROM expenses').get()).toEqual({ n: 1 });
  const links = db
    .query<{ matched_expense_id: number }, []>('SELECT matched_expense_id FROM bank_transactions')
    .all();
  expect(new Set(links.map((row) => row.matched_expense_id)).size).toBe(1);
  expect(repo.find(item.id, 1)?.status).toBe('recorded');
});

test('changed source links force a refreshed card instead of another expense', () => {
  const repo = seed();
  const item = prepare(repo);
  const existing = writeExpense();
  db.query('UPDATE bank_transactions SET matched_expense_id = ? WHERE id = 1').run(existing);
  const result = repo.confirm(item.id, 1, item.revision, 900, 7, candidate, writeExpense);
  expect(result.status).toBe('stale');
  expect(db.query('SELECT COUNT(*) AS n FROM expenses').get()).toEqual({ n: 1 });
});

test('new refund or matching evidence invalidates a displayed amount', () => {
  const repo = seed();
  const item = prepare(repo);
  const result = repo.confirm(
    item.id,
    1,
    item.revision,
    900,
    7,
    () => ({ ...candidate(), amount: 20, usdAmount: 20, eurAmount: 18 }),
    writeExpense,
  );
  expect(result.status).toBe('stale');
  expect(db.query('SELECT COUNT(*) AS n FROM expenses').get()).toEqual({ n: 0 });
  expect(repo.find(item.id, 1)?.payload.amount).toBe(20);
});

test('forged message or topic and missing historical EUR cannot record', () => {
  const repo = seed();
  const item = prepare(repo);
  expect(repo.confirm(item.id, 1, item.revision, 901, 7, candidate, writeExpense).status).toBe(
    'unavailable',
  );
  expect(repo.confirm(item.id, 1, item.revision, 900, 8, candidate, writeExpense).status).toBe(
    'unavailable',
  );
  const withoutRate = repo.upsert(1, item.batch_id, { ...candidate(), eurAmount: null });
  assert(withoutRate);
  expect(
    repo.confirm(
      item.id,
      1,
      withoutRate.revision,
      900,
      7,
      () => ({ ...candidate(), eurAmount: null }),
      writeExpense,
    ).status,
  ).toBe('rate_required');
});

test('a failed local writer rolls back the entire financial claim', () => {
  const repo = seed();
  const item = prepare(repo);
  expect(() =>
    repo.confirm(item.id, 1, item.revision, 900, 7, candidate, () => {
      writeExpense();
      throw new Error('Synthetic local write failure');
    }),
  ).toThrow('Synthetic local write failure');
  expect(db.query('SELECT COUNT(*) AS n FROM expenses').get()).toEqual({ n: 0 });
  expect(repo.find(item.id, 1)?.status).toBe('pending');
});

test('merchant suppression persists, while a skip affects only this proposal', () => {
  const repo = seed();
  const item = prepare(repo);
  expect(repo.dismiss(item.id, 1, item.revision, 'skipped')).toBe(true);
  expect(repo.isSuppressed(1, 'example')).toBe(false);
  const other = repo.upsert(1, item.batch_id, { ...candidate(), key: 'other' });
  assert(other);
  expect(repo.dismiss(other.id, 1, other.revision, 'suppressed')).toBe(true);
  expect(new BankProposalsRepository(db).isSuppressed(1, 'example')).toBe(true);
  expect(repo.isSuppressed(2, 'example')).toBe(false);
});

test('recording a changed amount does not rewrite its series before an explicit relation choice', () => {
  const repo = seed();
  const batch = repo.ensureBatch(1, 'live:2026-12', 7);
  repo.bindMessage(batch.id, 1, 900);
  const payload = {
    ...candidate(),
    kind: 'amount_change' as const,
    seriesKey: 'existing-series',
    connectionId: 1,
    accountId: 'card',
    anchorDay: 3,
    amount: 35,
    intervalMonths: 1 as const,
  };
  const created = repo.upsert(1, batch.id, payload);
  assert(created);
  repo.setCategories(created.id, 1, [1]);
  const item = repo.find(created.id, 1);
  assert(item);
  repo.confirm(item.id, 1, item.revision, 900, 7, () => payload, writeExpense);
  expect(repo.confirmedSeries(1)).toHaveLength(0);
  const recorded = repo.find(item.id, 1);
  assert(recorded);
  expect(recorded.relation_state).toBe('pending');
  expect(repo.resolveRelation(item.id, 1, recorded.revision, 'same')).toBe(true);
  expect(repo.confirmedSeries(1)).toMatchObject([
    { key: 'existing-series', anchorDay: 3, expectedAmount: 35 },
  ]);
  expect(repo.resolveRelation(item.id, 1, recorded.revision, 'new')).toBe(false);
});

test('the new-subscription choice creates an independent calendar anchor', () => {
  const repo = seed();
  const batch = repo.ensureBatch(1, 'live:2026-12', 7);
  repo.bindMessage(batch.id, 1, 900);
  const payload = {
    ...candidate(),
    kind: 'off_cycle' as const,
    date: '2026-11-17',
    seriesKey: 'old-series',
    connectionId: 1,
    accountId: 'card',
    anchorDay: 3,
  };
  const created = repo.upsert(1, batch.id, payload);
  assert(created);
  repo.setCategories(created.id, 1, [1]);
  const item = repo.find(created.id, 1);
  assert(item);
  repo.confirm(item.id, 1, item.revision, 900, 7, () => payload, writeExpense);
  const recorded = repo.find(item.id, 1);
  assert(recorded);
  expect(repo.resolveRelation(item.id, 1, recorded.revision, 'new')).toBe(true);
  const stored = db
    .query<{ payload_json: string }, []>('SELECT payload_json FROM bank_subscription_series')
    .get();
  expect(stored).not.toBeNull();
  const series = JSON.parse(stored?.payload_json ?? '{}');
  expect(series.key).not.toBe('old-series');
  expect(series.anchorDay).toBe(17);
  expect(series.intervalMonths).toBeNull();
  expect(repo.confirmedSeries(1)).toHaveLength(0);
});

test('irrelevant message, category-prefill and timestamp updates do not invalidate Record', () => {
  const repo = seed();
  const item = prepare(repo);
  db.query(
    "UPDATE bank_transactions SET telegram_message_id = 999, prefill_category = 'Other', created_at = '2026-12-05' WHERE id = 1",
  ).run();
  expect(repo.confirm(item.id, 1, item.revision, 900, 7, candidate, writeExpense).status).toBe(
    'recorded',
  );
});

test('possible matches block recording until explicitly reviewed', () => {
  const repo = seed();
  const item = prepare(repo);
  const review = {
    ...candidate(),
    reviewRequired: true,
    possibleExpenseIds: [],
    possibleMatches: [{ transactionId: 1, expenseIds: [] }],
  };
  const updated = repo.upsert(1, item.batch_id, review);
  assert(updated);
  expect(
    repo.confirm(updated.id, 1, updated.revision, 900, 7, () => review, writeExpense).status,
  ).toBe('review_required');
  expect(db.query('SELECT COUNT(*) AS n FROM expenses').get()).toEqual({ n: 0 });
  expect(repo.reviewSource(updated.id, 1, updated.revision, 1, null)).toBe(true);
  expect(repo.reconciliationHints(1)[0]).toMatchObject({
    externalId: 'booked-1',
    resolution: 'new',
  });
});

test('manual reconciliation links only the selected source to an allowed same-group expense', () => {
  const repo = seed();
  const item = prepare(repo);
  const expenseId = writeExpense();
  const review = {
    ...candidate(),
    reviewRequired: true,
    possibleExpenseIds: [expenseId],
    possibleMatches: [{ transactionId: 1, expenseIds: [expenseId] }],
  };
  const updated = repo.upsert(1, item.batch_id, review);
  assert(updated);
  expect(repo.reviewSource(updated.id, 2, updated.revision, 1, expenseId)).toBe(false);
  expect(repo.reviewSource(updated.id, 1, updated.revision, 2, expenseId)).toBe(false);
  expect(repo.reviewSource(updated.id, 1, updated.revision, 1, expenseId)).toBe(true);
  expect(repo.sources(1, [1, 2]).map((tx) => tx.matched_expense_id)).toEqual([expenseId, null]);
  expect(repo.find(item.id, 1)?.status).toBe('pending');
});

test('a partially refunded subscription stores its gross price without changing the net expense', () => {
  const repo = seed();
  db.query("UPDATE bank_transactions SET amount = 100, account_id = 'card' WHERE id = 1").run();
  const batch = repo.ensureBatch(1, 'live:2026-11', 7);
  repo.bindMessage(batch.id, 1, 900);
  const payload = {
    ...candidate(),
    key: 'subscription:refunded',
    kind: 'subscription' as const,
    transactionIds: [1],
    connectionId: 1,
    accountId: 'card',
    seriesKey: 'regular-100',
    amount: 70,
    grossAmount: 100,
    usdAmount: 70,
    eurAmount: 63,
    anchorDay: 3,
    intervalMonths: 1 as const,
  };
  const initial = repo.upsert(1, batch.id, payload);
  if (!initial) throw new Error('Expected candidate');
  repo.setCategories(initial.id, 1, [1]);
  const ready = repo.find(initial.id, 1);
  if (!ready) throw new Error('Expected categorized candidate');
  const result = repo.confirm(
    ready.id,
    1,
    ready.revision,
    900,
    7,
    () => payload,
    () =>
      Number(
        db
          .query(`INSERT INTO expenses(group_id,user_id,date,category,comment,amount,currency,eur_amount)
      VALUES(1,1,'2026-11-03','Tools','Refunded',70,'USD',63)`)
          .run().lastInsertRowid,
      ),
  );
  expect(result.status).toBe('recorded');
  expect(repo.confirmedSeries(1)[0]?.expectedAmount).toBe(100);
  expect(db.query('SELECT amount FROM expenses').get()).toEqual({ amount: 70 });
});
