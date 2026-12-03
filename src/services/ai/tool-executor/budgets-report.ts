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
import { sumExpensesInCurrency, sumExpensesInCurrencyBig } from '../../currency/totals';
import type { AgentContext, FinancialSourceFact, ToolResult } from '../types';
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

/** Numeric authority is collected where each displayed field is produced, never from labels. */
type ReportField = Pick<FinancialSourceFact, 'value' | 'currency' | 'role'>;
interface ReportScope {
  facts: FinancialSourceFact[];
  categories: readonly string[];
  periods: readonly string[];
}

function moneyField(
  value: number,
  currency: CurrencyCode,
  role: FinancialSourceFact['role'],
): ReportField {
  // Match formatAmount(..., true), including the currency's displayed precision.
  return { value: value.toFixed(getCurrencyPrecision(currency)), currency, role };
}

function recordFacts(line: string, scope: ReportScope, fields: ReportField[]): string {
  scope.facts.push(
    ...fields.map((field) => ({
      ...field,
      categories: scope.categories,
      periods: scope.periods,
      row: line,
    })),
  );
  return line;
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
  fields: ReportField[],
): string {
  // Analytics stops at today; the report retains every recorded row in the requested month.
  if (hasFutureDated) return ' | forecast unavailable: future-dated recorded spending';
  const { currency } = budget;
  if (burnRate?.forecast_available) {
    const projectedDisplay = formatAmount(burnRate.projected_total, currency, true);
    const burnDisplay = formatAmount(burnRate.daily_burn_rate, currency, true);
    fields.push(
      moneyField(burnRate.daily_burn_rate, currency, 'burn'),
      moneyField(burnRate.projected_total, currency, 'projected'),
    );
    if (burnRate.runway_days < UNLIMITED_RUNWAY_DAYS) {
      fields.push({
        value: String(Math.round(burnRate.runway_days)),
        currency: 'days',
        role: 'runway',
      });
    }
    return ` | burn: ${burnDisplay}/day, projected: ${projectedDisplay}, runway: ${formatRunway(burnRate.runway_days)}`;
  }
  // Missing or activity-gated analytics cannot be replaced with an ungated linear forecast.
  const dailyBurn = spentInCurrency / clock.daysElapsed;
  fields.push(moneyField(dailyBurn, currency, 'burn'));
  const reason = burnRate?.forecast_unavailable_reason?.replaceAll('_', ' ') ?? 'insufficient data';
  return ` | burn: ${formatAmount(dailyBurn, currency, true)}/day, forecast unavailable: ${reason}`;
}

function budgetLine(
  budget: Budget,
  spentInCurrency: number,
  clock: MonthClock,
  burnRate: BurnRate | undefined,
  hasFutureDated: boolean,
  scope: ReportScope,
): string {
  if (budget.limit_amount <= 0) {
    return recordFacts(
      `${budget.category}: recorded spending: ${formatAmount(spentInCurrency, budget.currency, true)} [DISABLED] | no active limit`,
      scope,
      [moneyField(spentInCurrency, budget.currency, 'spent')],
    );
  }
  const progress = computeBudgetProgress(budget, spentInCurrency);
  const status = progress.is_exceeded ? 'EXCEEDED' : progress.is_warning ? 'WARNING' : 'OK';
  const remaining = new Big(budget.limit_amount).minus(spentInCurrency).toNumber();
  const fields: ReportField[] = [
    moneyField(spentInCurrency, budget.currency, 'spent'),
    moneyField(budget.limit_amount, budget.currency, 'limit'),
    { value: String(progress.percentage), currency: '%', role: 'percentage' },
    moneyField(remaining, budget.currency, 'remaining'),
  ];
  const details =
    ` | remaining: ${formatAmount(remaining, budget.currency, true)}` +
    (clock.tracksPace
      ? burnDetails(budget, spentInCurrency, clock, burnRate, hasFutureDated, fields)
      : '');
  return recordFacts(
    `${budget.category}: ${formatAmount(spentInCurrency, budget.currency, true)}/${formatAmount(budget.limit_amount, budget.currency, true)} (${progress.percentage}%) [${status}]${details}`,
    scope,
    fields,
  );
}

/** Single-month utilization compares only spending and limits of active listed categories. */
function grandTotalLine(
  totals: ReturnType<typeof buildBudgetTotals>,
  displayCurrency: CurrencyCode,
  clock: MonthClock,
  projectedDisplay: number | null,
  scope: { hasDisabledBudgets: boolean; hasFutureDated: boolean },
  reportScope: ReportScope,
): string {
  const { totalSpentDisplay, totalBudgetDisplay, percentage } = totals;
  const label = scope.hasDisabledBudgets
    ? 'Total for active listed budgets'
    : 'Total for listed budgets';
  const line = `${label}: ${formatAmount(totalSpentDisplay, displayCurrency, true)}/${formatAmount(totalBudgetDisplay, displayCurrency, true)} (${percentage}%)`;
  const fields: ReportField[] = [
    moneyField(totalSpentDisplay, displayCurrency, 'total'),
    moneyField(totalBudgetDisplay, displayCurrency, 'limit'),
    { value: String(percentage), currency: '%', role: 'percentage' },
  ];
  if (!clock.tracksPace) return recordFacts(line, reportScope, fields);
  if (scope.hasFutureDated) {
    return recordFacts(
      `${line} | forecast unavailable: future-dated recorded spending`,
      reportScope,
      fields,
    );
  }

  const dailyBurn = totalSpentDisplay / clock.daysElapsed;
  fields.push(moneyField(dailyBurn, displayCurrency, 'burn'), {
    value: String(clock.daysRemaining),
    currency: 'days',
    role: 'copy',
  });
  if (projectedDisplay !== null)
    fields.push(moneyField(projectedDisplay, displayCurrency, 'projected'));
  return recordFacts(
    `${line} | burn: ${formatAmount(dailyBurn, displayCurrency, true)}/day, ${formatForecast(projectedDisplay, displayCurrency)}, ${clock.daysRemaining}d left`,
    reportScope,
    fields,
  );
}

function formatForecast(projected: number | null, currency: CurrencyCode): string {
  return projected === null
    ? 'forecast unavailable: insufficient data'
    : `projected: ${formatAmount(projected, currency, true)}`;
}

/** Add one active category's supported projection without changing its recorded native baseline. */
function addCategoryProjection(
  projectedDisplay: Big | null,
  budget: Budget,
  categoryExpenses: Expense[],
  spentInCurrency: number,
  burnRate: BurnRate | undefined,
  displayCurrency: CurrencyCode,
): Big | null {
  if (!(budget.limit_amount > 0)) return projectedDisplay;
  if (projectedDisplay === null || !burnRate?.forecast_available) return null;
  // Recorded spending keeps its native baseline; only future spending crosses this FX boundary.
  const futureSpending = new Big(burnRate.projected_total).minus(spentInCurrency);
  return projectedDisplay
    .plus(sumExpensesInCurrencyBig(categoryExpenses, displayCurrency))
    .plus(
      convertCurrencyBig(
        futureSpending.gt(0) ? futureSpending : new Big(0),
        budget.currency,
        displayCurrency,
      ),
    );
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
  facts: FinancialSourceFact[],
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
    lines.push(
      budgetLine(budget, spentInCurrency, clock, burnRate, categoryHasFutureDated, {
        facts,
        categories: [budget.category],
        periods: [month],
      }),
    );
    projectedDisplay = addCategoryProjection(
      projectedDisplay,
      budget,
      categoryExpenses,
      spentInCurrency,
      burnRate,
      displayCurrency,
    );
  }

  if (isBatch) {
    lines.push('');
    return lines;
  }
  lines.push('');
  if (activeBudgets.length > 0) {
    lines.push(
      grandTotalLine(
        buildBudgetTotals(expenses, budgets, displayCurrency),
        displayCurrency,
        clock,
        projectedDisplay?.round(getCurrencyPrecision(displayCurrency)).toNumber() ?? null,
        { hasDisabledBudgets, hasFutureDated },
        { facts, categories: [...activeCategories], periods: [month] },
      ),
    );
  } else if (clock.tracksPace) {
    lines.push('Forecast unavailable: no active budgets');
  }
  if (hasDisabledBudgets) {
    const disabledExpenses = expenses.filter((expense) => !activeCategories.has(expense.category));
    const disabledSpent = sumExpensesInCurrency(disabledExpenses, displayCurrency);
    const listedSpent = sumExpensesInCurrency(expenses, displayCurrency);
    lines.push(
      recordFacts(
        `Recorded spending in disabled budget categories: ${formatAmount(disabledSpent, displayCurrency, true)}`,
        {
          facts,
          categories: budgets
            .filter((budget) => budget.limit_amount <= 0)
            .map((budget) => budget.category),
          periods: [month],
        },
        [moneyField(disabledSpent, displayCurrency, 'total')],
      ),
      recordFacts(
        `Total recorded spending for all listed categories: ${formatAmount(listedSpent, displayCurrency, true)}`,
        { facts, categories: budgets.map((budget) => budget.category), periods: [month] },
        [moneyField(listedSpent, displayCurrency, 'total')],
      ),
    );
  }
  lines.push('');
  return lines;
}

function noBudgetsLines(month: string, isBatch: boolean): string[] {
  return isBatch ? [`=== ${month} ===`, 'No budgets set.', ''] : [`No budgets set for ${month}.`];
}

/** Accumulate the exact category and expense scope of each month in a batch report. */
interface BatchBudgetScope {
  categories: Set<string>;
  activeCategories: Set<string>;
  disabledCategories: Set<string>;
  activeExpenses: Expense[];
  disabledExpenses: Expense[];
  hasDisabledBudgets: boolean;
}

function collectBatchMonth(budgets: Budget[], expenses: Expense[], scope: BatchBudgetScope): void {
  for (const budget of budgets) {
    scope.categories.add(budget.category);
    (budget.limit_amount > 0 ? scope.activeCategories : scope.disabledCategories).add(
      budget.category,
    );
  }
  const activeCategories = new Set(
    budgets.filter((budget) => budget.limit_amount > 0).map((budget) => budget.category),
  );
  scope.hasDisabledBudgets ||= activeCategories.size !== budgets.length;
  for (const expense of expenses) {
    (activeCategories.has(expense.category) ? scope.activeExpenses : scope.disabledExpenses).push(
      expense,
    );
  }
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
  const financialFacts: FinancialSourceFact[] = [];
  const allBudgetedExpenses: Expense[] = [];
  const batch: BatchBudgetScope = {
    categories: new Set(),
    activeCategories: new Set(),
    disabledCategories: new Set(),
    activeExpenses: [],
    disabledExpenses: [],
    hasDisabledBudgets: false,
  };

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
    if (isBatch) collectBatchMonth(budgets, expenses, batch);

    const clock = monthClock(month, monthDate, now);
    allLines.push(
      ...renderMonth(
        month,
        budgets,
        expenses,
        clock,
        burnRates,
        isBatch,
        displayCurrency,
        financialFacts,
      ),
    );
  }

  // The batch total has the same category scope as its constituent month reports.
  if (isBatch && allBudgetedExpenses.length > 0) {
    const totalDisplay = sumExpensesInCurrency(allBudgetedExpenses, displayCurrency);
    allLines.push(`=== Total for listed budgets (${months.length} months) ===`);
    allLines.push(
      recordFacts(
        formatAmount(totalDisplay, displayCurrency, true),
        { facts: financialFacts, categories: [...batch.categories], periods: months },
        [moneyField(totalDisplay, displayCurrency, 'total')],
      ),
    );
    if (batch.hasDisabledBudgets) {
      const activeSpent = sumExpensesInCurrency(batch.activeExpenses, displayCurrency);
      const disabledSpent = sumExpensesInCurrency(batch.disabledExpenses, displayCurrency);
      allLines.push(
        recordFacts(
          `Active budget spending: ${formatAmount(activeSpent, displayCurrency, true)}`,
          { facts: financialFacts, categories: [...batch.activeCategories], periods: months },
          [moneyField(activeSpent, displayCurrency, 'total')],
        ),
        recordFacts(
          `Disabled budget category spending: ${formatAmount(disabledSpent, displayCurrency, true)}`,
          { facts: financialFacts, categories: [...batch.disabledCategories], periods: months },
          [moneyField(disabledSpent, displayCurrency, 'total')],
        ),
      );
    }
  }

  return { success: true, output: allLines.join('\n'), financialFacts };
}
