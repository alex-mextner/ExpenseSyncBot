// CRUD for bank_connections table — wizard lifecycle and sync service queries.

import type { Database } from 'bun:sqlite';
import type { BankConnection, CreateBankConnectionData, UpdateBankConnectionData } from '../types';

const BANK_SYNC_LEASE_MS = 5 * 60 * 1000;

export class BankConnectionsRepository {
  constructor(private db: Database) {}

  create(data: CreateBankConnectionData): BankConnection {
    const result = this.db
      .query<{ id: number }, [number, string, string, string]>(`
      INSERT INTO bank_connections (group_id, bank_name, display_name, status)
      VALUES (?, ?, ?, ?)
      RETURNING id
    `)
      .get(data.group_id, data.bank_name, data.display_name, data.status ?? 'setup');

    if (!result) throw new Error('Failed to create bank connection');
    const conn = this.findById(result.id);
    if (!conn) throw new Error('Failed to retrieve created bank connection');
    return conn;
  }

  findById(id: number): BankConnection | null {
    return (
      this.db
        .query<BankConnection, [number]>('SELECT * FROM bank_connections WHERE id = ?')
        .get(id) ?? null
    );
  }

  findByGroupAndBank(groupId: number, bankName: string): BankConnection | null {
    return (
      this.db
        .query<BankConnection, [number, string]>(
          'SELECT * FROM bank_connections WHERE group_id = ? AND bank_name = ?',
        )
        .get(groupId, bankName) ?? null
    );
  }

  findActiveByGroupId(groupId: number): BankConnection[] {
    return this.db
      .query<BankConnection, [number]>(
        "SELECT * FROM bank_connections WHERE group_id = ? AND status = 'active' ORDER BY created_at",
      )
      .all(groupId);
  }

  findAllByGroupId(groupId: number): BankConnection[] {
    return this.db
      .query<BankConnection, [number]>(
        "SELECT * FROM bank_connections WHERE group_id = ? AND status != 'setup' ORDER BY created_at",
      )
      .all(groupId);
  }

  findAllActive(): BankConnection[] {
    return this.db
      .query<BankConnection, []>("SELECT * FROM bank_connections WHERE status = 'active'")
      .all();
  }

  update(id: number, data: UpdateBankConnectionData): void {
    const fields: string[] = [];
    const values: (string | number | null)[] = [];

    if (data.status !== undefined) {
      fields.push('status = ?');
      values.push(data.status);
    }
    if (data.consecutive_failures !== undefined) {
      fields.push('consecutive_failures = ?');
      values.push(data.consecutive_failures);
    }
    if (data.last_sync_at !== undefined) {
      fields.push('last_sync_at = ?');
      values.push(data.last_sync_at);
    }
    if (data.last_error !== undefined) {
      fields.push('last_error = ?');
      values.push(data.last_error);
    }
    if (data.panel_message_id !== undefined) {
      fields.push('panel_message_id = ?');
      values.push(data.panel_message_id);
    }
    if (data.panel_message_thread_id !== undefined) {
      fields.push('panel_message_thread_id = ?');
      values.push(data.panel_message_thread_id);
    }

    if (fields.length === 0) return;
    values.push(id);
    const update = this.db.prepare(`UPDATE bank_connections SET ${fields.join(', ')} WHERE id = ?`);
    if (data.status === 'setup' || data.status === 'disconnected') {
      // Going back to active must never revive a worker using the previous credentials.
      this.db.transaction(() => {
        update.run(...values);
        this.db.query('DELETE FROM bank_sync_leases WHERE connection_id = ?').run(id);
        this.db.query('DELETE FROM bank_otp_requests WHERE connection_id = ?').run(id);
      })();
    } else {
      update.run(...values);
    }
  }

  /** Acquire an active connection's lease, replacing only an expired owner. */
  acquireSyncLease(connectionId: number, owner: string, now: number): boolean {
    const acquired = this.db
      .query<{ connection_id: number }, [string, number, number, number]>(`
        INSERT INTO bank_sync_leases (connection_id, owner, expires_at)
        SELECT id, ?, ? FROM bank_connections WHERE id = ? AND status = 'active'
        ON CONFLICT(connection_id) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
        WHERE bank_sync_leases.expires_at <= ?
        RETURNING connection_id
      `)
      .get(owner, now + BANK_SYNC_LEASE_MS, connectionId, now);
    return acquired !== null;
  }

  renewSyncLease(connectionId: number, owner: string, now: number, deadline = Infinity): boolean {
    if (now >= deadline) return false;
    return (
      this.db
        .query<void, [number, number, string, number]>(`
          UPDATE bank_sync_leases SET expires_at = ?
          WHERE connection_id = ? AND owner = ? AND expires_at > ?
            AND EXISTS (
              SELECT 1 FROM bank_connections
              WHERE id = bank_sync_leases.connection_id AND status = 'active'
            )
        `)
        .run(Math.min(now + BANK_SYNC_LEASE_MS, deadline), connectionId, owner, now).changes === 1
    );
  }

  releaseSyncLease(connectionId: number, owner: string): void {
    this.db
      .query<void, [number, string]>(
        'DELETE FROM bank_sync_leases WHERE connection_id = ? AND owner = ?',
      )
      .run(connectionId, owner);
  }

  deleteById(id: number): void {
    this.db.query<void, [number]>('DELETE FROM bank_connections WHERE id = ?').run(id);
  }

  findSetupByGroupId(groupId: number): BankConnection | null {
    return (
      this.db
        .query<BankConnection, [number]>(
          "SELECT * FROM bank_connections WHERE group_id = ? AND status = 'setup' ORDER BY created_at DESC LIMIT 1",
        )
        .get(groupId) ?? null
    );
  }

  /** Delete setup-status rows older than 10 minutes for a group (stale wizard sessions). */
  deleteStaleSetup(groupId: number): number[] {
    return this.db.transaction(() => {
      const stale = this.db
        .query<{ id: number }, [number]>(`
          SELECT id FROM bank_connections
          WHERE group_id = ? AND status = 'setup'
            AND created_at < datetime('now', '-10 minutes')
        `)
        .all(groupId);
      if (stale.length > 0) {
        this.db
          .query<void, [number]>(`
            DELETE FROM bank_connections
            WHERE group_id = ? AND status = 'setup'
              AND created_at < datetime('now', '-10 minutes')
          `)
          .run(groupId);
      }
      return stale.map((r) => r.id);
    })();
  }
}
