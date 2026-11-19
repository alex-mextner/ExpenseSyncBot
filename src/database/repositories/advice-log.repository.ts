/** Advice log repository — tracks when AI advice was last sent per group to enforce cooldowns */
import type { Database } from 'bun:sqlite';
import type { AdviceLog, CreateAdviceLogData } from '../../services/analytics/types';

export class AdviceLogRepository {
  constructor(private db: Database) {}

  /**
   * Record a generated advice entry
   */
  create(data: CreateAdviceLogData): AdviceLog {
    const query = this.db.query<
      { id: number },
      [number, string, string, string | null, string | null, string]
    >(`
      INSERT INTO advice_log (group_id, tier, trigger_type, trigger_data, topic, advice_text)
      VALUES (?, ?, ?, ?, ?, ?)
      RETURNING id
    `);

    const result = query.get(
      data.group_id,
      data.tier,
      data.trigger_type,
      data.trigger_data || null,
      data.topic || null,
      data.advice_text,
    );

    if (!result) {
      throw new Error('Failed to create advice log entry');
    }

    const entry = this.findById(result.id);
    if (!entry) throw new Error('Failed to retrieve created advice log entry');
    return entry;
  }

  /**
   * Find advice log by ID
   */
  findById(id: number): AdviceLog | null {
    const query = this.db.query<AdviceLog, [number]>(`
      SELECT * FROM advice_log WHERE id = ?
    `);

    return query.get(id) || null;
  }

  /**
   * Get recent advice for a group (for anti-repetition)
   */
  getRecentTopics(groupId: number, limit: number = 5): string[] {
    const query = this.db.query<{ topic: string }, [number, number]>(`
      SELECT topic FROM advice_log
      WHERE group_id = ? AND topic IS NOT NULL
        AND topic NOT LIKE 'suppressed:%' AND topic NOT LIKE 'deferred:%'
        AND topic NOT LIKE 'attempted:%'
      ORDER BY created_at DESC
      LIMIT ?
    `);

    return query.all(groupId, limit).map((r) => r.topic);
  }

  /**
   * Get recent advice entries for a group
   */
  getRecent(groupId: number, limit: number = 10): AdviceLog[] {
    const query = this.db.query<AdviceLog, [number, number]>(`
      SELECT * FROM advice_log
      WHERE group_id = ?
      ORDER BY created_at DESC
      LIMIT ?
    `);

    return query.all(groupId, limit);
  }

  /**
   * Get last advice of a specific tier for a group
   */
  getLastByTier(groupId: number, tier: string): AdviceLog | null {
    const query = this.db.query<AdviceLog, [number, string]>(`
      SELECT * FROM advice_log
      WHERE group_id = ? AND tier = ?
      ORDER BY created_at DESC
      LIMIT 1
    `);

    return query.get(groupId, tier) || null;
  }

  /**
   * Count delivered advice entries; attempts and non-delivery outcomes do not use the allowance
   */
  countToday(groupId: number, today: string): number {
    const query = this.db.query<{ count: number }, [number, string]>(`
      SELECT COUNT(*) as count FROM advice_log
      WHERE group_id = ? AND date(created_at) = ?
        AND (topic IS NULL OR (
          topic NOT LIKE 'suppressed:%' AND topic NOT LIKE 'deferred:%'
          AND topic NOT LIKE 'attempted:%'
        ))
    `);

    const result = query.get(groupId, today);
    return result?.count || 0;
  }

  /**
   * Check if a specific trigger topic was already fired this month
   */
  hasTopicThisMonth(groupId: number, topic: string, monthStart: string): boolean {
    const query = this.db.query<{ count: number }, [number, string, string]>(`
      SELECT COUNT(*) as count FROM advice_log
      WHERE group_id = ? AND topic = ? AND datetime(created_at) >= datetime(?)
    `);

    const result = query.get(groupId, topic, monthStart);
    return (result?.count || 0) > 0;
  }

  /** Exact topic lookup keeps delivered cooldowns independent of unrelated attempt history. */
  getLastByTopic(groupId: number, topic: string): AdviceLog | null {
    const query = this.db.query<AdviceLog, [number, string]>(`
      SELECT * FROM advice_log
      WHERE group_id = ? AND topic = ?
      ORDER BY created_at DESC, id DESC
      LIMIT 1
    `);
    return query.get(groupId, topic) || null;
  }

  /** Provider failures defer every automatic candidate in the same group and tier. */
  hasProviderFailureSince(groupId: number, tier: string, since: string): boolean {
    const query = this.db.query<{ found: number }, [number, string, string]>(`
      SELECT 1 AS found FROM advice_log
      WHERE group_id = ? AND tier = ? AND topic LIKE 'deferred:%'
        AND json_extract(
          CASE WHEN json_valid(trigger_data) THEN trigger_data ELSE '{}' END,
          '$.reason'
        ) = 'provider_unavailable'
        AND datetime(created_at) >= datetime(?)
      LIMIT 1
    `);
    return query.get(groupId, tier, since) !== null;
  }

  /** Time-bounded lookup for transient failures, separate from monthly context suppression. */
  hasTopicSince(groupId: number, topic: string, since: string): boolean {
    const query = this.db.query<{ found: number }, [number, string, string]>(`
      SELECT 1 AS found FROM advice_log
      WHERE group_id = ? AND topic = ? AND datetime(created_at) >= datetime(?)
      LIMIT 1
    `);
    return query.get(groupId, topic, since) !== null;
  }
}
