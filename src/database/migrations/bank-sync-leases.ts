// Coordinates bank sync across the interactive bot and scheduled worker.
import type { Migration } from './types';

export const bankSyncLeaseMigration: Migration = {
  name: '059_bank_sync_leases',
  up(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS bank_sync_leases (
      connection_id INTEGER PRIMARY KEY REFERENCES bank_connections(id) ON DELETE CASCADE,
      owner TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    )`);
  },
};
