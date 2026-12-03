/**
 * get_budgets tool: per-category budget progress, burn rate / projection for the current month,
 * and active-limit utilization. Disabled-category spending stays separate from active totals.
 * Full-month recorded facts remain visible when future dates prevent a comparable pace or forecast.
 */
import Big from 'big.js';
import { endOfMonth, format, getDaysInMonth } from 'date-fns';
import { BASE_CURRENCY, type CurrencyCode, getCurrencyPrecision } from '../../../config/constants';
import { database } from '../../../database';
import { computeBudgetProgress } from '../../../database/repositories/budget.repository';
import type { Budget, Expense } from '../../../database/types';
import { normalizeArrayParam } from '../../../utils/period';
import { spendingAnalytics } from '../../analytics/spending-analytics';
import type { BudgetBurnRate } from '../../analytics/types';
import { buildBudgetTotals } from '../../currency/budget-totals';
import { convertCurrencyBig, formatAmount } from '../../currency/converter';
import { sumExpensesInCurrency } from '../../currency/totals';
import type { AgentContext, ToolResult } from '../types';
import { filterByCategories } from './category-filter';

/** Supported projection and observed pace in the budget currency. */
type BurnRate = Pick<
  BudgetBurnRate,
  | 'projected_total'
  | 'daily_burn_rate'
  | 'forecast_available'
  | 'forecast_unavailable_reason'
  | 'runway_days'
>;

/** Calendar facts about one requested month, relative to "now". */
interface MonthClock {
  daysInMonth: number;
  daysElapsed: number;
  daysRemaining: number;
  asOfDate: string;
  /** True when burn rate / projection figures are meaningful (current month, at least one day). */
  tracksPace: boolean;
}

/** A runway at or above this many days means "the budget will not run out". */
const UNLIMITED_RUNWAY_DAYS = 999;

function monthClock(month: string, monthDate: Date, now: Date): MonthClock {
  const isCurrentMonth = format(now, 'yyyy-MM') === month;
  const daysInMonth = getDaysInMonth(monthDate);
  const daysElapsed = isCurrentMonth ? now.getDate() : daysInMonth;
  return {
    daysInMonth,
    daysElapsed,
    daysRemaining: isCurrentMonth ? daysInMonth - daysElapsed : 0,
    asOfDate: format(now, 'yyyy-MM-dd'),
    tracksPace: isCurrentMonth && daysElapsed > 0,
  };
}

/** EMA-based burn rates for the current month (avoids a naive linear projection). */
function loadBurnRates(groupId: number): Map<string, BurnRate> {
  const burnRates = new Map<string, BurnRate>();
  for (const br of spendingAnalytics.getFinancialSnapshot(groupId).burnRates) {
    burnRates.set(br.category, br);
  }
  return burnRates;
}

function formatRunway(runwayDays: number): string {
  return runwayDays >= UNLIMITED_RUNWAY_DAYS ? '∞' : `${Math.round(runwayDays)}d`;
}

function expensesByCategory(expenses: Expense[]): Map<string, Expense[]> {
  const grouped = new Map<string, Expense[]>();
  for (const expense of expenses) {
    const items = grouped.get(expense.category) ?? [];
    items.push(expense);
    grouped.set(expense.category, items);
  }
  return grouped;
}

/** Burn / projected / runway suffix for one budget line of the current month. */
function burnDetails(
  budget: Budget,
  spentInCurrency: number,
  clock: MonthClock,
  burnRate: BurnRate | undefined,
  hasFutureDated: boolean,
): string {
  // Analytics stops at today; the report retains every recorded row in the requested month.
  if (hasFutureDated) return ' | forecast unavailable: future-dated recorded spending';
  const { currency } = budget;
  if (burnRate?.forecast_available) {
    const projectedDisplay = formatAmount(burnRate.projected_total, currency, true);
    const burnDisplay = formatAmount(burnRate.daily_burn_rate, currency, true);
    return ` | burn: ${burnDisplay}/day, projected: ${projectedDisplay}, runway: ${formatRunway(burnRate.runway_days)}`;
  }
  // Missing or activity-gated analytics cannot be replaced with an ungated linear forecast.
  const dailyBurn = spentInCurrency / clock.daysElapsed;
  const reason = burnRate?.forecast_unavailable_reason?.replaceAll('_', ' ') ?? 'insufficient data';
  return ` | burn: ${formatAmount(dailyBurn, currency, true)}/day, forecast unavailable: ${reason}`;
}

function budgetLine(
  budget: Budget,
  spentInCurrency: number,
  clock: MonthClock,
  burnRate: BurnRate | undefined,
  hasFutureDated: boolean,
): string {
  if (budget.limit_amount <= 0) {
    return `${budget.category}: recorded spending: ${formatAmount(spentInCurrency, budget.currency, true)} [DISABLED] | no active limit`;
  }
  const progress = computeBudgetProgress(budget, spentInCurrency);
  const status = progress.is_exceeded ? 'EXCEEDED' : progress.is_warning ? 'WARNING' : 'OK';
  const remaining = new Big(budget.limit_amount).minus(spentInCurrency).toNumber();
  const details =
    ` | remaining: ${formatAmount(remaining, budget.currency, true)}` +
    (clock.tracksPace ? burnDetails(budget, spentInCurrency, clock, burnRate, hasFutureDated) : '');
  return `${budget.category}: ${formatAmount(spentInCurrency, budget.currency, true)}/${formatAmount(budget.limit_amount, budget.currency, true)} (${progress.percentage}%) [${status}]${details}`;
}

/** Single-month utilization compares only spending and limits of active listed categories. */
function grandTotalLine(
  totals: ReturnType<typeof buildBudgetTotals>,
  displayCurrency: CurrencyCode,
  clock: MonthClock,
  projectedDisplay: number | null,
  scope: { hasDisabledBudgets: boolean; hasFutureDated: boolean },
): string {
  const { totalSpentDisplay, totalBudgetDisplay, percentage } = totals;
  const label = scope.hasDisabledBudgets
    ? 'Total for active listed budgets'
    : 'Total for listed budgets';
  const line = `${label}: ${formatAmount(totalSpentDisplay, displayCurrency, true)}/${formatAmount(totalBudgetDisplay, displayCurrency, true)} (${percentage}%)`;
  if (!clock.tracksPace) return line;
  if (scope.hasFutureDated) return `${line} | forecast unavailable: future-dated recorded spending`;

  const dailyBurn = totalSpentDisplay / clock.daysElapsed;
  return `${line} | burn: ${formatAmount(dailyBurn, displayCurrency, true)}/day, ${formatForecast(projectedDisplay, displayCurrency)}, ${clock.daysRemaining}d left`;
}

function formatForecast(projected: number | null, currency: CurrencyCode): string {
  return projected === null
    ? 'forecast unavailable: insufficient data'
    : `projected: ${formatAmount(projected, currency, true)}`;
}

/** Lines for one month; only the listed budget categories contribute to these totals. */
function renderMonth(
  month: string,
  budgets: Budget[],
  expenses: Expense[],
  clock: MonthClock,
  burnRates: Map<string, BurnRate>,
  isBatch: boolean,
  displayCurrency: CurrencyCode,
): string[] {
  const groupedExpenses = expensesByCategory(expenses);
  const lines = isBatch
    ? [`=== ${month} ===`]
    : [`Budgets for ${month} (day ${clock.daysElapsed}/${clock.daysInMonth}):`, ''];

  const activeBudgets = budgets.filter((budget) => budget.limit_amount > 0);
  const activeCategories = new Set(activeBudgets.map((budget) => budget.category));
  const hasDisabledBudgets = activeBudgets.length !== budgets.length;
  const hasFutureDated =
    clock.tracksPace &&
    expenses.some(
      (expense) => activeCategories.has(expense.category) && expense.date > clock.asOfDate,
    );
  let projectedDisplay: Big | null =
    activeBudgets.length > 0 && !hasFutureDated ? new Big(0) : null;
  for (const budget of budgets) {
    const categoryExpenses = groupedExpenses.get(budget.category) ?? [];
    const spentInCurrency = sumExpensesInCurrency(categoryExpenses, budget.currency);
    const burnRate = burnRates.get(budget.category);
    const categoryHasFutureDated =
      clock.tracksPace && categoryExpenses.some((expense) => expense.date > clock.asOfDate);
    lines.push(budgetLine(budget, spentInCurrency, clock, burnRate, categoryHasFutureDated));
    if (budget.limit_amount > 0) {
      projectedDisplay =
        projectedDisplay !== null && burnRate?.forecast_available
          ? projectedDisplay.plus(
              convertCurrencyBig(
                new Big(burnRate.projected_total),
                budget.currency,
                displayCurrency,
              ),
            )
          : null;
    }
  }

  if (!isBatch) {
    lines.push('');
    if (activeBudgets.length > 0) {
      lines.push(
        grandTotalLine(
          buildBudgetTotals(expenses, budgets, displayCurrency),
          displayCurrency,
          clock,
          projectedDisplay?.round(getCurrencyPrecision(displayCurrency)).toNumber() ?? null,
          { hasDisabledBudgets, hasFutureDated },
        ),
      );
    } else if (clock.tracksPace) {
      lines.push('Forecast unavailable: no active budgets');
    }
    if (hasDisabledBudgets) {
      const disabledExpenses = expenses.filter(
        (expense) => !activeCategories.has(expense.category),
      );
      lines.push(
        `Recorded spending in disabled budget categories: ${formatAmount(sumExpensesInCurrency(disabledExpenses, displayCurrency), displayCurrency, true)}`,
        `Total recorded spending for all listed categories: ${formatAmount(sumExpensesInCurrency(expenses, displayCurrency), displayCurrency, true)}`,
      );
    }
  }
  lines.push('');
  return lines;
}

function noBudgetsLines(month: string, isBatch: boolean): string[] {
  return isBatch ? [`=== ${month} ===`, 'No budgets set.', ''] : [`No budgets set for ${month}.`];
}

export async function executeGetBudgets(
  input: Record<string, unknown>,
  ctx: AgentContext,
): Promise<ToolResult> {
  const now = new Date();
  const nowMonth = format(now, 'yyyy-MM');
  const months = normalizeArrayParam(input['month'], nowMonth);
  const categories = normalizeArrayParam(input['category']);
  const isBatch = months.length > 1;

  const group = database.groups.findById(ctx.groupId);
  const displayCurrency = (group?.default_currency ?? BASE_CURRENCY) as CurrencyCode;
  const burnRates = months.includes(nowMonth) ? loadBurnRates(ctx.groupId) : new Map();

  const allLines: string[] = [];
  const allBudgetedExpenses: Expense[] = [];
  const allActiveExpenses: Expense[] = [];
  const allDisabledExpenses: Expense[] = [];
  let hasDisabledBudgets = false;

  for (const month of months) {
    const budgets = filterByCategories(
      database.budgets.getAllBudgetsForMonth(ctx.groupId, month),
      categories,
    );
    if (budgets.length === 0) {
      allLines.push(...noBudgetsLines(month, isBatch));
      continue;
    }

    const monthDate = new Date(`${month}-01`);
    const monthEnd = format(endOfMonth(monthDate), 'yyyy-MM-dd');
    const categoriesInReport = new Set(budgets.map((budget) => budget.category));
    const expenses = database.expenses
      .findByDateRange(ctx.groupId, `${month}-01`, monthEnd, -1)
      .filter((expense) => categoriesInReport.has(expense.category));
    allBudgetedExpenses.push(...expenses);
    if (isBatch) {
      const activeCategories = new Set(
        budgets.filter((budget) => budget.limit_amount > 0).map((budget) => budget.category),
      );
      hasDisabledBudgets ||= activeCategories.size !== budgets.length;
      for (const expense of expenses) {
        (activeCategories.has(expense.category) ? allActiveExpenses : allDisabledExpenses).push(
          expense,
        );
      }
    }

    const clock = monthClock(month, monthDate, now);
    allLines.push(
      ...renderMonth(month, budgets, expenses, clock, burnRates, isBatch, displayCurrency),
    );
  }

  // The batch total has the same category scope as its constituent month reports.
  if (isBatch && allBudgetedExpenses.length > 0) {
    const totalDisplay = sumExpensesInCurrency(allBudgetedExpenses, displayCurrency);
    allLines.push(`=== Total for listed budgets (${months.length} months) ===`);
    allLines.push(`${formatAmount(totalDisplay, displayCurrency, true)}`);
    if (hasDisabledBudgets) {
      allLines.push(
        `Active budget spending: ${formatAmount(sumExpensesInCurrency(allActiveExpenses, displayCurrency), displayCurrency, true)}`,
        `Disabled budget category spending: ${formatAmount(sumExpensesInCurrency(allDisabledExpenses, displayCurrency), displayCurrency, true)}`,
      );
    }
  }

  return { success: true, output: allLines.join('\n') };
}
