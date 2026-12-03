/** Display totals preserve original amounts in the requested currency and convert only foreign EUR. */
import Big from 'big.js';
import { BASE_CURRENCY, type CurrencyCode, getCurrencyPrecision } from '../../config/constants';
import type { Expense } from '../../database/types';
import { convertCurrency } from './converter';

type ExpenseAmounts = Pick<Expense, 'amount' | 'currency' | 'eur_amount'>;

/** Same-currency values must never be reconstructed from rounded EUR cents. */
export function expenseAmountInCurrency(
  expense: ExpenseAmounts,
  displayCurrency: CurrencyCode,
): number {
  if (expense.currency === displayCurrency) return expense.amount;
  return convertCurrency(expense.eur_amount, BASE_CURRENCY, displayCurrency);
}

/** Add native amounts exactly; convert the foreign EUR subtotal once at the output boundary. */
export function sumExpensesInCurrency(
  expenses: readonly ExpenseAmounts[],
  displayCurrency: CurrencyCode,
): number {
  let nativeAmount = new Big(0);
  let foreignEur = new Big(0);
  for (const expense of expenses) {
    if (expense.currency === displayCurrency) nativeAmount = nativeAmount.plus(expense.amount);
    else foreignEur = foreignEur.plus(expense.eur_amount);
  }
  const foreignAmount = foreignEur.eq(0)
    ? 0
    : convertCurrency(foreignEur.toNumber(), BASE_CURRENCY, displayCurrency);
  return nativeAmount.plus(foreignAmount).round(getCurrencyPrecision(displayCurrency)).toNumber();
}
