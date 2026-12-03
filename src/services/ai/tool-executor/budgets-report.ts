/**
 * get_budgets tool: per-category budget progress, burn rate / projection for the current month,
 * and the listed-budget total. The report text is the only place the model reads budget progress from, so
 * the wording and the arithmetic are pinned by tool-executor.get-budgets-report.test.ts.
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
): string {
  const { currency } = budget;
  if (budget.limit_amount > 0 && burnRate?.forecast_available) {
    const projectedDisplay = formatAmount(burnRate.projected_total, currency, true);
    const burnDisplay = formatAmount(burnRate.daily_burn_rate, currency, true);
    return ` | burn: ${burnDisplay}/day, projected: ${projectedDisplay}, runway: ${formatRunway(burnRate.runway_days)}`;
  }
  // Missing or activity-gated analytics cannot be replaced with an ungated linear forecast.
  const dailyBurn = spentInCurrency / clock.daysElapsed;
  const reason =
    budget.limit_amount <= 0
      ? 'budget disabled'
      : (burnRate?.forecast_unavailable_reason?.replaceAll('_', ' ') ?? 'insufficient data');
  return ` | burn: ${formatAmount(dailyBurn, currency, true)}/day, forecast unavailable: ${reason}`;
}

function budgetLine(
  budget: Budget,
  spentInCurrency: number,
  clock: MonthClock,
  burnRate: BurnRate | undefined,
): string {
  const progress = computeBudgetProgress(budget, spentInCurrency);
  const status =
    budget.limit_amount <= 0
      ? 'DISABLED'
      : progress.is_exceeded
        ? 'EXCEEDED'
        : progress.is_warning
          ? 'WARNING'
          : 'OK';
  const remaining = new Big(budget.limit_amount).minus(spentInCurrency).toNumber();
  const details =
    ` | remaining: ${formatAmount(remaining, budget.currency, true)}` +
    (clock.tracksPace ? burnDetails(budget, spentInCurrency, clock, burnRate) : '');
  return `${budget.category}: ${formatAmount(spentInCurrency, budget.currency, true)}/${formatAmount(budget.limit_amount, budget.currency, true)} (${progress.percentage}%) [${status}]${details}`;
}

/** Single-month view: total spent vs. total limit of the listed budgets, in the group currency. */
function grandTotalLine(
  spentDisplay: number,
  limitDisplay: number,
  displayCurrency: CurrencyCode,
  clock: MonthClock,
  projectedDisplay: number | null,
  includeForecast: boolean,
): string {
  const percentage = limitDisplay > 0 ? Math.round((spentDisplay / limitDisplay) * 100) : 0;
  const line = `Total for listed budgets: ${formatAmount(spentDisplay, displayCurrency, true)}/${formatAmount(limitDisplay, displayCurrency, true)} (${percentage}%)`;
  if (!clock.tracksPace) return line;

  const dailyBurn = spentDisplay / clock.daysElapsed;
  const forecast = includeForecast ? `, ${formatForecast(projectedDisplay, displayCurrency)}` : '';
  return `${line} | burn: ${formatAmount(dailyBurn, displayCurrency, true)}/day${forecast}, ${clock.daysRemaining}d left`;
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
  const hasDisabledBudgets = activeBudgets.length !== budgets.length;
  let limitDisplay = new Big(0);
  let projectedDisplay: Big | null = activeBudgets.length > 0 ? new Big(0) : null;
  for (const budget of budgets) {
    const spentInCurrency = sumExpensesInCurrency(
      groupedExpenses.get(budget.category) ?? [],
      budget.currency,
    );
    const burnRate = burnRates.get(budget.category);
    lines.push(budgetLine(budget, spentInCurrency, clock, burnRate));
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
    limitDisplay = limitDisplay.plus(
      convertCurrencyBig(new Big(budget.limit_amount), budget.currency, displayCurrency),
    );
  }

  if (!isBatch) {
    lines.push(
      '',
      grandTotalLine(
        sumExpensesInCurrency(expenses, displayCurrency),
        limitDisplay.round(getCurrencyPrecision(displayCurrency)).toNumber(),
        displayCurrency,
        clock,
        projectedDisplay?.round(getCurrencyPrecision(displayCurrency)).toNumber() ?? null,
        !hasDisabledBudgets,
      ),
    );
    if (clock.tracksPace && hasDisabledBudgets) {
      lines.push(
        activeBudgets.length === 0
          ? 'Forecast unavailable: no active budgets'
          : `Forecast for active listed budgets (${activeBudgets.map((budget) => budget.category).join(', ')}): ${formatForecast(projectedDisplay?.round(getCurrencyPrecision(displayCurrency)).toNumber() ?? null, displayCurrency)}`,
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
  }

  return { success: true, output: allLines.join('\n') };
}
