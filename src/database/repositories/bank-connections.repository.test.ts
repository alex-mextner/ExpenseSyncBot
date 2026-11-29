// Tests for BankConnectionsRepository — CRUD, wizard lifecycle, sync queries

import { constants, Database } from 'bun:sqlite';
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { clearTestDb, createTestDb } from '../../test-utils/db';
import { runMigrations } from '../schema';
import { BankConnectionsRepository } from './bank-connections.repository';
import { GroupRepository } from './group.repository';

let db: Database;
let repo: BankConnectionsRepository;
let groupRepo: GroupRepository;
let groupId: number;

db = createTestDb();
repo = new BankConnectionsRepository(db);
groupRepo = new GroupRepository(db);

afterAll(() => db.close());

beforeEach(() => {
  clearTestDb(db);
  groupId = groupRepo.create({ telegram_group_id: Date.now() }).id;
});

describe('BankConnectionsRepository', () => {
  test('create and findById', () => {
    const conn = repo.create({ group_id: groupId, bank_name: 'tbc', display_name: 'TBC Bank' });
    expect(conn.id).toBeGreaterThan(0);
    expect(conn.status).toBe('setup');
    expect(conn.consecutive_failures).toBe(0);
    expect(repo.findById(conn.id)).toEqual(conn);
  });

  test('findByGroupAndBank returns null when not found', () => {
    expect(repo.findByGroupAndBank(groupId, 'tbc')).toBeNull();
  });

  test('findByGroupAndBank returns connection after create', () => {
    repo.create({ group_id: groupId, bank_name: 'tbc', display_name: 'TBC Bank' });
    const found = repo.findByGroupAndBank(groupId, 'tbc');
    expect(found?.bank_name).toBe('tbc');
  });

  test('findActiveByGroupId returns only active', () => {
    repo.create({
      group_id: groupId,
      bank_name: 'tbc',
      display_name: 'TBC Bank',
      status: 'active',
    });
    repo.create({ group_id: groupId, bank_name: 'kaspi', display_name: 'Kaspi', status: 'setup' });
    const active = repo.findActiveByGroupId(groupId);
    expect(active).toHaveLength(1);
    expect(active[0]?.bank_name).toBe('tbc');
  });

  test('findAllActive returns connections from all groups', () => {
    const g2 = groupRepo.create({ telegram_group_id: Date.now() + 1 }).id;
    repo.create({
      group_id: groupId,
      bank_name: 'tbc',
      display_name: 'TBC Bank',
      status: 'active',
    });
    repo.create({ group_id: g2, bank_name: 'kaspi', display_name: 'Kaspi', status: 'active' });
    expect(repo.findAllActive()).toHaveLength(2);
  });

  test('update changes fields', () => {
    const conn = repo.create({ group_id: groupId, bank_name: 'tbc', display_name: 'TBC Bank' });
    repo.update(conn.id, { status: 'active', consecutive_failures: 2 });
    const updated = repo.findById(conn.id);
    expect(updated?.status).toBe('active');
    expect(updated?.consecutive_failures).toBe(2);
  });

  test('deleteById removes the row', () => {
    const conn = repo.create({ group_id: groupId, bank_name: 'tbc', display_name: 'TBC Bank' });
    repo.deleteById(conn.id);
    expect(repo.findById(conn.id)).toBeNull();
  });

  test('deleteStaleSetup removes setup rows older than 10 min and returns their IDs', () => {
    // Insert a stale setup row by manipulating created_at
    const result = db
      .query<{ id: number }, []>(`
        INSERT INTO bank_connections (group_id, bank_name, display_name, status, created_at)
        VALUES (${groupId}, 'stale', 'Stale Bank', 'setup', datetime('now', '-11 minutes'))
        RETURNING id
      `)
      .get();
    const deletedIds = repo.deleteStaleSetup(groupId);
    expect(repo.findByGroupAndBank(groupId, 'stale')).toBeNull();
    expect(deletedIds).toHaveLength(1);
    expect(deletedIds[0]).toBe(result?.id);
  });

  test('deleteStaleSetup does not remove active connections', () => {
    const conn = repo.create({
      group_id: groupId,
      bank_name: 'tbc',
      display_name: 'TBC Bank',
      status: 'active',
    });
    repo.deleteStaleSetup(groupId);
    expect(repo.findById(conn.id)).not.toBeNull();
  });

  test('consecutive_failures resets to 0 after disconnect and reconnect', () => {
    const conn = repo.create({
      group_id: groupId,
      bank_name: 'tbc',
      display_name: 'TBC Bank',
      status: 'active',
    });
    repo.update(conn.id, { consecutive_failures: 3 });
    expect(repo.findById(conn.id)?.consecutive_failures).toBe(3);

    // Disconnect: row is deleted.
    repo.deleteById(conn.id);

    // Reconnect: brand new row — counter starts at 0.
    const newConn = repo.create({
      group_id: groupId,
      bank_name: 'tbc',
      display_name: 'TBC Bank',
      status: 'active',
    });
    expect(newConn.consecutive_failures).toBe(0);
  });
});

test('two SQLite connections respect the active lease and fence expired owners', () => {
  const uri = `file:bank-sync-${crypto.randomUUID()}?mode=memory&cache=shared`;
  const flags =
    constants.SQLITE_OPEN_URI | constants.SQLITE_OPEN_READWRITE | constants.SQLITE_OPEN_CREATE;
  const firstDb = new Database(uri, flags);
  const secondDb = new Database(uri, flags);

  try {
    firstDb.exec('PRAGMA foreign_keys = ON');
    runMigrations(firstDb);
    const first = new BankConnectionsRepository(firstDb);
    const second = new BankConnectionsRepository(secondDb);
    const group = new GroupRepository(firstDb).create({ telegram_group_id: 123 });
    const conn = first.create({
      group_id: group.id,
      bank_name: 'test-bank',
      display_name: 'Test Bank',
      status: 'active',
    });
    const minute = 60_000;
    const now = Date.now();

    expect(first.acquireSyncLease(conn.id, 'first', now)).toBe(true);
    expect(second.acquireSyncLease(conn.id, 'second', now + minute)).toBe(false);
    expect(first.renewSyncLease(conn.id, 'first', now + 4 * minute)).toBe(true);
    expect(second.acquireSyncLease(conn.id, 'second', now + 6 * minute)).toBe(false);
    expect(second.acquireSyncLease(conn.id, 'second', now + 10 * minute)).toBe(true);
    expect(first.renewSyncLease(conn.id, 'first', now + 11 * minute)).toBe(false);
    first.releaseSyncLease(conn.id, 'first');
    expect(first.acquireSyncLease(conn.id, 'first', now + 11 * minute)).toBe(false);

    // A worker that missed its heartbeat cannot revive an expired lease, even when no
    // other worker has claimed it yet.
    expect(second.renewSyncLease(conn.id, 'second', now + 15 * minute)).toBe(false);
    expect(first.acquireSyncLease(conn.id, 'first', now + 15 * minute)).toBe(true);

    // Reconnecting clears the old owner even if setup finishes before its next heartbeat.
    second.update(conn.id, { status: 'setup' });
    second.update(conn.id, { status: 'active' });
    expect(first.renewSyncLease(conn.id, 'first', now + 16 * minute)).toBe(false);
    expect(second.acquireSyncLease(conn.id, 'second', now + 16 * minute)).toBe(true);
    first.releaseSyncLease(conn.id, 'first');
    expect(first.acquireSyncLease(conn.id, 'first', now + 17 * minute)).toBe(false);
  } finally {
    secondDb.close();
    firstDb.close();
  }
});
