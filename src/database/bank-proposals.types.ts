// Persisted bank proposal contracts shared by the repository and Telegram review flow.
import type { CurrencyCode } from '../config/constants';

export interface BankProposalPayload {
  key: string;
  kind:
    | 'subscription'
    | 'amount_change'
    | 'off_cycle'
    | 'monthly'
    | 'possible_subscription'
    | 'manual_payment'
    | 'one_off';
  merchantKey: string;
  merchantName: string;
  date: string;
  transactionIds: number[];
  matchedTransactionIds: number[];
  amount: number | null;
  /** Original single charge before refunds; used only for subscription price evidence. */
  grossAmount?: number;
  nativeAmounts?: { currency: CurrencyCode; amount: number }[];
  accountScopes?: { connectionId: number; accountId: string }[];
  currency: CurrencyCode;
  usdAmount: number | null;
  eurAmount: number | null;
  reason: string;
  mcc: number | null;
  seriesKey?: string;
  relatedSeriesKeys?: string[];
  recurrenceSource?: 'descriptor' | 'calendar' | 'confirmed';
  /** This is a question about purpose, never permission to record a charge. */
  purposeQuestion?: boolean;
  connectionId?: number;
  accountId?: string;
  evidenceTransactionIds?: number[];
  refundTransactionIds?: number[];
  reviewRequired?: boolean;
  possibleExpenseIds?: number[];
  possibleMatches?: { transactionId: number; expenseIds: number[] }[];
  anchorDay?: number;
  expectedAmount?: number;
  intervalMonths?: 1 | 3 | 6 | 12;
}

export interface BankProposalSettings {
  group_id: number;
  enabled: number;
  timezone: string;
  enabled_at: string | null;
}

export interface BankProposalBatch {
  id: number;
  group_id: number;
  period_key: string;
  message_thread_id: number | null;
  telegram_message_id: number | null;
  current_item_id?: number | null;
  render_hash?: string | null;
  delivery_state: 'pending' | 'sending' | 'sent' | 'unknown';
}

export interface BankProposalItem {
  id: number;
  group_id: number;
  batch_id: number;
  candidate_key: string;
  merchant_key: string;
  payload: BankProposalPayload;
  source_hash: string;
  revision: number;
  status: 'pending' | 'recorded' | 'matched' | 'skipped' | 'suppressed' | 'stale';
  category_id: number | null;
  category_candidates: number[];
  expense_id: number | null;
  sheet_state?: 'pending' | 'sending' | 'synced' | 'unknown' | 'delete_unknown';
  relation_state?: 'none' | 'pending' | 'same' | 'new' | 'unknown';
}

export type BankProposalConfirmation =
  | { status: 'recorded' | 'already_recorded'; expenseId: number }
  | { status: 'stale' | 'unavailable' | 'category_required' | 'rate_required' | 'review_required' };
