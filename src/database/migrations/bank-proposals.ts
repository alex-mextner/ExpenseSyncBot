// Durable bank review settings, cards and decisions; all notifications start disabled.
import type { Migration } from './types';

export const bankProposalMigration: Migration = {
  name: '060_bank_spending_proposals',
  up(db) {
    db.exec(`
      ALTER TABLE bank_transactions ADD COLUMN booked_at TEXT;
      ALTER TABLE bank_transactions ADD COLUMN evidence_revision INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE bank_transactions ADD COLUMN booking_origin TEXT NOT NULL DEFAULT 'historical'
        CHECK(booking_origin IN ('live', 'historical'));
      UPDATE bank_transactions SET booked_at = created_at
      WHERE CASE WHEN json_valid(raw_data) THEN json_type(raw_data, '$.hold') = 'false' ELSE 0 END;
      CREATE TABLE bank_proposal_settings (
        group_id INTEGER PRIMARY KEY REFERENCES groups(id) ON DELETE CASCADE,
        enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0, 1)),
        timezone TEXT NOT NULL DEFAULT 'Europe/Belgrade',
        enabled_at TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE bank_proposal_batches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        period_key TEXT NOT NULL,
        message_thread_id INTEGER,
        telegram_message_id INTEGER,
        current_item_id INTEGER,
        render_hash TEXT,
        delivery_state TEXT NOT NULL DEFAULT 'pending'
          CHECK(delivery_state IN ('pending', 'sending', 'sent', 'unknown')),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(group_id, period_key)
      );
      CREATE TABLE bank_proposal_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        batch_id INTEGER NOT NULL REFERENCES bank_proposal_batches(id) ON DELETE CASCADE,
        candidate_key TEXT NOT NULL,
        merchant_key TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK(status IN ('pending', 'recorded', 'matched', 'skipped', 'suppressed', 'stale')),
        category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
        category_candidates_json TEXT NOT NULL DEFAULT '[]',
        expense_id INTEGER REFERENCES expenses(id) ON DELETE SET NULL,
        sheet_spreadsheet_id TEXT,
        relation_state TEXT NOT NULL DEFAULT 'none'
          CHECK(relation_state IN ('none', 'pending', 'same', 'new', 'unknown')),
        sheet_state TEXT NOT NULL DEFAULT 'pending'
          CHECK(sheet_state IN ('pending', 'sending', 'synced', 'unknown', 'delete_unknown')),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(group_id, candidate_key)
      );
      CREATE INDEX bank_proposal_items_batch ON bank_proposal_items(group_id, batch_id, status);
      CREATE TABLE bank_proposal_sheet_deletions (
        proposal_id INTEGER NOT NULL REFERENCES bank_proposal_items(id) ON DELETE CASCADE,
        group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        expense_id INTEGER NOT NULL,
        transaction_ids_json TEXT NOT NULL,
        deleted_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (proposal_id, expense_id)
      );
      CREATE TABLE bank_proposal_suppressions (
        group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        merchant_key TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY(group_id, merchant_key)
      );
      CREATE TABLE bank_reconciliation_hints (
        connection_id INTEGER NOT NULL REFERENCES bank_connections(id) ON DELETE CASCADE,
        external_id TEXT NOT NULL,
        possible_expense_ids_json TEXT NOT NULL DEFAULT '[]',
        evidence_at TEXT NOT NULL,
        source TEXT NOT NULL,
        resolution TEXT CHECK(resolution IS NULL OR resolution = 'new'),
        PRIMARY KEY(connection_id, external_id)
      );
      CREATE TABLE bank_subscription_series (
        group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        series_key TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        PRIMARY KEY(group_id, series_key)
      );
      CREATE TABLE bank_payment_feedback (
        group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        connection_id INTEGER NOT NULL REFERENCES bank_connections(id) ON DELETE CASCADE,
        external_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        PRIMARY KEY(group_id, connection_id, external_id)
      );
      CREATE TABLE bank_fx_rates (
        rate_date TEXT NOT NULL,
        currency TEXT NOT NULL,
        usd_per_unit REAL NOT NULL CHECK(usd_per_unit > 0),
        source TEXT NOT NULL,
        PRIMARY KEY(rate_date, currency)
      );
      CREATE TABLE merchant_lookup_cache (
        merchant_key TEXT PRIMARY KEY,
        evidence_json TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
  },
};
