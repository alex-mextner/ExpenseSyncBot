// Validates a private, reviewed bootstrap without ever enabling notifications or writing expenses.
import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import { SUPPORTED_CURRENCIES } from '../../config/constants';
import { BankTransactionsRepository } from '../../database/repositories/bank-transactions.repository';
import { bankMerchantIdentity, bankOriginalAmount } from './subscription-data';

const identifier = z.number().int().positive();
const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => Number.isFinite(Date.parse(value)));
const timestamp = z.string().refine((value) => Number.isFinite(Date.parse(value)));
const currency = z.enum(SUPPORTED_CURRENCIES);
const transaction = z.object({
  connection_id: identifier,
  external_id: z.string().min(1),
  account_id: z.string().min(1),
  date,
  time: z.string().nullable().default(null),
  amount: z.number().positive(),
  currency,
  sign_type: z.enum(['debit', 'credit', 'reversal']),
  merchant: z.string().nullable().default(null),
  merchant_normalized: z.string().nullable().default(null),
  mcc: z.number().int().nullable().default(null),
  invoice_amount: z.number().nonnegative().nullable().default(null),
  invoice_currency: currency.nullable().default(null),
  raw_data: z.string().refine((value) => {
    try {
      JSON.parse(value);
      return true;
    } catch {
      return false;
    }
  }),
});
const series = z.object({
  key: z.string().min(1),
  connectionId: identifier,
  accountId: z.string().min(1),
  merchantKey: z.string().min(1),
  currency,
  expectedAmount: z.number().positive(),
  anchorDay: z.number().int().min(1).max(31),
  intervalMonths: z.union([z.literal(1), z.literal(3), z.literal(6), z.literal(12)]),
  confirmedAt: timestamp,
  lastTransactionDate: date,
  sourceExternalId: z.string().min(1).optional(),
  provenance: z.object({ source: z.string().min(1), reviewedAt: timestamp }),
});
const hint = z.object({
  connectionId: identifier,
  externalId: z.string().min(1),
  possibleExpenseIds: z.array(identifier),
  evidenceAt: timestamp,
  source: z.string().min(1),
  resolution: z.literal('new').optional(),
});
const paymentFeedback = z.object({
  connectionId: identifier,
  accountId: z.string().min(1),
  merchantKey: z.string().min(1),
  currency,
  externalId: z.string().min(1),
  sourceDate: date,
  observedAt: timestamp,
  purpose: z.enum(['subscription', 'manual', 'one_off', 'unknown']),
});
const schema = z.object({
  version: z.literal(1),
  groupId: identifier,
  telegramGroupId: z.number().int(),
  sourceConnectionId: identifier,
  observedAt: timestamp,
  historyFrom: date,
  transactions: z.array(transaction),
  confirmedSeries: z.array(series).default([]),
  paymentFeedback: z.array(paymentFeedback).default([]),
  reconciliationHints: z.array(hint).default([]),
  rates: z
    .array(
      z.object({ date, currency, usdPerUnit: z.number().positive(), source: z.string().min(1) }),
    )
    .default([]),
});

export function bootstrapBankProposals(db: Database, raw: unknown, apply = false) {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new Error('Bootstrap JSON does not match version 1 schema');
  const input = parsed.data;
  const observed = Date.parse(input.observedAt);
  if (observed > Date.now() || input.historyFrom > input.observedAt.slice(0, 10)) {
    throw new Error('Bootstrap observation dates are invalid');
  }
  const group = db
    .query<{ telegram_group_id: number }, [number]>(
      'SELECT telegram_group_id FROM groups WHERE id=?',
    )
    .get(input.groupId);
  if (!group || group.telegram_group_id !== input.telegramGroupId)
    throw new Error('Bootstrap target group does not match');
  const connection = db
    .query<{ group_id: number }, [number]>('SELECT group_id FROM bank_connections WHERE id=?')
    .get(input.sourceConnectionId);
  if (connection?.group_id !== input.groupId)
    throw new Error('Bootstrap connection is outside its group');
  const accounts = new Set(
    db
      .query<{ account_id: string }, [number]>(
        'SELECT account_id FROM bank_accounts WHERE connection_id=?',
      )
      .all(input.sourceConnectionId)
      .map((row) => row.account_id),
  );
  const knownExternal = new Set(
    db
      .query<{ external_id: string }, [number]>(
        'SELECT external_id FROM bank_transactions WHERE connection_id=?',
      )
      .all(input.sourceConnectionId)
      .map((row) => row.external_id),
  );
  const importedExternal = new Set<string>();
  for (const tx of input.transactions) {
    if (
      tx.connection_id !== input.sourceConnectionId ||
      !accounts.has(tx.account_id) ||
      tx.date < input.historyFrom ||
      tx.date > input.observedAt.slice(0, 10) ||
      importedExternal.has(tx.external_id)
    ) {
      throw new Error('Bootstrap transaction scope, date or uniqueness is invalid');
    }
    importedExternal.add(tx.external_id);
  }
  for (const seed of input.confirmedSeries) {
    if (
      seed.connectionId !== input.sourceConnectionId ||
      !accounts.has(seed.accountId) ||
      Date.parse(seed.confirmedAt) > observed ||
      Date.parse(seed.provenance.reviewedAt) > observed ||
      seed.lastTransactionDate > input.observedAt.slice(0, 10) ||
      (seed.sourceExternalId !== undefined &&
        !knownExternal.has(seed.sourceExternalId) &&
        !importedExternal.has(seed.sourceExternalId))
    )
      throw new Error('Bootstrap series lacks valid reviewed provenance');
  }
  for (const item of input.reconciliationHints) {
    if (
      item.connectionId !== input.sourceConnectionId ||
      Date.parse(item.evidenceAt) > observed ||
      (!knownExternal.has(item.externalId) && !importedExternal.has(item.externalId))
    )
      throw new Error('Bootstrap hint source is invalid');
    for (const expenseId of item.possibleExpenseIds) {
      if (
        !db
          .query<{ id: number }, [number, number]>(
            'SELECT id FROM expenses WHERE id=? AND group_id=?',
          )
          .get(expenseId, input.groupId)
      ) {
        throw new Error('Bootstrap hint references an expense outside its group');
      }
    }
  }
  const feedbackSources = new Set<string>();
  for (const answer of input.paymentFeedback) {
    const source =
      input.transactions.find((tx) => tx.external_id === answer.externalId) ??
      db
        .query<(typeof input.transactions)[number], [number, string]>(
          'SELECT * FROM bank_transactions WHERE connection_id=? AND external_id=?',
        )
        .get(answer.connectionId, answer.externalId);
    const original = source ? bankOriginalAmount(source) : null;
    if (
      answer.connectionId !== input.sourceConnectionId ||
      !source ||
      !accounts.has(answer.accountId) ||
      source.account_id !== answer.accountId ||
      source.connection_id !== answer.connectionId ||
      source.date !== answer.sourceDate ||
      source.sign_type !== 'debit' ||
      original?.currency !== answer.currency ||
      bankMerchantIdentity(source.merchant || source.merchant_normalized || '', source.mcc) !==
        answer.merchantKey ||
      Date.parse(answer.observedAt) > observed ||
      answer.sourceDate > answer.observedAt.slice(0, 10) ||
      feedbackSources.has(answer.externalId)
    )
      throw new Error('Bootstrap payment feedback source is invalid');
    feedbackSources.add(answer.externalId);
  }
  if (input.rates.some((rate) => rate.date > input.observedAt.slice(0, 10)))
    throw new Error('Bootstrap contains future FX quotes');
  const migrated = !!db
    .query("SELECT name FROM sqlite_master WHERE type='table' AND name='bank_subscription_series'")
    .get();
  if (
    migrated &&
    db
      .query<{ enabled: number }, [number]>(
        'SELECT enabled FROM bank_proposal_settings WHERE group_id=?',
      )
      .get(input.groupId)?.enabled
  ) {
    throw new Error('Disable bank proposals before importing a reviewed baseline');
  }
  const summary = {
    mode: apply ? 'apply' : 'dry-run',
    migrationReady: migrated,
    transactions: input.transactions.length,
    newTransactions: input.transactions.filter((tx) => !knownExternal.has(tx.external_id)).length,
    confirmedSeries: input.confirmedSeries.length,
    paymentFeedback: input.paymentFeedback.length,
    reconciliationHints: input.reconciliationHints.length,
    rates: input.rates.length,
    notificationsEnabled: false,
  };
  if (!apply) return summary;
  if (!migrated)
    throw new Error('Bank proposal migration must be installed before applying a baseline');
  const repository = new BankTransactionsRepository(db);
  db.transaction(() => {
    for (const tx of input.transactions) {
      const existing = db
        .query<
          {
            id: number;
            amount: number;
            currency: string;
            date: string;
            account_id: string;
            matched_expense_id: number | null;
            matched_receipt_id: number | null;
            raw_data: string;
          },
          [number, string]
        >('SELECT * FROM bank_transactions WHERE connection_id=? AND external_id=?')
        .get(tx.connection_id, tx.external_id);
      if (
        existing &&
        (existing.matched_expense_id !== null || existing.matched_receipt_id !== null)
      ) {
        if (
          existing.amount !== tx.amount ||
          existing.currency !== tx.currency ||
          existing.date !== tx.date ||
          existing.account_id !== tx.account_id
        ) {
          throw new Error('Reviewed bank evidence conflicts with an already linked transaction');
        }
        db.query(`UPDATE bank_transactions SET raw_data=json_patch(raw_data,?),
          invoice_amount=COALESCE(invoice_amount,?),invoice_currency=COALESCE(invoice_currency,?),
          booked_at=CASE WHEN json_type(?,'$.hold')='false' THEN COALESCE(booked_at,?) ELSE booked_at END
          WHERE id=?`).run(
          tx.raw_data,
          tx.invoice_amount ?? null,
          tx.invoice_currency ?? null,
          tx.raw_data,
          input.observedAt,
          existing.id,
        );
      } else {
        repository.storeEvidence(
          { ...tx, status: tx.sign_type === 'debit' ? 'pending' : 'skipped_reversal' },
          input.observedAt,
          'historical',
        );
      }
    }
    for (const seed of input.confirmedSeries) {
      db.query(`INSERT INTO bank_subscription_series(group_id,series_key,payload_json) VALUES(?,?,?)
        ON CONFLICT(group_id,series_key) DO UPDATE SET payload_json=excluded.payload_json
        WHERE json_extract(bank_subscription_series.payload_json,'$.confirmedAt')<=json_extract(excluded.payload_json,'$.confirmedAt')`).run(
        input.groupId,
        seed.key,
        JSON.stringify(seed),
      );
    }
    for (const answer of input.paymentFeedback) {
      db.query(`INSERT INTO bank_payment_feedback(group_id,connection_id,external_id,payload_json) VALUES(?,?,?,?)
        ON CONFLICT(group_id,connection_id,external_id) DO UPDATE SET payload_json=excluded.payload_json
        WHERE julianday(json_extract(bank_payment_feedback.payload_json,'$.observedAt'))<julianday(json_extract(excluded.payload_json,'$.observedAt'))`).run(
        input.groupId,
        answer.connectionId,
        answer.externalId,
        JSON.stringify({ ...answer, observedAt: new Date(answer.observedAt).toISOString() }),
      );
    }
    for (const item of input.reconciliationHints) {
      db.query(`INSERT INTO bank_reconciliation_hints(connection_id,external_id,possible_expense_ids_json,evidence_at,source,resolution)
        VALUES(?,?,?,?,?,?) ON CONFLICT(connection_id,external_id) DO UPDATE SET
        possible_expense_ids_json=excluded.possible_expense_ids_json,evidence_at=excluded.evidence_at,source=excluded.source,resolution=excluded.resolution
        WHERE bank_reconciliation_hints.evidence_at<=excluded.evidence_at`).run(
        item.connectionId,
        item.externalId,
        JSON.stringify(item.possibleExpenseIds),
        item.evidenceAt,
        item.source,
        item.resolution ?? null,
      );
    }
    for (const rate of input.rates)
      db.query(`INSERT INTO bank_fx_rates(rate_date,currency,usd_per_unit,source)
      VALUES(?,?,?,?) ON CONFLICT(rate_date,currency) DO NOTHING`).run(
        rate.date,
        rate.currency,
        rate.usdPerUnit,
        rate.source,
      );
  })();
  return summary;
}
