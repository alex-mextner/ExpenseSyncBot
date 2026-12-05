// Normalize settlement, original amounts, refunds and existing expense links for bank proposals.
import Big from 'big.js';
import { z } from 'zod';
import {
  type CurrencyCode,
  getCurrencyPrecision,
  isSupportedCurrency,
} from '../../config/constants';
import type { BankTransaction } from '../../database/types';
import type { BankProposalDiagnostic, BankProposalInput } from './subscription-types';

const rawSchema = z.object({
  hold: z.boolean().optional(),
  booking_status: z.string().optional(),
  own_transfer: z.unknown().optional(),
  tbcOperation: z.object({ kind: z.string().optional() }).optional(),
  invoice_sum: z.number().optional(),
  invoice_currency: z.string().optional(),
  refund_of_external_id: z.string().optional(),
});
export interface ProposalCharge {
  tx: BankTransaction;
  merchantKey: string;
  merchantGroupKey: string;
  scope: string;
  amount: number;
  remaining: number;
  currency: CurrencyCode;
  matched: boolean;
  blocked: boolean;
  refundOf: string | undefined;
  refundIds: number[];
  refunds: ProposalCharge[];
  possibleExpenseIds: number[];
  reviewRequired: boolean;
}

export function merchantIdentity(name: string): string {
  return name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function bankMerchantIdentity(name: string, mcc: number | null): string {
  const key = merchantIdentity(name);
  // Exact public legal-entity aliases, gated by the merchant's industry code.
  // https://help.netflix.com/en/node/134094 identifies Netflix International B.V.
  if (mcc === 4899 && ['netflix com', 'netflix international b v'].includes(key)) return 'netflix';
  return key;
}

export function moneyRound(amount: number, currency: CurrencyCode): number {
  return new Big(amount).round(getCurrencyPrecision(currency)).toNumber();
}

export function sameMoney(first: number, second: number, currency: CurrencyCode): boolean {
  const halfUnit = new Big(10).pow(-getCurrencyPrecision(currency)).div(2);
  return new Big(first).minus(second).abs().lt(halfUnit);
}

export function dayDistance(first: string, second: string): number {
  return Math.abs(Date.parse(first) - Date.parse(second)) / 86400000;
}

export function monthIndex(date: string): number {
  return Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1;
}

export function scheduledDate(month: number, anchor: number): string {
  const year = Math.floor(month / 12);
  const monthOfYear = month % 12;
  const lastDay = new Date(Date.UTC(year, monthOfYear + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, monthOfYear, Math.min(anchor, lastDay)))
    .toISOString()
    .slice(0, 10);
}

export function validDate(date: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(date) &&
    Number.isFinite(Date.parse(date)) &&
    new Date(date).toISOString().slice(0, 10) === date
  );
}

function linkedSettlements(charge: ProposalCharge, target: CurrencyCode, input: BankProposalInput) {
  return (input.settlementEvidence ?? []).filter(
    (e) =>
      e.connectionId === charge.tx.connection_id &&
      e.externalId === charge.tx.external_id &&
      e.currency === target &&
      validDate(e.date) &&
      e.date <= input.asOf &&
      Number.isFinite(e.amount) &&
      e.amount > 0 &&
      e.source.trim(),
  );
}

function possibleExpenses(charge: ProposalCharge, input: BankProposalInput): number[] {
  const tokens = charge.merchantKey.split(' ').filter((word) => word.length >= 4);
  return input.expenses
    .filter((expense) => {
      const settlements = linkedSettlements(charge, expense.currency, input);
      const settlement = settlements[0];
      const originalMatches =
        expense.currency === charge.currency &&
        sameMoney(expense.amount, charge.amount, expense.currency);
      const bankMatches =
        expense.currency === charge.tx.currency &&
        sameMoney(expense.amount, charge.tx.amount, expense.currency);
      const linkedSettlementMatches =
        settlement !== undefined &&
        settlements.every((e) => e.amount === settlement.amount && e.date === settlement.date) &&
        sameMoney(expense.amount, settlement.amount, expense.currency);
      return (
        tokens.length > 0 &&
        expense.date <= input.asOf &&
        expense.created_at.slice(0, 10) <= input.asOf &&
        (originalMatches || bankMatches || linkedSettlementMatches) &&
        dayDistance(expense.date, charge.tx.date) <= 3 &&
        tokens.some((word) => merchantIdentity(expense.comment).split(' ').includes(word))
      );
    })
    .map((expense) => expense.id);
}

function invoicePair(
  amount: number | null | undefined,
  currency: string | null | undefined,
): { amount: number; currency: CurrencyCode } | null {
  return amount !== null &&
    amount !== undefined &&
    Number.isFinite(amount) &&
    amount !== 0 &&
    currency !== null &&
    currency !== undefined &&
    isSupportedCurrency(currency)
    ? { amount: Math.abs(amount), currency }
    : null;
}

/** Select a complete original-amount pair; never combine fields from different metadata levels. */
export function bankOriginalAmount(
  tx: Pick<
    BankTransaction,
    'amount' | 'currency' | 'invoice_amount' | 'invoice_currency' | 'raw_data'
  >,
): { amount: number; currency: CurrencyCode } | null {
  const columns = invoicePair(tx.invoice_amount, tx.invoice_currency);
  if (columns) return columns;
  try {
    const raw = rawSchema
      .pick({ invoice_sum: true, invoice_currency: true })
      .safeParse(JSON.parse(tx.raw_data));
    if (raw.success) {
      const original = invoicePair(raw.data.invoice_sum, raw.data.invoice_currency);
      if (original) return original;
    }
  } catch {
    // A malformed optional original amount cannot supply a coherent currency pair.
  }
  return Number.isFinite(tx.amount) && tx.amount > 0 && isSupportedCurrency(tx.currency)
    ? { amount: tx.amount, currency: tx.currency }
    : null;
}

function readCharge(
  tx: BankTransaction,
  input: BankProposalInput,
  diagnostics: BankProposalDiagnostic[],
): ProposalCharge | null {
  if (!validDate(tx.date) || tx.date > input.asOf || !Number.isFinite(tx.amount) || tx.amount <= 0)
    return null;
  const account = input.accounts.find(
    (a) => a.connection_id === tx.connection_id && a.account_id === tx.account_id,
  );
  if (!account || account.is_excluded) return null;
  let raw: z.infer<typeof rawSchema>;
  try {
    const parsed = rawSchema.safeParse(JSON.parse(tx.raw_data));
    if (!parsed.success) {
      diagnostics.push({ code: 'invalid_bank_metadata', transactionIds: [tx.id] });
      return null;
    }
    raw = parsed.data;
  } catch {
    diagnostics.push({ code: 'invalid_bank_metadata', transactionIds: [tx.id] });
    return null;
  }
  if (raw.hold === true) return null;
  if (raw.hold !== false && raw.booking_status !== 'booked') {
    diagnostics.push({ code: 'unknown_settlement', transactionIds: [tx.id] });
    return null;
  }
  if (
    raw.own_transfer ||
    raw.tbcOperation?.kind === 'card_conversion' ||
    raw.tbcOperation?.kind === 'currency_exchange'
  )
    return null;
  const merchantKey = bankMerchantIdentity(tx.merchant || tx.merchant_normalized || '', tx.mcc);
  const merchantGroupKey = bankMerchantIdentity(
    tx.merchant_normalized || tx.merchant || '',
    tx.mcc,
  );
  if (!merchantKey && (tx.sign_type === 'debit' || !raw.refund_of_external_id)) return null;
  const original = bankOriginalAmount(tx);
  if (!original) {
    diagnostics.push({ code: 'unsupported_currency', transactionIds: [tx.id] });
    return null;
  }
  const { amount, currency } = original;
  const charge: ProposalCharge = {
    tx,
    merchantKey,
    merchantGroupKey,
    scope: JSON.stringify([tx.connection_id, tx.account_id, merchantKey]),
    amount,
    remaining: amount,
    currency,
    blocked: false,
    refundOf: raw.refund_of_external_id,
    refundIds: [],
    refunds: [],
    possibleExpenseIds: [],
    reviewRequired: false,
    matched:
      (tx.matched_expense_id !== null &&
        input.expenses.some((expense) => expense.id === tx.matched_expense_id)) ||
      (tx.matched_receipt_id !== null && (input.receiptIds ?? []).includes(tx.matched_receipt_id)),
  };
  if (!charge.matched && tx.sign_type === 'debit') {
    const hints = (input.reconciliationHints ?? []).filter(
      (hint) =>
        hint.connectionId === tx.connection_id &&
        hint.externalId === tx.external_id &&
        validDate(hint.evidenceAt.slice(0, 10)) &&
        hint.evidenceAt.slice(0, 10) <= input.asOf &&
        hint.source.trim(),
    );
    const latest = hints.sort((a, b) => b.evidenceAt.localeCompare(a.evidenceAt))[0];
    const dangling =
      tx.matched_expense_id !== null || tx.matched_receipt_id !== null || tx.status === 'confirmed';
    if (latest?.resolution !== 'new') {
      charge.possibleExpenseIds = [
        ...new Set([
          ...possibleExpenses(charge, input),
          ...hints.flatMap((hint) => hint.possibleExpenseIds),
        ]),
      ].filter((id) => input.expenses.some((expense) => expense.id === id));
      charge.reviewRequired = charge.possibleExpenseIds.length > 0 || hints.length > 0 || dangling;
    }
    if (charge.reviewRequired) {
      diagnostics.push({
        code: dangling ? 'unverified_existing_link' : 'possible_existing_expense',
        transactionIds: [tx.id],
      });
    }
  }
  return charge;
}

export function normalizedCharges(
  input: BankProposalInput,
  diagnostics: BankProposalDiagnostic[],
): ProposalCharge[] {
  const unique = new Map<string, BankTransaction>();
  const conflicts = new Set<string>();
  for (const tx of input.transactions) {
    const key = JSON.stringify([tx.connection_id, tx.external_id]);
    const old = unique.get(key);
    if (!old) unique.set(key, tx);
    else if (
      old.date !== tx.date ||
      old.amount !== tx.amount ||
      old.currency !== tx.currency ||
      old.account_id !== tx.account_id ||
      old.sign_type !== tx.sign_type
    ) {
      conflicts.add(key);
      diagnostics.push({ code: 'conflicting_source_identity', transactionIds: [old.id, tx.id] });
    } else if (
      tx.matched_expense_id !== null ||
      tx.matched_receipt_id !== null ||
      tx.status === 'confirmed'
    ) {
      unique.set(key, tx);
    }
  }
  const charges: ProposalCharge[] = [];
  for (const [key, tx] of unique) {
    if (conflicts.has(key)) continue;
    const charge = readCharge(tx, input, diagnostics);
    if (charge) charges.push(charge);
  }
  charges.sort((a, b) => a.tx.date.localeCompare(b.tx.date) || a.tx.id - b.tx.id);
  for (const credit of charges.filter((c) => c.tx.sign_type !== 'debit')) {
    const debit = credit.refundOf
      ? charges.find(
          (c) =>
            c.tx.external_id === credit.refundOf &&
            c.tx.connection_id === credit.tx.connection_id &&
            c.tx.account_id === credit.tx.account_id &&
            c.tx.sign_type === 'debit' &&
            c.tx.date <= credit.tx.date,
        )
      : undefined;
    if (
      debit &&
      debit.currency === credit.currency &&
      (credit.amount <= debit.remaining ||
        sameMoney(credit.amount, debit.remaining, debit.currency))
    ) {
      debit.remaining = Math.max(
        0,
        moneyRound(new Big(debit.remaining).minus(credit.amount).toNumber(), debit.currency),
      );
      debit.refundIds.push(credit.tx.id);
      debit.refunds.push(credit);
    } else {
      if (debit) debit.blocked = true;
      else
        for (const c of charges) {
          if (
            c.scope === credit.scope &&
            c.tx.sign_type === 'debit' &&
            c.tx.date <= credit.tx.date
          ) {
            c.blocked = true;
          }
        }
      diagnostics.push({ code: 'ambiguous_refund', transactionIds: [credit.tx.id] });
    }
  }
  return charges.filter((c) => c.tx.sign_type === 'debit');
}

function usdRate(currency: string, date: string, input: BankProposalInput): number | null {
  if (currency === 'USD') return 1;
  const rates = (input.rates ?? []).filter(
    (r) =>
      r.currency === currency &&
      validDate(r.date) &&
      r.date <= date &&
      dayDistance(r.date, date) <= 4 &&
      Number.isFinite(r.usdPerUnit) &&
      r.usdPerUnit > 0 &&
      r.source.trim(),
  );
  if (rates.length === 0) return null;
  const latestDate = rates
    .map((rate) => rate.date)
    .sort()
    .at(-1);
  const latest = rates.filter((rate) => rate.date === latestDate);
  const first = latest[0];
  if (!first || latest.some((r) => Math.abs(r.usdPerUnit - first.usdPerUnit) > 0.0000001))
    return null;
  return first.usdPerUnit;
}

function grossChargeValue(
  charge: ProposalCharge,
  target: CurrencyCode,
  input: BankProposalInput,
): number | null {
  if (target === charge.currency) return charge.amount;
  if (target === charge.tx.currency) return charge.tx.amount;
  const settlements = linkedSettlements(charge, target, input);
  const settlement = settlements[0];
  if (settlement) {
    return settlements.every((e) => e.amount === settlement.amount && e.date === settlement.date)
      ? settlement.amount
      : null;
  }
  let usd: Big | null = null;
  if (charge.currency === 'USD') usd = new Big(charge.amount);
  else if (charge.tx.currency === 'USD') usd = new Big(charge.tx.amount);
  else {
    const rate = usdRate(charge.currency, charge.tx.date, input);
    if (rate !== null) usd = new Big(charge.amount).times(rate);
  }
  const targetRate = usdRate(target, charge.tx.date, input);
  return usd !== null && targetRate !== null ? usd.div(targetRate).toNumber() : null;
}

export function chargeValue(
  charge: ProposalCharge,
  target: CurrencyCode,
  input: BankProposalInput,
): number | null {
  if (target === charge.currency) return charge.remaining;
  const gross = grossChargeValue(charge, target, input);
  if (gross === null) return null;
  let value = new Big(gross);
  for (const refund of charge.refunds) {
    // A refund is a separate cash movement: its settlement or dated FX may differ.
    const refundValue = grossChargeValue(refund, target, input);
    if (refundValue === null) return null;
    value = value.minus(refundValue);
  }
  // An over-refund needs review instead of creating a negative expense.
  return value.gte(0) ? value.toNumber() : null;
}
