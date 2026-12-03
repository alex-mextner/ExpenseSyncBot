/** Display totals preserve original amounts and round exact foreign conversion only at output. */
import Big from 'big.js';
import { BASE_CURRENCY, type CurrencyCode, getCurrencyPrecision } from '../../config/constants';
import type { Expense } from '../../database/types';
import { convertCurrencyBig } from './converter';

type ExpenseAmounts = Pick<Expense, 'amount' | 'currency' | 'eur_amount'>;

/** Same-currency values must never be reconstructed from rounded EUR cents. */
export function expenseAmountInCurrency(
  expense: ExpenseAmounts,
  displayCurrency: CurrencyCode,
): number {
  if (expense.currency === displayCurrency) return expense.amount;
  return convertCurrencyBig(new Big(expense.eur_amount), BASE_CURRENCY, displayCurrency)
    .round(getCurrencyPrecision(displayCurrency))
    .toNumber();
}

/** Keep decimal precision for both totals and later operations such as monthly averaging. */
export function sumExpensesInCurrencyBig(
  expenses: readonly ExpenseAmounts[],
  displayCurrency: CurrencyCode,
): Big {
  let nativeAmount = new Big(0);
  let foreignEur = new Big(0);
  for (const expense of expenses) {
    if (expense.currency === displayCurrency) nativeAmount = nativeAmount.plus(expense.amount);
    else foreignEur = foreignEur.plus(expense.eur_amount);
  }
  return foreignEur.eq(0)
    ? nativeAmount
    : nativeAmount.plus(convertCurrencyBig(foreignEur, BASE_CURRENCY, displayCurrency));
}

/** Add native amounts exactly; convert the foreign EUR subtotal once and round the final total. */
export function sumExpensesInCurrency(
  expenses: readonly ExpenseAmounts[],
  displayCurrency: CurrencyCode,
): number {
  return sumExpensesInCurrencyBig(expenses, displayCurrency)
    .round(getCurrencyPrecision(displayCurrency))
    .toNumber();
}
