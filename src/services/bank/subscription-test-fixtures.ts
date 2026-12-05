// Shared synthetic fixtures for focused bank-proposal tests; no production values are used.
import type { BankAccount, BankTransaction, Expense } from '../../database/types';
import { analyzeBankProposals } from './subscription-detection';
import type { BankProposalInput, ConfirmedSubscriptionSeries } from './subscription-types';

export const account: BankAccount = {
  id: 1,
  connection_id: 1,
  account_id: 'card-a',
  title: 'Test card',
  balance: 0,
  currency: 'USD',
  type: null,
  is_excluded: 0,
  updated_at: '2026-01-01',
};
export function tx(
  id: number,
  date: string,
  amount = 24,
  overrides: Partial<BankTransaction> = {},
): BankTransaction {
  return {
    id,
    connection_id: 1,
    external_id: `bank-${id}`,
    account_id: 'card-a',
    date,
    time: null,
    amount,
    currency: 'USD',
    sign_type: 'debit',
    merchant: 'Example Software',
    merchant_normalized: null,
    mcc: 5734,
    raw_data: JSON.stringify({ hold: false }),
    invoice_amount: null,
    invoice_currency: null,
    matched_expense_id: null,
    matched_receipt_id: null,
    telegram_message_id: null,
    edit_in_progress: 0,
    awaiting_comment: 0,
    prefill_category: null,
    prefill_comment: null,
    status: 'pending',
    created_at: date,
    ...overrides,
  };
}
export function analyze(
  transactions: BankTransaction[],
  overrides: Partial<BankProposalInput> = {},
) {
  return analyzeBankProposals({
    transactions,
    accounts: [account],
    expenses: [],
    asOf: '2026-04-04',
    month: '2026-03',
    displayCurrency: 'USD',
    ...overrides,
  });
}
export function expense(id: number, amount: number, date: string, comment: string): Expense {
  return {
    id,
    group_id: 1,
    user_id: 1,
    date,
    category: 'Work',
    comment,
    amount,
    currency: 'USD',
    eur_amount: amount,
    receipt_id: null,
    receipt_file_id: null,
    created_at: date,
  };
}
export const series: ConfirmedSubscriptionSeries = {
  key: 'confirmed-a',
  connectionId: 1,
  accountId: 'card-a',
  merchantKey: 'example software',
  currency: 'USD',
  expectedAmount: 24,
  anchorDay: 3,
  intervalMonths: 1,
  confirmedAt: '2026-01-03',
  lastTransactionDate: '2026-02-03',
};
