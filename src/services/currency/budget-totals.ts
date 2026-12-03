/** Shared budget totals use original display amounts and one final conversion boundary. */
import Big from 'big.js';
import { type CurrencyCode, getCurrencyPrecision } from '../../config/constants';
import type { Budget, Expense } from '../../database/types';
import { convertCurrencyBig } from './converter';
import { sumExpensesInCurrency } from './totals';

export type BudgetExpense = Pick<Expense, 'category' | 'amount' | 'currency' | 'eur_amount'>;
export type BudgetLimit = Pick<Budget, 'category' | 'limit_amount' | 'currency'>;

/** Utilization covers only categories with a positive active limit, in the display currency. */
export function buildBudgetTotals(
  expenses: readonly BudgetExpense[],
  budgets: readonly BudgetLimit[],
  displayCurrency: CurrencyCode,
): { totalSpentDisplay: number; totalBudgetDisplay: number; percentage: number } {
  const activeBudgets = budgets.filter((budget) => budget.limit_amount > 0);
  const categories = new Set(activeBudgets.map((budget) => budget.category));
  const totalSpentDisplay = sumExpensesInCurrency(
    expenses.filter((expense) => categories.has(expense.category)),
    displayCurrency,
  );
  // Convert limits directly, then round the decimal sum once in the display currency.
  const totalBudgetDisplay = activeBudgets
    .reduce(
      (total, budget) =>
        total.plus(
          convertCurrencyBig(new Big(budget.limit_amount), budget.currency, displayCurrency),
        ),
      new Big(0),
    )
    .round(getCurrencyPrecision(displayCurrency))
    .toNumber();
  // No active display limit means no utilization, including limits rounded down to zero.
  const percentage =
    totalBudgetDisplay > 0
      ? new Big(totalSpentDisplay).div(totalBudgetDisplay).times(100).round(0).toNumber()
      : 0;
  return { totalSpentDisplay, totalBudgetDisplay, percentage };
}
