// Bank transaction storage — all read queries require group_id for isolation.
import type { Database } from 'bun:sqlite';
import { bankOriginalAmount } from '../../services/bank/subscription-data';
import { resolvePeriodDates } from '../../utils/period';
import type {
  BankTransaction,
  BankTransactionFilters,
  CreateBankTransactionData,
  OwnAccountTransfer,
} from '../types';

const pendingOwnTransferNotice = `
  status = 'skipped' AND telegram_message_id IS NULL
  AND CASE WHEN json_valid(raw_data) THEN
    json_type(raw_data, '$.own_transfer') = 'object' AND json_extract(raw_data, '$.notify') = 1
  ELSE 0 END
`;

const promoteUnconfirmedTransfer = `
  DO UPDATE SET
    account_id = excluded.account_id, date = excluded.date, time = excluded.time,
    amount = excluded.amount, currency = excluded.currency, sign_type = excluded.sign_type,
    merchant = NULL, merchant_normalized = NULL, mcc = NULL,
    invoice_amount = NULL, invoice_currency = NULL,
    prefill_category = NULL, prefill_comment = NULL, telegram_message_id = NULL,
    raw_data = excluded.raw_data, status = excluded.status
  WHERE bank_transactions.status IN ('pending', 'skipped_reversal')
    AND bank_transactions.matched_expense_id IS NULL
    AND bank_transactions.matched_receipt_id IS NULL
    AND bank_transactions.edit_in_progress = 0 AND bank_transactions.awaiting_comment = 0
`;

interface OwnTransferNotice {
  own_transfer: OwnAccountTransfer;
  notify: boolean;
  notice_eligible?: boolean;
}

function hasContraryTransferEvidence(transfer: OwnAccountTransfer): boolean {
  return (
    transfer.classificationReason === 'external_reference' ||
    transfer.classificationReason === 'ambiguous'
  );
}

function applyTransferEvidence(
  previous: OwnAccountTransfer,
  evidence: Pick<OwnAccountTransfer, 'kind' | 'purchaseMovementId' | 'classificationReason'>,
): OwnAccountTransfer {
  const facts = { ...previous };
  delete facts.kind;
  delete facts.purchaseMovementId;
  delete facts.classificationReason;
  return {
    ...facts,
    ...(evidence.kind ? { kind: evidence.kind } : {}),
    ...(evidence.purchaseMovementId ? { purchaseMovementId: evidence.purchaseMovementId } : {}),
    ...(evidence.classificationReason
      ? { classificationReason: evidence.classificationReason }
      : {}),
  };
}

/** A narrower later history must not erase previously observed contrary evidence. */
function refreshTransferEvidence(
  previous: OwnAccountTransfer,
  incoming: OwnAccountTransfer,
): OwnAccountTransfer {
  if (hasContraryTransferEvidence(previous)) return previous;
  if (previous.kind === 'card_conversion') {
    if (
      incoming.kind === 'card_conversion' &&
      incoming.purchaseMovementId !== previous.purchaseMovementId
    ) {
      return applyTransferEvidence(previous, {
        kind: 'currency_exchange',
        classificationReason: 'ambiguous',
      });
    }
    if (!hasContraryTransferEvidence(incoming)) return previous;
  }
  if (previous.kind === 'currency_exchange' && incoming.kind === 'transfer') return previous;
  return applyTransferEvidence(previous, incoming);
}

export class BankTransactionsRepository {
  constructor(private db: Database) {}

  /**
   * Insert a new transaction. Returns null if external_id already exists (ON CONFLICT DO NOTHING).
   */
  insertIgnore(data: CreateBankTransactionData): BankTransaction | null {
    return this.insert(data, 'DO NOTHING');
  }

  /** Refresh unlinked bank evidence while preserving booking time and accounting decisions. */
  storeEvidence(
    data: CreateBankTransactionData,
    observedAt: string,
    mode: 'live' | 'historical' = 'live',
  ): BankTransaction | null {
    return this.db.transaction(() => {
      const inserted = this.insertIgnore(data);
      const current =
        inserted ??
        this.db
          .query<BankTransaction, [number, string]>(
            'SELECT * FROM bank_transactions WHERE connection_id = ? AND external_id = ?',
          )
          .get(data.connection_id, data.external_id);
      if (!current) return null;
      const isBooked =
        this.db
          .query<{ value: number }, [string, string]>(
            "SELECT CASE WHEN json_valid(?) THEN json_type(?, '$.hold') = 'false' ELSE 0 END AS value",
          )
          .get(data.raw_data, data.raw_data)?.value === 1;
      if (inserted) {
        this.db
          .query('UPDATE bank_transactions SET booked_at = ?, booking_origin = ? WHERE id = ?')
          .run(isBooked ? observedAt : null, mode, inserted.id);
        return this.db
          .query<BankTransaction, [number]>('SELECT * FROM bank_transactions WHERE id = ?')
          .get(inserted.id);
      }
      if (
        (current.status !== 'pending' &&
          !(
            current.status === 'skipped_reversal' &&
            current.sign_type !== 'debit' &&
            data.sign_type !== 'debit'
          )) ||
        current.matched_expense_id !== null ||
        current.matched_receipt_id !== null ||
        current.edit_in_progress ||
        current.awaiting_comment
      )
        return null;
      if (current.booked_at && !isBooked) return null;
      const merged =
        this.db
          .query<{ raw: string }, [string, string, string, string]>(
            'SELECT CASE WHEN json_valid(?) AND json_valid(?) THEN json_patch(?, ?) ELSE ?1 END AS raw',
          )
          .get(data.raw_data, current.raw_data, current.raw_data, data.raw_data)?.raw ??
        data.raw_data;
      const wasHeld =
        this.db
          .query<{ value: number }, [string, string]>(
            "SELECT CASE WHEN json_valid(?) THEN json_type(?, '$.hold') = 'true' ELSE 0 END AS value",
          )
          .get(current.raw_data, current.raw_data)?.value === 1;
      const next = {
        account_id: data.account_id ?? null,
        date: data.date,
        time: data.time ?? null,
        amount: data.amount,
        currency: data.currency,
        sign_type: data.sign_type,
        invoice_amount: data.invoice_amount ?? null,
        invoice_currency: data.invoice_currency ?? null,
        merchant: data.merchant ?? null,
        merchant_normalized: data.merchant_normalized ?? current.merchant_normalized,
        mcc: data.mcc ?? null,
        raw_data: merged,
        booked_at: current.booked_at ?? (isBooked ? observedAt : null),
        booking_origin:
          mode === 'live' && wasHeld && isBooked
            ? 'live'
            : (current.booking_origin ?? 'historical'),
      };
      const previous = {
        account_id: current.account_id,
        date: current.date,
        time: current.time,
        amount: current.amount,
        currency: current.currency,
        sign_type: current.sign_type,
        invoice_amount: current.invoice_amount,
        invoice_currency: current.invoice_currency,
        merchant: current.merchant,
        merchant_normalized: current.merchant_normalized,
        mcc: current.mcc,
        raw_data: current.raw_data,
        booked_at: current.booked_at ?? null,
        booking_origin: current.booking_origin ?? 'historical',
      };
      if (JSON.stringify(next) === JSON.stringify(previous)) return null;
      const economicFacts = (row: typeof next) =>
        JSON.stringify([
          row.account_id,
          row.date,
          row.time,
          row.amount,
          row.currency,
          row.sign_type,
          row.merchant,
          row.merchant_normalized,
          row.mcc,
          bankOriginalAmount(row),
          row.booked_at !== null,
        ]);
      const evidenceRevision =
        (current.evidence_revision ?? 0) +
        (economicFacts(next) === economicFacts(previous) ? 0 : 1);
      this.db
        .query(`UPDATE bank_transactions SET account_id = ?, date = ?, time = ?, amount = ?,
        currency = ?, sign_type = ?, invoice_amount = ?, invoice_currency = ?, merchant = ?,
        merchant_normalized = ?, mcc = ?, raw_data = ?, booked_at = ?, booking_origin = ?,
        evidence_revision = ? WHERE id = ?`)
        .run(
          next.account_id,
          next.date,
          next.time,
          next.amount,
          next.currency,
          next.sign_type,
          next.invoice_amount,
          next.invoice_currency,
          next.merchant,
          next.merchant_normalized,
          next.mcc,
          next.raw_data,
          next.booked_at,
          next.booking_origin,
          evidenceRevision,
          current.id,
        );
      return this.db
        .query<BankTransaction, [number]>('SELECT * FROM bank_transactions WHERE id = ?')
        .get(current.id);
    })();
  }

  /** Reconcile transfer legs that an older sync may have stored as ordinary transactions. */
  storeOwnTransfer(
    data: Omit<CreateBankTransactionData, 'status'>,
    credit: { externalId: string; accountId: string },
  ): void {
    this.db.transaction(() => {
      const transfer = this.insert({ ...data, status: 'skipped' }, promoteUnconfirmedTransfer);
      if (!transfer) {
        this.refreshOwnTransfer(data, credit);
        return;
      }
      this.db
        .query<void, [number, string, string]>(`
          DELETE FROM bank_transactions
          WHERE connection_id = ? AND external_id = ? AND account_id = ?
            AND status = 'skipped_reversal' AND sign_type = 'credit'
            AND matched_expense_id IS NULL AND matched_receipt_id IS NULL
            AND telegram_message_id IS NULL AND edit_in_progress = 0 AND awaiting_comment = 0
        `)
        .run(data.connection_id, credit.externalId, credit.accountId);
    })();
  }

  /** Preserve delivery, financial history and original eligibility while refreshing evidence. */
  private refreshOwnTransfer(
    data: Omit<CreateBankTransactionData, 'status'>,
    credit: { externalId: string; accountId: string },
  ): void {
    const previous = this.db
      .query<
        { id: number; raw_data: string },
        [
          string,
          number,
          string,
          string | null,
          string,
          string,
          number,
          string,
          string,
          string | null,
        ]
      >(`
        SELECT id, raw_data FROM bank_transactions
        WHERE connection_id = ?2 AND external_id = ?3 AND account_id = ?4
          AND amount = ?7 AND currency = ?8 AND date = ?9 AND time IS ?10
          AND status = 'skipped' AND sign_type = 'debit'
          AND matched_expense_id IS NULL AND matched_receipt_id IS NULL
          AND edit_in_progress = 0 AND awaiting_comment = 0
          AND CASE WHEN json_valid(raw_data) THEN
            json_type(raw_data, '$.own_transfer') = 'object'
            AND json_extract(raw_data, '$.own_transfer.from.externalId') = ?3
            AND json_extract(raw_data, '$.own_transfer.from.accountId') = ?4
            AND json_extract(raw_data, '$.own_transfer.to.externalId') = ?5
            AND json_extract(raw_data, '$.own_transfer.to.accountId') = ?6
            AND json_extract(raw_data, '$.own_transfer.date') = json_extract(?1, '$.own_transfer.date')
            AND json_extract(raw_data, '$.own_transfer.from.amount') = json_extract(?1, '$.own_transfer.from.amount')
            AND json_extract(raw_data, '$.own_transfer.from.currency') = json_extract(?1, '$.own_transfer.from.currency')
            AND json_extract(raw_data, '$.own_transfer.to.amount') = json_extract(?1, '$.own_transfer.to.amount')
            AND json_extract(raw_data, '$.own_transfer.to.currency') = json_extract(?1, '$.own_transfer.to.currency')
          ELSE 0 END
      `)
      .get(
        data.raw_data,
        data.connection_id,
        data.external_id,
        data.account_id ?? null,
        credit.externalId,
        credit.accountId,
        data.amount,
        data.currency,
        data.date,
        data.time ?? null,
      );
    if (!previous) return;
    const stored = JSON.parse(previous.raw_data) as OwnTransferNotice;
    const incoming = JSON.parse(data.raw_data) as OwnTransferNotice;
    const transfer = refreshTransferEvidence(stored.own_transfer, incoming.own_transfer);
    if (transfer === stored.own_transfer) return;
    const eligible = stored.notice_eligible ?? stored.notify;
    const refreshed: OwnTransferNotice = {
      ...stored,
      own_transfer: transfer,
      notice_eligible: eligible,
      notify: eligible && transfer.kind !== 'card_conversion',
    };
    this.db
      .query<void, [string, number]>('UPDATE bank_transactions SET raw_data = ? WHERE id = ?')
      .run(JSON.stringify(refreshed), previous.id);
  }

  private insert(
    data: CreateBankTransactionData,
    onConflict: 'DO NOTHING' | typeof promoteUnconfirmedTransfer,
  ): BankTransaction | null {
    const result = this.db
      .query<
        { id: number },
        [
          number,
          string,
          string | null,
          string,
          string | null,
          number,
          string,
          string,
          number | null,
          string | null,
          string | null,
          string | null,
          number | null,
          string,
          string,
        ]
      >(`
        INSERT INTO bank_transactions
          (connection_id, external_id, account_id, date, time, amount, sign_type, currency,
           invoice_amount, invoice_currency, merchant, merchant_normalized, mcc, raw_data, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(connection_id, external_id) ${onConflict}
        RETURNING id
      `)
      .get(
        data.connection_id,
        data.external_id,
        data.account_id ?? null,
        data.date,
        data.time ?? null,
        data.amount,
        data.sign_type,
        data.currency,
        data.invoice_amount ?? null,
        data.invoice_currency ?? null,
        data.merchant ?? null,
        data.merchant_normalized ?? null,
        data.mcc ?? null,
        data.raw_data,
        data.status,
      );

    if (!result) return null;
    return (
      this.db
        .query<BankTransaction, [number]>('SELECT * FROM bank_transactions WHERE id = ?')
        .get(result.id) ?? null
    );
  }

  findById(id: number, groupId: number): BankTransaction | null {
    return (
      this.db
        .query<BankTransaction, [number, number]>(`
          SELECT bt.* FROM bank_transactions bt
          JOIN bank_connections bc ON bt.connection_id = bc.id
          WHERE bt.id = ? AND bc.group_id = ?
        `)
        .get(id, groupId) ?? null
    );
  }

  findPendingByConnectionId(connectionId: number): BankTransaction[] {
    return this.db
      .query<BankTransaction, [number]>(`
        SELECT * FROM bank_transactions
        WHERE connection_id = ? AND status = 'pending'
        ORDER BY date DESC, created_at DESC
      `)
      .all(connectionId);
  }

  findByGroupId(groupId: number, filters: BankTransactionFilters): BankTransaction[] {
    const conditions: string[] = ['bc.group_id = ?'];
    const values: (string | number)[] = [groupId];

    if (filters.bank_name) {
      if (Array.isArray(filters.bank_name)) {
        const placeholders = filters.bank_name.map(() => '?').join(', ');
        conditions.push(`bc.bank_name IN (${placeholders})`);
        values.push(...filters.bank_name);
      } else {
        conditions.push('bc.bank_name = ?');
        values.push(filters.bank_name);
      }
    }

    if (filters.status) {
      if (Array.isArray(filters.status)) {
        const placeholders = filters.status.map(() => '?').join(', ');
        conditions.push(`bt.status IN (${placeholders})`);
        values.push(...filters.status);
      } else {
        conditions.push('bt.status = ?');
        values.push(filters.status);
      }
    }

    if (filters.period) {
      const periods = Array.isArray(filters.period) ? filters.period : [filters.period];
      const [firstPeriod] = periods;
      if (periods.length === 1 && firstPeriod) {
        const { startDate, endDate } = resolvePeriodDates(firstPeriod);
        conditions.push('bt.date >= ?', 'bt.date <= ?');
        values.push(startDate, endDate);
      } else {
        // Multiple periods: OR of date ranges
        const dateConditions = periods.map((p) => {
          const { startDate, endDate } = resolvePeriodDates(p);
          values.push(startDate, endDate);
          return '(bt.date >= ? AND bt.date <= ?)';
        });
        conditions.push(`(${dateConditions.join(' OR ')})`);
      }
    }

    return this.db
      .query<BankTransaction, typeof values>(`
        SELECT bt.* FROM bank_transactions bt
        JOIN bank_connections bc ON bt.connection_id = bc.id
        WHERE ${conditions.join(' AND ')}
        ORDER BY bt.date DESC, bt.created_at DESC
      `)
      .all(...values);
  }

  updateStatus(id: number, groupId: number, status: BankTransaction['status']): void {
    this.db
      .query<void, [string, number, number]>(`
        UPDATE bank_transactions SET status = ?
        WHERE id = ? AND connection_id IN (
          SELECT id FROM bank_connections WHERE group_id = ?
        )
      `)
      .run(status, id, groupId);
  }

  setMatchedExpense(id: number, groupId: number, expenseId: number): void {
    this.db
      .query<void, [number, number, number]>(`
        UPDATE bank_transactions SET matched_expense_id = ?
        WHERE id = ? AND connection_id IN (
          SELECT id FROM bank_connections WHERE group_id = ?
        )
      `)
      .run(expenseId, id, groupId);
  }

  setMatchedReceipt(id: number, groupId: number, receiptId: number): void {
    this.db
      .query<void, [number, number, number]>(`
        UPDATE bank_transactions SET matched_receipt_id = ?
        WHERE id = ? AND connection_id IN (
          SELECT id FROM bank_connections WHERE group_id = ?
        )
      `)
      .run(receiptId, id, groupId);
  }

  findUnsentOwnTransfers(connectionId: number): BankTransaction[] {
    return this.db
      .query<BankTransaction, [number]>(`
        SELECT * FROM bank_transactions
        WHERE connection_id = ? AND ${pendingOwnTransferNotice}
        ORDER BY date, time, id
      `)
      .all(connectionId);
  }

  /** Successful delivery is a fact even if another worker has since disabled the notice. */
  setOwnTransferMessageId(id: number, messageId: number): void {
    this.db
      .query<void, [number, number]>(`
        UPDATE bank_transactions SET telegram_message_id = ?
        WHERE id = ? AND status = 'skipped' AND telegram_message_id IS NULL
          AND CASE WHEN json_valid(raw_data) THEN
            json_type(raw_data, '$.own_transfer') = 'object'
          ELSE 0 END
      `)
      .run(messageId, id);
  }

  setTelegramMessageId(id: number, messageId: number): void {
    this.db
      .query<void, [number, number]>(
        "UPDATE bank_transactions SET telegram_message_id = ? WHERE id = ? AND status = 'pending'",
      )
      .run(messageId, id);
  }

  setEditInProgress(id: number, flag: boolean): void {
    this.db
      .query<void, [number, number]>(
        'UPDATE bank_transactions SET edit_in_progress = ? WHERE id = ?',
      )
      .run(flag ? 1 : 0, id);
  }

  setAwaitingComment(id: number, flag: boolean): void {
    this.db
      .query<void, [number, number]>(
        'UPDATE bank_transactions SET awaiting_comment = ? WHERE id = ?',
      )
      .run(flag ? 1 : 0, id);
  }

  setPrefill(id: number, category: string, comment: string): void {
    this.db
      .query<void, [string, string, number]>(
        "UPDATE bank_transactions SET prefill_category = ?, prefill_comment = ? WHERE id = ? AND status = 'pending'",
      )
      .run(category, comment, id);
  }

  updateMerchantNormalized(id: number, merchantNormalized: string): void {
    this.db
      .query<void, [string, number]>(
        'UPDATE bank_transactions SET merchant_normalized = ? WHERE id = ?',
      )
      .run(merchantNormalized, id);
  }

  /**
   * Find pending/confirmed debit transactions with no matched expense in a period.
   * Used by find_missing_expenses AI tool.
   */
  findUnmatched(groupId: number, startDate: string, endDate: string): BankTransaction[] {
    return this.db
      .query<BankTransaction, [number, string, string]>(`
        SELECT bt.* FROM bank_transactions bt
        JOIN bank_connections bc ON bt.connection_id = bc.id
        WHERE bc.group_id = ?
          AND bt.date >= ? AND bt.date <= ?
          AND bt.sign_type = 'debit'
          AND bt.matched_expense_id IS NULL
          AND bt.matched_receipt_id IS NULL
          AND bt.status IN ('pending', 'confirmed')
        ORDER BY bt.date DESC
      `)
      .all(groupId, startDate, endDate);
  }
}
