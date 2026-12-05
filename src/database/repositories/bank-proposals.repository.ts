// Stores bank proposal cards and commits a confirmation with its source links atomically.
import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import {
  bankMerchantIdentity,
  bankOriginalAmount,
  sameMoney,
} from '../../services/bank/subscription-data';
import type {
  BankPaymentFeedback,
  BankPaymentPurpose,
  BankReconciliationHint,
  ConfirmedSubscriptionSeries,
} from '../../services/bank/subscription-types';
import type {
  BankProposalBatch,
  BankProposalConfirmation,
  BankProposalItem,
  BankProposalPayload,
  BankProposalSettings,
} from '../bank-proposals.types';
import type { BankTransaction } from '../types';

interface ItemRow extends Omit<BankProposalItem, 'payload' | 'category_candidates'> {
  payload_json: string;
  category_candidates_json: string;
}
interface StoredSeries extends Omit<ConfirmedSubscriptionSeries, 'intervalMonths'> {
  intervalMonths: ConfirmedSubscriptionSeries['intervalMonths'] | null;
}
interface SourceRow extends BankTransaction {
  is_excluded: number;
}

function parseItem(row: ItemRow): BankProposalItem {
  return {
    ...row,
    payload: JSON.parse(row.payload_json) as BankProposalPayload,
    category_candidates: JSON.parse(row.category_candidates_json) as number[],
  };
}

export class BankProposalsRepository {
  constructor(private db: Database) {}

  settings(groupId: number): BankProposalSettings | null {
    this.db
      .query(`INSERT OR IGNORE INTO bank_proposal_settings (group_id)
      SELECT id FROM groups WHERE id = ?`)
      .run(groupId);
    return this.db
      .query<BankProposalSettings, [number]>(
        'SELECT * FROM bank_proposal_settings WHERE group_id = ?',
      )
      .get(groupId);
  }

  setEnabled(groupId: number, enabled: boolean, timezone: string): void {
    new Intl.DateTimeFormat('en', { timeZone: timezone }).format();
    this.settings(groupId);
    this.db
      .query(`UPDATE bank_proposal_settings
      SET enabled = ?, timezone = ?, enabled_at = CASE WHEN ? = 1 THEN COALESCE(enabled_at, ?) ELSE NULL END,
      updated_at = datetime('now') WHERE group_id = ?`)
      .run(enabled ? 1 : 0, timezone, enabled ? 1 : 0, new Date().toISOString(), groupId);
  }

  ensureBatch(groupId: number, periodKey: string, threadId: number | null): BankProposalBatch {
    this.db
      .query(`INSERT OR IGNORE INTO bank_proposal_batches
      (group_id, period_key, message_thread_id) VALUES (?, ?, ?)`)
      .run(groupId, periodKey, threadId);
    const batch = this.db
      .query<BankProposalBatch, [number, string]>(
        'SELECT * FROM bank_proposal_batches WHERE group_id = ? AND period_key = ?',
      )
      .get(groupId, periodKey);
    if (!batch) throw new Error('Bank proposal batch could not be persisted');
    return batch;
  }

  batch(id: number, groupId: number): BankProposalBatch | null {
    return this.db
      .query<BankProposalBatch, [number, number]>(
        'SELECT * FROM bank_proposal_batches WHERE id = ? AND group_id = ?',
      )
      .get(id, groupId);
  }

  claimDelivery(id: number, groupId: number): boolean {
    return (
      this.db
        .query(`UPDATE bank_proposal_batches SET delivery_state = 'sending',
      updated_at = datetime('now') WHERE id = ? AND group_id = ? AND delivery_state = 'pending'`)
        .run(id, groupId).changes === 1
    );
  }

  bindMessage(id: number, groupId: number, messageId: number): void {
    this.db
      .query(`UPDATE bank_proposal_batches SET telegram_message_id = ?, delivery_state = 'sent',
      updated_at = datetime('now') WHERE id = ? AND group_id = ?`)
      .run(messageId, id, groupId);
  }

  markDeliveryUnknown(id: number, groupId: number): void {
    this.db
      .query(`UPDATE bank_proposal_batches SET delivery_state = 'unknown',
      updated_at = datetime('now') WHERE id = ? AND group_id = ? AND delivery_state = 'sending'`)
      .run(id, groupId);
  }

  find(id: number, groupId: number): BankProposalItem | null {
    const row = this.db
      .query<ItemRow, [number, number]>(
        'SELECT * FROM bank_proposal_items WHERE id = ? AND group_id = ?',
      )
      .get(id, groupId);
    return row ? parseItem(row) : null;
  }

  list(batchId: number, groupId: number): BankProposalItem[] {
    return this.db
      .query<ItemRow, [number, number]>(
        'SELECT * FROM bank_proposal_items WHERE batch_id = ? AND group_id = ? ORDER BY id',
      )
      .all(batchId, groupId)
      .map(parseItem);
  }

  sources(groupId: number, ids: number[]): SourceRow[] {
    const unique = [...new Set(ids)].sort((a, b) => a - b);
    if (unique.length === 0) return [];
    return this.db
      .query<SourceRow, (number | string)[]>(`
      SELECT bt.*, COALESCE(ba.is_excluded, 0) AS is_excluded
      FROM bank_transactions bt JOIN bank_connections bc ON bc.id = bt.connection_id
      LEFT JOIN bank_accounts ba ON ba.connection_id = bt.connection_id AND ba.account_id = bt.account_id
      WHERE bc.group_id = ? AND bt.id IN (SELECT value FROM json_each(?)) ORDER BY bt.id
    `)
      .all(groupId, JSON.stringify(unique));
  }

  private sourceHash(groupId: number, payload: BankProposalPayload): string | null {
    const ids = [
      ...new Set([
        ...payload.transactionIds,
        ...payload.matchedTransactionIds,
        ...(payload.refundTransactionIds ?? []),
      ]),
    ];
    const rows = this.sources(groupId, ids);
    if (rows.length !== ids.length || payload.transactionIds.length === 0) return null;
    const facts = rows.map((tx) => ({
      id: tx.id,
      connectionId: tx.connection_id,
      accountId: tx.account_id,
      date: tx.date,
      amount: tx.amount,
      currency: tx.currency,
      invoiceAmount: tx.invoice_amount,
      invoiceCurrency: tx.invoice_currency,
      merchant: tx.merchant,
      mcc: tx.mcc,
      sign: tx.sign_type,
      matchedExpense: tx.matched_expense_id,
      matchedReceipt: tx.matched_receipt_id,
      editing: tx.edit_in_progress,
      commentPending: tx.awaiting_comment,
      excluded: tx.is_excluded,
      status: tx.status,
      booked: tx.booked_at !== null && tx.booked_at !== undefined,
    }));
    return createHash('sha256').update(JSON.stringify(facts)).digest('hex');
  }

  upsert(groupId: number, batchId: number, payload: BankProposalPayload): BankProposalItem | null {
    if (!this.batch(batchId, groupId) || this.isSuppressed(groupId, payload.merchantKey))
      return null;
    const sourceHash = this.sourceHash(groupId, payload);
    if (
      !sourceHash ||
      (payload.amount === null
        ? !payload.reviewRequired || !payload.nativeAmounts?.length
        : !Number.isFinite(payload.amount) || payload.amount <= 0)
    )
      return null;
    return this.db.transaction(() => {
      const old = this.db
        .query<ItemRow, [number, string]>(
          'SELECT * FROM bank_proposal_items WHERE group_id = ? AND candidate_key = ?',
        )
        .get(groupId, payload.key);
      if (old && old.status !== 'pending' && old.status !== 'stale') return parseItem(old);
      const payloadJson = JSON.stringify(payload);
      if (old) {
        if (
          old.payload_json !== payloadJson ||
          old.source_hash !== sourceHash ||
          old.status === 'stale'
        ) {
          this.db
            .query(`UPDATE bank_proposal_items SET payload_json = ?, source_hash = ?,
            status = 'pending', revision = revision + 1, updated_at = datetime('now')
            WHERE id = ? AND group_id = ?`)
            .run(payloadJson, sourceHash, old.id, groupId);
        }
        return this.find(old.id, groupId);
      }
      const result = this.db
        .query(`INSERT INTO bank_proposal_items
        (group_id, batch_id, candidate_key, merchant_key, payload_json, source_hash)
        VALUES (?, ?, ?, ?, ?, ?)`)
        .run(groupId, batchId, payload.key, payload.merchantKey, payloadJson, sourceHash);
      return this.find(Number(result.lastInsertRowid), groupId);
    })();
  }

  setCategories(id: number, groupId: number, ids: number[]): void {
    this.db.transaction(() => {
      const item = this.find(id, groupId);
      if (!item || item.status !== 'pending') return;
      const valid = [...new Set(ids)]
        .filter((categoryId) => this.categoryName(categoryId, groupId))
        .slice(0, 3);
      const selected =
        item.category_id && this.categoryName(item.category_id, groupId)
          ? item.category_id
          : (valid[0] ?? null);
      const serialized = JSON.stringify(valid);
      if (serialized === JSON.stringify(item.category_candidates) && selected === item.category_id)
        return;
      this.db
        .query(`UPDATE bank_proposal_items SET category_candidates_json = ?, category_id = ?,
        revision = revision + 1, updated_at = datetime('now') WHERE id = ? AND group_id = ?`)
        .run(serialized, selected, id, groupId);
    })();
  }

  categoryName(id: number, groupId: number): string | null {
    return (
      this.db
        .query<{ name: string }, [number, number]>(
          'SELECT name FROM categories WHERE id = ? AND group_id = ?',
        )
        .get(id, groupId)?.name ?? null
    );
  }

  selectCategory(id: number, groupId: number, revision: number, categoryId: number): boolean {
    if (!this.categoryName(categoryId, groupId)) return false;
    return (
      this.db
        .query(`UPDATE bank_proposal_items SET category_id = ?, revision = revision + 1,
      updated_at = datetime('now') WHERE id = ? AND group_id = ? AND revision = ? AND status = 'pending'`)
        .run(categoryId, id, groupId, revision).changes === 1
    );
  }

  isSuppressed(groupId: number, merchantKey: string): boolean {
    return !!this.db
      .query<{ found: number }, [number, string]>(
        'SELECT 1 AS found FROM bank_proposal_suppressions WHERE group_id = ? AND merchant_key = ?',
      )
      .get(groupId, merchantKey);
  }

  dismiss(
    id: number,
    groupId: number,
    revision: number,
    status: 'skipped' | 'suppressed',
  ): boolean {
    return this.db.transaction(() => {
      const item = this.find(id, groupId);
      if (!item || item.status !== 'pending' || item.revision !== revision) return false;
      this.db
        .query(`UPDATE bank_proposal_items SET status = ?, revision = revision + 1,
        updated_at = datetime('now') WHERE id = ? AND group_id = ?`)
        .run(status, id, groupId);
      if (status === 'suppressed') {
        this.db
          .query(
            'INSERT OR IGNORE INTO bank_proposal_suppressions (group_id, merchant_key) VALUES (?, ?)',
          )
          .run(groupId, item.merchant_key);
        this.db
          .query(`UPDATE bank_proposal_items SET status = 'suppressed', revision = revision + 1
          WHERE group_id = ? AND merchant_key = ? AND status = 'pending'`)
          .run(groupId, item.merchant_key);
      }
      return true;
    })();
  }

  reconciliationHints(groupId: number): BankReconciliationHint[] {
    return this.db
      .query<
        {
          connection_id: number;
          external_id: string;
          possible_expense_ids_json: string;
          evidence_at: string;
          source: string;
          resolution: 'new' | null;
        },
        [number]
      >(`
      SELECT h.* FROM bank_reconciliation_hints h
      JOIN bank_connections bc ON bc.id = h.connection_id WHERE bc.group_id = ?
    `)
      .all(groupId)
      .map((row) => ({
        connectionId: row.connection_id,
        externalId: row.external_id,
        possibleExpenseIds: JSON.parse(row.possible_expense_ids_json) as number[],
        evidenceAt: row.evidence_at,
        source: row.source,
        ...(row.resolution === 'new' ? { resolution: 'new' as const } : {}),
      }));
  }

  /** Resolve one source at a time; a monthly card may contain several different manual matches. */
  reviewSource(
    id: number,
    groupId: number,
    revision: number,
    transactionId: number,
    expenseId: number | null,
  ): boolean {
    return this.db.transaction(() => {
      const item = this.find(id, groupId);
      if (
        !item ||
        item.status !== 'pending' ||
        item.revision !== revision ||
        !item.payload.transactionIds.includes(transactionId) ||
        this.sourceHash(groupId, item.payload) !== item.source_hash
      )
        return false;
      const source = this.sources(groupId, [transactionId])[0];
      if (
        !source ||
        source.matched_expense_id ||
        source.matched_receipt_id ||
        source.edit_in_progress ||
        source.awaiting_comment ||
        source.is_excluded ||
        source.sign_type !== 'debit'
      )
        return false;
      const possible = item.payload.possibleMatches?.find(
        (match) => match.transactionId === transactionId,
      );
      if (expenseId !== null) {
        const expense = this.db
          .query<{ id: number }, [number, number]>(
            'SELECT id FROM expenses WHERE id = ? AND group_id = ?',
          )
          .get(expenseId, groupId);
        if (!expense || !possible?.expenseIds.includes(expenseId)) return false;
        this.db
          .query(`UPDATE bank_transactions SET matched_expense_id = ?, status = 'confirmed'
          WHERE id = ? AND matched_expense_id IS NULL AND matched_receipt_id IS NULL`)
          .run(expenseId, transactionId);
      } else {
        this.db
          .query(`INSERT INTO bank_reconciliation_hints
          (connection_id, external_id, possible_expense_ids_json, evidence_at, source, resolution)
          VALUES (?, ?, '[]', ?, 'user-confirmed-new', 'new')
          ON CONFLICT(connection_id, external_id) DO UPDATE SET
            possible_expense_ids_json = '[]', evidence_at = excluded.evidence_at,
            source = excluded.source, resolution = 'new'`)
          .run(source.connection_id, source.external_id, new Date().toISOString());
      }
      const allMatched = this.sources(groupId, item.payload.transactionIds).every(
        (tx) => tx.matched_expense_id !== null || tx.matched_receipt_id !== null,
      );
      this.db
        .query(`UPDATE bank_proposal_items SET status = ?, revision = revision + 1,
        updated_at = datetime('now') WHERE id = ? AND group_id = ?`)
        .run(allMatched ? 'matched' : 'pending', id, groupId);
      return true;
    })();
  }

  paymentFeedback(groupId: number): BankPaymentFeedback[] {
    return this.db
      .query<{ payload_json: string }, [number]>(
        'SELECT f.payload_json FROM bank_payment_feedback f JOIN bank_connections c ON c.id=f.connection_id WHERE f.group_id=? AND c.group_id=f.group_id',
      )
      .all(groupId)
      .map((row) => JSON.parse(row.payload_json) as BankPaymentFeedback);
  }

  private storePaymentFeedback(item: BankProposalItem, purpose: BankPaymentPurpose): boolean {
    if (item.payload.transactionIds.length !== 1) return false;
    const source = this.sources(item.group_id, item.payload.transactionIds)[0];
    if (
      !source?.account_id ||
      source.connection_id !== item.payload.connectionId ||
      source.account_id !== item.payload.accountId ||
      source.date !== item.payload.date ||
      source.sign_type !== 'debit' ||
      source.is_excluded ||
      (item.status === 'recorded' && source.matched_expense_id !== item.expense_id)
    )
      return false;
    const original = bankOriginalAmount(source);
    if (
      !original ||
      original.currency !== item.payload.currency ||
      bankMerchantIdentity(source.merchant || source.merchant_normalized || '', source.mcc) !==
        item.payload.merchantKey ||
      !sameMoney(
        original.amount,
        item.payload.grossAmount ?? item.payload.amount ?? 0,
        original.currency,
      )
    )
      return false;
    const feedback: BankPaymentFeedback = {
      connectionId: source.connection_id,
      accountId: source.account_id,
      merchantKey: item.payload.merchantKey,
      currency: item.payload.currency,
      externalId: source.external_id,
      sourceDate: source.date,
      observedAt: new Date().toISOString(),
      purpose,
    };
    this.db
      .query(`INSERT INTO bank_payment_feedback(group_id,connection_id,external_id,payload_json) VALUES(?,?,?,?)
      ON CONFLICT(group_id,connection_id,external_id) DO UPDATE SET payload_json=excluded.payload_json`)
      .run(item.group_id, source.connection_id, source.external_id, JSON.stringify(feedback));
    return true;
  }

  /** User answers about a specific source. Manual means future top-ups with the exact same scope, not a provider-wide alias. */
  resolvePurpose(
    id: number,
    groupId: number,
    revision: number,
    purpose: BankPaymentPurpose,
  ): boolean {
    return this.db.transaction(() => {
      const item = this.find(id, groupId);
      if (
        !item ||
        item.revision !== revision ||
        item.payload.kind === 'monthly' ||
        !item.payload.purposeQuestion ||
        (item.status !== 'pending' &&
          !(item.status === 'recorded' && item.relation_state === 'pending')) ||
        item.payload.transactionIds.length !== 1
      )
        return false;
      if (item.status === 'pending' && this.sourceHash(groupId, item.payload) !== item.source_hash)
        return false;
      if (!this.storePaymentFeedback(item, purpose)) return false;
      if (
        purpose === 'subscription' &&
        item.payload.kind === 'subscription' &&
        item.payload.seriesKey &&
        item.payload.intervalMonths
      )
        this.saveSeries(item, false);
      // Recording never implies that the user confirmed a subscription. This answer alone writes no expense.
      if (item.status === 'recorded') {
        this.db
          .query(`UPDATE bank_proposal_items SET relation_state='unknown', revision=revision+1,
          payload_json=?, updated_at=datetime('now') WHERE id=? AND group_id=?`)
          .run(
            JSON.stringify({
              ...item.payload,
              purposeQuestion: false,
              kind:
                purpose === 'manual'
                  ? 'manual_payment'
                  : purpose === 'one_off'
                    ? 'one_off'
                    : purpose === 'subscription'
                      ? 'subscription'
                      : 'possible_subscription',
              reason:
                purpose === 'manual'
                  ? 'Пополнение по необходимости.'
                  : purpose === 'one_off'
                    ? 'Разовая покупка.'
                    : purpose === 'subscription'
                      ? 'Подписка подтверждена.'
                      : 'Назначение пока не установлено.',
            }),
            id,
            groupId,
          );
      } else {
        this.db
          .query('UPDATE bank_proposal_items SET revision=revision+1 WHERE id=? AND group_id=?')
          .run(id, groupId);
      }
      return true;
    })();
  }

  confirmedSeries(groupId: number): ConfirmedSubscriptionSeries[] {
    return this.db
      .query<{ payload_json: string }, [number]>(
        'SELECT payload_json FROM bank_subscription_series WHERE group_id = ?',
      )
      .all(groupId)
      .map((row) => JSON.parse(row.payload_json) as StoredSeries)
      .filter(
        (series): series is ConfirmedSubscriptionSeries =>
          series.intervalMonths !== null && [1, 3, 6, 12].includes(series.intervalMonths),
      );
  }

  private saveSeries(item: BankProposalItem, isNew: boolean): boolean {
    const payload = item.payload;
    if (
      !payload.connectionId ||
      !payload.accountId ||
      (!isNew && !payload.seriesKey) ||
      payload.amount === null
    )
      return false;
    const key = isNew ? `confirmed:${item.id}` : payload.seriesKey;
    if (!key) return false;
    const previous = this.confirmedSeries(item.group_id).find((series) => series.key === key);
    const intervalMonths = isNew
      ? null
      : (previous?.intervalMonths ?? payload.intervalMonths ?? null);
    if (!isNew && intervalMonths === null) return false;
    const sourceExternalId =
      payload.transactionIds.length === 1
        ? this.sources(item.group_id, payload.transactionIds)[0]?.external_id
        : undefined;
    const series: StoredSeries = {
      key,
      connectionId: payload.connectionId,
      accountId: payload.accountId,
      merchantKey: payload.merchantKey,
      currency: payload.currency,
      expectedAmount: payload.grossAmount ?? payload.amount,
      anchorDay: isNew
        ? Number(payload.date.slice(8, 10))
        : (previous?.anchorDay ?? payload.anchorDay ?? Number(payload.date.slice(8, 10))),
      intervalMonths,
      confirmedAt: new Date().toISOString(),
      lastTransactionDate: payload.date,
      ...(sourceExternalId ? { sourceExternalId } : {}),
    };
    this.db
      .query(`INSERT INTO bank_subscription_series (group_id, series_key, payload_json)
      VALUES (?, ?, ?) ON CONFLICT(group_id, series_key) DO UPDATE SET payload_json = excluded.payload_json`)
      .run(item.group_id, key, JSON.stringify(series));
    return true;
  }

  resolveRelation(
    id: number,
    groupId: number,
    revision: number,
    relation: 'same' | 'new' | 'unknown',
  ): boolean {
    return this.db.transaction(() => {
      const item = this.find(id, groupId);
      if (
        !item ||
        item.status !== 'recorded' ||
        item.revision !== revision ||
        item.relation_state !== 'pending'
      )
        return false;
      if (relation === 'same' && !item.payload.seriesKey) return false;
      // New-series answers teach the next charge even when the period is not yet established.
      if (
        item.payload.purposeQuestion &&
        item.payload.transactionIds.length === 1 &&
        !this.storePaymentFeedback(item, relation === 'unknown' ? 'unknown' : 'subscription')
      )
        return false;
      if (relation === 'same' && !this.saveSeries(item, false)) return false;
      if (relation === 'new' && !this.saveSeries(item, true)) return false;
      this.db
        .query(`UPDATE bank_proposal_items SET relation_state = ?, revision = revision + 1,
        updated_at = datetime('now') WHERE id = ? AND group_id = ?`)
        .run(relation, id, groupId);
      return true;
    })();
  }

  markStale(id: number, groupId: number): void {
    this.db
      .query(`UPDATE bank_proposal_items SET status = 'stale', revision = revision + 1,
      updated_at = datetime('now') WHERE id = ? AND group_id = ? AND status = 'pending'`)
      .run(id, groupId);
  }

  confirm(
    id: number,
    groupId: number,
    revision: number,
    messageId: number,
    threadId: number | null,
    refresh: () => BankProposalPayload | null,
    write: (payload: BankProposalPayload, category: string) => number,
  ): BankProposalConfirmation {
    return this.db.transaction(() => {
      const item = this.find(id, groupId);
      if (!item) return { status: 'unavailable' } as const;
      const batch = this.batch(item.batch_id, groupId);
      if (batch?.telegram_message_id !== messageId || batch.message_thread_id !== threadId) {
        return { status: 'unavailable' } as const;
      }
      if (item.status === 'recorded' && item.expense_id) {
        return { status: 'already_recorded', expenseId: item.expense_id } as const;
      }
      if (item.status !== 'pending') return { status: 'unavailable' } as const;
      if (item.revision !== revision) return { status: 'stale' } as const;
      const current = refresh();
      if (!current || current.key !== item.payload.key) {
        this.markStale(id, groupId);
        return { status: 'stale' } as const;
      }
      if (
        JSON.stringify(current) !== JSON.stringify(item.payload) ||
        this.sourceHash(groupId, current) !== item.source_hash
      ) {
        this.upsert(groupId, item.batch_id, current);
        return { status: 'stale' } as const;
      }
      if (current.amount === null) return { status: 'rate_required' } as const;
      if (current.reviewRequired) return { status: 'review_required' } as const;
      const sources = this.sources(groupId, current.transactionIds);
      if (
        sources.length !== new Set(current.transactionIds).size ||
        sources.some(
          (tx) =>
            tx.matched_expense_id !== null ||
            tx.matched_receipt_id !== null ||
            tx.edit_in_progress ||
            tx.awaiting_comment ||
            tx.is_excluded ||
            tx.sign_type !== 'debit' ||
            !['pending', 'confirmed'].includes(tx.status),
        )
      ) {
        this.markStale(id, groupId);
        return { status: 'stale' } as const;
      }
      const category = item.category_id ? this.categoryName(item.category_id, groupId) : null;
      if (!category) return { status: 'category_required' } as const;
      if (
        current.eurAmount === null ||
        !Number.isFinite(current.eurAmount) ||
        current.eurAmount < 0
      ) {
        return { status: 'rate_required' } as const;
      }
      const expenseId = write(current, category);
      const expense = this.db
        .query<{ id: number }, [number, number]>(
          'SELECT id FROM expenses WHERE id = ? AND group_id = ?',
        )
        .get(expenseId, groupId);
      if (!expense) throw new Error('Confirmed bank expense was not persisted in its group');
      for (const txId of current.transactionIds) {
        this.db
          .query(`UPDATE bank_transactions SET matched_expense_id = ?, status = 'confirmed'
          WHERE id = ? AND matched_expense_id IS NULL AND matched_receipt_id IS NULL`)
          .run(expenseId, txId);
      }
      this.db
        .query(`UPDATE bank_proposal_items SET status = 'recorded', expense_id = ?,
        relation_state = CASE WHEN json_extract(payload_json, '$.purposeQuestion') = 1 OR json_extract(payload_json, '$.kind') IN ('amount_change', 'off_cycle') THEN 'pending' ELSE 'none' END,
        revision = revision + 1, updated_at = datetime('now') WHERE id = ? AND group_id = ?`)
        .run(expenseId, id, groupId);
      if (current.kind === 'subscription' && !current.purposeQuestion) this.saveSeries(item, false);
      return { status: 'recorded', expenseId } as const;
    })();
  }
}
