// Contracts for deterministic, read-only bank proposal analysis and private history replay.
import type { CurrencyCode } from '../../config/constants';
import type { BankAccount, BankTransaction, Expense } from '../../database/types';

export interface BankFxObservation {
  date: string;
  currency: string;
  usdPerUnit: number;
  source: string;
}

export interface BankReconciliationHint {
  connectionId: number;
  externalId: string;
  possibleExpenseIds: number[];
  evidenceAt: string;
  source: string;
  resolution?: 'new';
}

export interface BankSettlementEvidence {
  connectionId: number;
  externalId: string;
  currency: CurrencyCode;
  amount: number;
  date: string;
  source: string;
}

export interface ConfirmedSubscriptionSeries {
  key: string;
  connectionId: number;
  accountId: string;
  merchantKey: string;
  currency: CurrencyCode;
  expectedAmount: number;
  anchorDay: number;
  intervalMonths: 1 | 3 | 6 | 12;
  confirmedAt: string;
  lastTransactionDate: string;
  sourceExternalId?: string;
}

export interface BankProposalCandidate {
  key: string;
  kind: 'subscription' | 'amount_change' | 'off_cycle' | 'monthly';
  merchantKey: string;
  merchantName: string;
  connectionId: number;
  accountId: string;
  date: string;
  transactionIds: number[];
  matchedTransactionIds: number[];
  evidenceTransactionIds: number[];
  refundTransactionIds: number[];
  reviewRequired: boolean;
  possibleExpenseIds: number[];
  possibleMatches: { transactionId: number; expenseIds: number[] }[];
  recurrenceSource?: 'descriptor' | 'calendar' | 'confirmed';
  relatedSeriesKeys?: string[];
  amount: number | null;
  /** Original native price of a single charge, before linked cash refunds. */
  grossAmount?: number;
  currency: CurrencyCode;
  nativeAmounts?: { currency: CurrencyCode; amount: number }[];
  accountScopes?: { connectionId: number; accountId: string }[];
  usdAmount: number | null;
  eurAmount: number | null;
  reason: string;
  mcc: number | null;
  seriesKey?: string;
  anchorDay?: number;
  expectedAmount?: number;
  intervalMonths?: 1 | 3 | 6 | 12;
}

export interface BankProposalDiagnostic {
  code: string;
  transactionIds: number[];
}

export interface BankProposalInput {
  transactions: BankTransaction[];
  accounts: BankAccount[];
  expenses: Expense[];
  receiptIds?: number[];
  connectionTopics?: { connectionId: number; topicId: number | null }[];
  asOf: string;
  month: string;
  displayCurrency: CurrencyCode;
  rates?: BankFxObservation[];
  settlementEvidence?: BankSettlementEvidence[];
  reconciliationHints?: BankReconciliationHint[];
  confirmedSeries?: ConfirmedSubscriptionSeries[];
  minimumOccurrences?: 2 | 3;
}

export interface BankProposalAnalysis {
  subscriptions: BankProposalCandidate[];
  monthly: BankProposalCandidate[];
  diagnostics: BankProposalDiagnostic[];
}
