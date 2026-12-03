/** Real SQLite revisions isolate group writes while preserving cross-connection and transaction semantics. */
import { Database } from 'bun:sqlite';
import { afterEach, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createMockLogger } from '../../test-utils/mocks/logger';

const logger = createMockLogger();
mock.module('../../config/env', () => ({
  env: { DATABASE_PATH: ':memory:', ENCRYPTION_KEY: 'ab'.repeat(32) },
}));
mock.module('../../utils/logger.ts', () => ({ createLogger: () => logger, logger }));
const { runMigrations } = await import('../../database/schema');
const { migrations } = await import('../../database/migrations');
const { BankAccountsRepository } = await import(
  '../../database/repositories/bank-accounts.repository'
);
const { BankConnectionsRepository } = await import(
  '../../database/repositories/bank-connections.repository'
);
const { financialRevisionReader } = await import('./financial-revision');

const opened: Database[] = [];
const directories: string[] = [];
afterEach(() => {
  for (const db of opened.splice(0).reverse()) db.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function fixture(file = ':memory:') {
  const db = new Database(file, { create: true });
  opened.push(db);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
  runMigrations(db);
  db.exec(`
    INSERT INTO groups (id, telegram_group_id) VALUES (1, -1001), (2, -1002), (3, -1003);
    INSERT INTO users (id, telegram_id, group_id) VALUES (1, 10001, 1), (2, 10002, 2), (3, 10003, 3);
  `);
  const a = financialRevisionReader(db, 1);
  const b = financialRevisionReader(db, 2);
  const c = financialRevisionReader(db, 3);
  return { db, a, b, c };
}

function expense(db: Database, group: number) {
  return db
    .query(`
    INSERT INTO expenses (group_id, user_id, date, category, comment, amount, currency, eur_amount)
    VALUES (?, ?, '2026-11-01', 'Food', '', 100, 'EUR', 100)
  `)
    .run(group, group).lastInsertRowid;
}

function bank(db: Database, id: number, group: number) {
  db.query(`
    INSERT INTO bank_connections (id, group_id, bank_name, display_name)
    VALUES (?, ?, ?, 'Synthetic bank')
  `).run(id, group, String(id));
}

function bankRows(db: Database, connection: number) {
  db.query(`
    INSERT INTO bank_accounts (connection_id, account_id, title, balance, currency)
    VALUES (?, 'account', 'Synthetic account', 100, 'EUR')
  `).run(connection);
  db.query(`
    INSERT INTO bank_transactions (connection_id, external_id, date, amount, currency, raw_data)
    VALUES (?, 'transaction', '2026-11-01', 10, 'EUR', '{}')
  `).run(connection);
}

test('a different group cannot invalidate same-connection financial reads', () => {
  const { db, a, b } = fixture();
  const beforeA = a();
  const beforeB = b();
  expense(db, 2);
  expect(a()).toBe(beforeA);
  expect(b()).not.toBe(beforeB);
  let previous = a();
  const id = expense(db, 1);
  expect(a()).not.toBe(previous);
  previous = a();
  db.query('UPDATE expenses SET amount = 200 WHERE id = ?').run(id);
  expect(a()).not.toBe(previous);
  previous = a();
  db.query('DELETE FROM expenses WHERE id = ?').run(id);
  expect(a()).not.toBe(previous);
});

test('another SQLite connection changes only its actual group and excludes telemetry', () => {
  const directory = mkdtempSync('/tmp/esb-group-revision-test-');
  directories.push(directory);
  const file = join(directory, 'synthetic.sqlite');
  const { a, b } = fixture(file);
  const writer = new Database(file);
  opened.push(writer);
  writer.exec('PRAGMA foreign_keys = ON;');
  let before = [a(), b()];
  expense(writer, 2);
  const otherGroup = [a() !== before[0], b() !== before[1]];
  before = [a(), b()];
  expense(writer, 1);
  const sameGroup = [a() !== before[0], b() !== before[1]];
  before = [a(), b()];
  writer.exec(`
    INSERT INTO ai_usage_events (at, provider, model, chain, purpose, outcome)
    VALUES (1, 'synthetic', 'synthetic', 'smart', 'agent', 'ok')
  `);
  const telemetry = [a() !== before[0], b() !== before[1]];
  expect({ otherGroup, sameGroup, telemetry }).toEqual({
    otherGroup: [false, true],
    sameGroup: [true, false],
    telemetry: [false, false],
  });
});

test('group settings use the group primary key and moved expenses invalidate both owners', () => {
  const { db, a, b, c } = fixture();
  let before = [a(), b(), c()];
  db.exec("UPDATE groups SET default_currency = 'EUR' WHERE id = 2");
  expect([a() !== before[0], b() !== before[1], c() !== before[2]]).toEqual([false, true, false]);
  const id = expense(db, 1);
  before = [a(), b(), c()];
  db.query('UPDATE expenses SET group_id = 2, user_id = 2 WHERE id = ?').run(id);
  expect([a() !== before[0], b() !== before[1], c() !== before[2]]).toEqual([true, true, false]);
});

test('bank row updates resolve connection ownership and preserve both sides of reassignment', () => {
  const { db, a, b, c } = fixture();
  bank(db, 10, 1);
  bank(db, 20, 2);
  let before = [a(), b(), c()];
  bankRows(db, 20);
  expect([a() !== before[0], b() !== before[1], c() !== before[2]]).toEqual([false, true, false]);
  before = [a(), b(), c()];
  db.exec('UPDATE bank_accounts SET balance = 200 WHERE connection_id = 20');
  expect([a() !== before[0], b() !== before[1], c() !== before[2]]).toEqual([false, true, false]);
  before = [a(), b(), c()];
  db.exec('UPDATE bank_transactions SET connection_id = 10 WHERE connection_id = 20');
  expect([a() !== before[0], b() !== before[1], c() !== before[2]]).toEqual([true, true, false]);
});

test('bank connection reassignment and cascaded deletion preserve the actual group scope', () => {
  const { db, a, b, c } = fixture();
  bank(db, 10, 1);
  bankRows(db, 10);
  let before = [a(), b(), c()];
  db.exec('UPDATE bank_connections SET group_id = 2 WHERE id = 10');
  expect([a() !== before[0], b() !== before[1], c() !== before[2]]).toEqual([true, true, false]);
  before = [a(), b(), c()];
  db.exec('DELETE FROM bank_connections WHERE id = 10');
  expect([a() !== before[0], b() !== before[1], c() !== before[2]]).toEqual([false, true, false]);
  expect(
    db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM bank_accounts').get()?.count,
  ).toBe(0);
  expect(
    db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM bank_transactions').get()?.count,
  ).toBe(0);
});

test('shared merchant rules invalidate all groups while local telemetry invalidates none', () => {
  const { db, a, b, c } = fixture();
  let before = [a(), b(), c()];
  db.exec("INSERT INTO merchant_rules (pattern, replacement) VALUES ('Synthetic', 'Synthetic')");
  expect([a() !== before[0], b() !== before[1], c() !== before[2]]).toEqual([true, true, true]);
  before = [a(), b(), c()];
  db.exec(`
    INSERT INTO ai_usage_events (at, provider, model, chain, purpose, outcome)
    VALUES (1, 'synthetic', 'synthetic', 'smart', 'agent', 'ok')
  `);
  expect([a() !== before[0], b() !== before[1], c() !== before[2]]).toEqual([false, false, false]);
});

test('rollback also rolls back revisions and reapplying the owned migration changes no data', () => {
  const { db, a, b } = fixture();
  const before = [a(), b()];
  expect(
    db.transaction(() => {
      expense(db, 1);
      throw new Error('Synthetic rollback');
    }),
  ).toThrow('Synthetic rollback');
  expect([a(), b()]).toEqual(before);
  expect(
    db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM expenses').get()?.count,
  ).toBe(0);
  const migration = migrations.find(({ name }) => name === '058_create_financial_revisions');
  expect(migration).toBeDefined();
  if (!migration) throw new Error('Missing financial revision migration');
  const schema = () => db.query('SELECT type, name, sql FROM sqlite_master ORDER BY rowid').all();
  const beforeSchema = schema();
  migration.up(db);
  expect(schema()).toEqual(beforeSchema);
  expect([a(), b()]).toEqual(before);
});

test('an unchanged bank account upsert changes bookkeeping without invalidating financial reads', () => {
  const { db, a, b, c } = fixture();
  bank(db, 10, 1);
  const accounts = new BankAccountsRepository(db);
  const input = {
    connection_id: 10,
    account_id: 'synthetic-account',
    title: 'Synthetic account',
    balance: 100,
    currency: 'EUR',
  };
  const initial = accounts.upsert(input);
  db.query('UPDATE bank_accounts SET updated_at = ? WHERE id = ?').run(
    '2000-01-01 00:00:00',
    initial.id,
  );
  const before = [a(), b(), c()];
  const after = accounts.upsert(input);
  expect(after.id).toBe(initial.id);
  expect(after.updated_at).not.toBe('2000-01-01 00:00:00');
  expect(after.balance).toBe(100);
  expect([a(), b(), c()]).toEqual(before);
});

test('metadata-only bank sync updates from another connection leave every financial revision unchanged', () => {
  const directory = mkdtempSync('/tmp/esb-bank-bookkeeping-test-');
  directories.push(directory);
  const file = join(directory, 'synthetic.sqlite');
  const { db, a, b, c } = fixture(file);
  bank(db, 10, 1);
  const writer = new Database(file);
  opened.push(writer);
  writer.exec('PRAGMA foreign_keys = ON;');
  const connections = new BankConnectionsRepository(writer);
  const before = [a(), b(), c()];
  connections.update(10, {
    last_sync_at: '2026-11-16T00:30:00Z',
    consecutive_failures: 1,
    last_error: 'Synthetic sync failure',
    panel_message_id: 500,
    panel_message_thread_id: 50,
  });
  const afterFailure = [a(), b(), c()];
  connections.update(10, {
    last_sync_at: '2026-11-16T01:00:00Z',
    consecutive_failures: 0,
    last_error: null,
  });
  expect(connections.findById(10)).toMatchObject({
    last_sync_at: '2026-11-16T01:00:00Z',
    consecutive_failures: 0,
    last_error: null,
    panel_message_id: 500,
    panel_message_thread_id: 50,
  });
  expect(afterFailure).toEqual(before);
  expect([a(), b(), c()]).toEqual(before);
});

test.each([
  ['balance', 200],
  ['currency', 'USD'],
  ['title', 'Renamed account'],
  ['type', 'checking'],
  ['is_excluded', 1],
] as const)('a changed bank account %s still invalidates its actual group', (column, value) => {
  const { db, a, b, c } = fixture();
  bank(db, 10, 1);
  bankRows(db, 10);
  const before = [a(), b(), c()];
  db.query(`UPDATE bank_accounts SET ${column} = ? WHERE connection_id = 10`).run(value);
  expect([a() !== before[0], b() !== before[1], c() !== before[2]]).toEqual([true, false, false]);
});

test.each([
  ['status', 'active'],
  ['bank_name', 'renamed-bank'],
  ['display_name', 'Renamed bank'],
  ['created_at', '2020-01-01 00:00:00'],
  ['id', 11],
] as const)('a changed bank connection %s still invalidates its actual group', (column, value) => {
  const { db, a, b, c } = fixture();
  bank(db, 10, 1);
  const before = [a(), b(), c()];
  db.query(`UPDATE bank_connections SET ${column} = ? WHERE id = 10`).run(value);
  expect([a() !== before[0], b() !== before[1], c() !== before[2]]).toEqual([true, false, false]);
});

test('moving a bank account invalidates both old and new connection owners', () => {
  const { db, a, b, c } = fixture();
  bank(db, 10, 1);
  bank(db, 20, 2);
  bankRows(db, 10);
  const before = [a(), b(), c()];
  db.exec('UPDATE bank_accounts SET connection_id = 20 WHERE connection_id = 10');
  expect([a() !== before[0], b() !== before[1], c() !== before[2]]).toEqual([true, true, false]);
});
