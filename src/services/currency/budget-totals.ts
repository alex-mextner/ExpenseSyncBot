/** Shared budget totals use original display amounts and one final conversion boundary. */
import Big from 'big.js';
import { type CurrencyCode, getCurrencyPrecision } from '../../config/constants';
import type { Budget, Expense } from '../../database/types';
import { convertCurrencyBig } from './converter';
import { sumExpensesInCurrency } from './totals';

export type BudgetExpense = Pick<Expense, 'category' | 'amount' | 'currency' | 'eur_amount'>;
export type BudgetLimit = Pick<Budget, 'category' | 'limit_amount' | 'currency'>;

/** Totals cover only the listed budget categories, in the group's display currency. */
export function buildBudgetTotals(
  expenses: readonly BudgetExpense[],
  budgets: readonly BudgetLimit[],
  displayCurrency: CurrencyCode,
): { totalSpentDisplay: number; totalBudgetDisplay: number; percentage: number } {
  const categories = new Set(budgets.map((budget) => budget.category));
  const totalSpentDisplay = sumExpensesInCurrency(
    expenses.filter((expense) => categories.has(expense.category)),
    displayCurrency,
  );
  // Convert limits directly, then round the decimal sum once in the display currency.
  const totalBudgetDisplay = budgets
    .reduce(
      (total, budget) =>
        total.plus(
          convertCurrencyBig(new Big(budget.limit_amount), budget.currency, displayCurrency),
        ),
      new Big(0),
    )
    .round(getCurrencyPrecision(displayCurrency))
    .toNumber();
  // Guard on display value: if all budgets have limit_amount=0, totalBudgetDisplay is 0 → return 0% not NaN
  const percentage =
    totalBudgetDisplay > 0 ? Math.round((totalSpentDisplay / totalBudgetDisplay) * 100) : 0;
  return { totalSpentDisplay, totalBudgetDisplay, percentage };
}
