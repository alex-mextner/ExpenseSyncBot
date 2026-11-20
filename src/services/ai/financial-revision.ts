/** Group-scoped freshness from atomic migration-owned counters visible to every SQLite connection. */
import type { Database } from 'bun:sqlite';

const readers = new WeakMap<Database, Map<number, () => string>>();

/** Normal startup migration installs the shared table/triggers; this reader never mutates schema. */
export function financialRevisionReader(db: Database, groupId: number): () => string {
  let groups = readers.get(db);
  if (!groups) {
    groups = new Map();
    readers.set(db, groups);
  }
  const existing = groups.get(groupId);
  if (existing) return existing;
  const revision = db.query<{ group_version: number; global_version: number }, [string]>(`SELECT
      COALESCE((SELECT version FROM ai_financial_revisions WHERE scope = ?), 0) AS group_version,
      COALESCE((SELECT version FROM ai_financial_revisions WHERE scope = 'global:merchant_rules'), 0) AS global_version`);
  const scope = `group:${groupId}`;
  const read = () => {
    const value = revision.get(scope);
    return `${value?.group_version ?? 0}:${value?.global_version ?? 0}`;
  };
  groups.set(groupId, read);
  return read;
}
