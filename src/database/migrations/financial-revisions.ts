/** Migration 059: group-scoped financial revisions shared by every SQLite connection. */
import type { Migration } from './types';

const FINANCIAL_TABLES = [
  'expenses',
  'budgets',
  'categories',
  'groups',
  'group_spreadsheets',
  'recurring_patterns',
  'bank_accounts',
  'bank_transactions',
  'bank_connections',
  'merchant_rules',
] as const;

// Keep fields used by bank tool output, filtering, ownership and ordering. Sync timestamps,
// failure counters and panel bookkeeping do not change those financial sources.
const BANK_UPDATE_COLUMNS = {
  bank_accounts: ['connection_id', 'title', 'balance', 'currency', 'type', 'is_excluded'],
  bank_connections: ['id', 'group_id', 'bank_name', 'display_name', 'status', 'created_at'],
} as const;

function groupSelection(table: (typeof FINANCIAL_TABLES)[number], row: 'OLD' | 'NEW'): string {
  if (table === 'groups') return `SELECT ${row}.id AS group_id`;
  if (table === 'bank_accounts' || table === 'bank_transactions')
    return `SELECT group_id FROM bank_connections WHERE id = ${row}.connection_id`;
  return `SELECT ${row}.group_id AS group_id`;
}

type FinancialTable = (typeof FINANCIAL_TABLES)[number];
type RevisionOperation = 'INSERT' | 'UPDATE' | 'DELETE';

function financialRevisionTrigger(table: FinancialTable, operation: RevisionOperation): string {
  const rows: ('OLD' | 'NEW')[] =
    operation === 'INSERT' ? ['NEW'] : operation === 'DELETE' ? ['OLD'] : ['OLD', 'NEW'];
  const values =
    table === 'merchant_rules'
      ? "VALUES ('global:merchant_rules', 1)"
      : `SELECT 'group:' || group_id, 1
                   FROM (${rows.map((row) => groupSelection(table, row)).join(' UNION ')})
                   WHERE group_id IS NOT NULL`;
  const updateColumns =
    operation === 'UPDATE' && (table === 'bank_accounts' || table === 'bank_connections')
      ? BANK_UPDATE_COLUMNS[table]
      : undefined;
  const updateOf = updateColumns ? ` OF ${updateColumns.join(', ')}` : '';
  const whenChanged = updateColumns
    ? `\n              WHEN ${updateColumns.map((column) => `OLD.${column} IS NOT NEW.${column}`).join(' OR ')}`
    : '';
  // Connection reassignment bumps both groups. During a connection/group cascade,
  // the parent trigger still has OLD.group_id even after the join target is gone.
  return `
              CREATE TRIGGER IF NOT EXISTS ai_financial_revision_${table}_${operation}
              AFTER ${operation}${updateOf} ON main."${table}"${whenChanged}
              BEGIN
                INSERT INTO ai_financial_revisions (scope, version)
                ${values}
                ON CONFLICT(scope) DO UPDATE SET version = version + 1;
              END
            `;
}

export const financialRevisionMigrations: Migration[] = [
  {
    name: '059_create_financial_revisions',
    up: (db) => {
      db.transaction(() => {
        // Retain deleted-group counters so an in-flight reader observes deletion and id reuse.
        // Text scopes keep the shared merchant-rule sentinel distinct from every group id.
        db.exec(`
          CREATE TABLE IF NOT EXISTS ai_financial_revisions (
            scope TEXT PRIMARY KEY NOT NULL,
            version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0)
          )
        `);
        for (const table of FINANCIAL_TABLES) {
          for (const operation of ['INSERT', 'UPDATE', 'DELETE'] as const) {
            db.exec(financialRevisionTrigger(table, operation));
          }
        }
      })();
    },
  },
];
