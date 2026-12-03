/** Connection-local freshness for financial reads; no persistent schema or row is changed. */
import type { Database } from 'bun:sqlite';

const readers = new WeakMap<Database, () => string>();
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

/** TEMP triggers see this connection's financial writes; data_version sees other connections. */
export function financialRevisionReader(db: Database): () => string {
  const existing = readers.get(db);
  if (existing) return existing;
  const tables = new Set(
    db
      .query<{ name: string }, []>("SELECT name FROM main.sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => row.name),
  );
  db.exec('CREATE TEMP TABLE IF NOT EXISTS ai_financial_revision (version INTEGER NOT NULL)');
  db.exec(
    'INSERT INTO ai_financial_revision (version) SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM ai_financial_revision)',
  );
  for (const table of FINANCIAL_TABLES) {
    if (!tables.has(table)) continue;
    for (const operation of ['INSERT', 'UPDATE', 'DELETE'] as const) {
      db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS ai_revision_${table}_${operation}
        AFTER ${operation} ON main."${table}"
        BEGIN UPDATE ai_financial_revision SET version = version + 1; END`);
    }
  }
  const local = db.query<{ version: number }, []>('SELECT version FROM ai_financial_revision');
  const external = db.query<{ data_version: number }, []>('PRAGMA main.data_version');
  // External commits are conservatively invalidated even if their table is unknown here.
  const read = () => `${external.get()?.data_version}:${local.get()?.version}`;
  readers.set(db, read);
  return read;
}
