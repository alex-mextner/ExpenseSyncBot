/**
 * get_expenses tool: resolves the requested periods and renders either a per-category summary
 * (summary_only) or a paginated detail listing. Both outputs carry the authoritative total for the
 * whole filtered set so the model never has to add up rows itself.
 */
import {
  BASE_CURRENCY,
  type CurrencyCode,
  getCurrencyPrecision,
  isSupportedCurrency,
  SUPPORTED_CURRENCIES,
} from '../../../config/constants';
import { database } from '../../../database';
import type { Expense } from '../../../database/types';
import { createLogger } from '../../../utils/logger.ts';
import { normalizeArrayParam, resolvePeriodDates } from '../../../utils/period';
import { formatReceiptCommentForTelegram } from '../../../utils/receipt-display';
import { formatAmount } from '../../currency/converter';
import { sumExpensesInCurrency } from '../../currency/totals';
import {
  computeExpenseStats,
  type ExpenseStats,
  formatStats,
  formatStatsDiff,
  formatStatsTrend,
  type TrendEntry,
} from '../stats';
import type { AgentContext, FinancialSourceFact, ToolResult } from '../types';
import { filterByCategories } from './category-filter';

const logger = createLogger('tool-executor');

interface PeriodData {
  label: string;
  startDate: string;
  endDate: string;
  expenses: Expense[];
}

interface CategoryTotals {
  expenses: Expense[];
  count: number;
  eur_total: number;
  amounts: Record<string, number>;
}

export async function executeGetExpenses(
  input: Record<string, unknown>,
  ctx: AgentContext,
): Promise<ToolResult> {
  const periods = normalizeArrayParam(input['period'], 'current_month');
  const categories = normalizeArrayParam(input['category']);
  // Whole numbers only: the schema says number, and a model may send 1.5.
  const pageSize = Math.floor(Math.min(Math.max((input['page_size'] as number) || 100, 1), 500));
  const page = Math.floor(Math.max((input['page'] as number) || 1, 1));
  const summaryOnly = (input['summary_only'] as boolean) || false;

  const group = database.groups.findById(ctx.groupId);
  // Totals come in the requested currency when asked (one call instead of a `calculate` per
  // category), otherwise in the group's default currency. null/blank means "not given".
  const requestedCurrency = String(input['currency'] ?? '')
    .trim()
    .toUpperCase();
  let displayCurrency: CurrencyCode = group?.default_currency ?? BASE_CURRENCY;
  if (requestedCurrency) {
    if (!isSupportedCurrency(requestedCurrency)) {
      return {
        success: false,
        error: `Unknown currency: "${requestedCurrency.slice(0, 32)}". Supported: ${SUPPORTED_CURRENCIES.join(', ')}`,
      };
    }
    displayCurrency = requestedCurrency;
  }

  // Resolve all periods and fetch expenses
  const periodData: PeriodData[] = [];

  for (const period of periods) {
    const { startDate, endDate } = resolvePeriodDates(period);
    const expenses = filterByCategories(
      database.expenses.findByDateRange(ctx.groupId, startDate, endDate, -1),
      categories,
    );

    periodData.push({ label: period, startDate, endDate, expenses });
  }

  const isBatch = periods.length > 1;
  const allExpenses = periodData.flatMap((p) => p.expenses);

  if (summaryOnly) {
    return buildSummaryOutput(periodData, allExpenses, displayCurrency, isBatch, categories);
  }

  return buildDetailOutput(
    periodData,
    allExpenses,
    displayCurrency,
    group?.default_currency ?? BASE_CURRENCY,
    isBatch,
    page,
    pageSize,
    categories,
  );
}

function aggregateByCategory(expenses: Expense[]): Record<string, CategoryTotals> {
  const totals: Record<string, CategoryTotals> = {};
  for (const e of expenses) {
    const existing = totals[e.category];
    const cat = existing ?? { expenses: [], count: 0, eur_total: 0, amounts: {} };
    totals[e.category] = cat;
    cat.count++;
    cat.expenses.push(e);
    cat.eur_total += e.eur_amount;
    cat.amounts[e.currency] = (cat.amounts[e.currency] || 0) + e.amount;
  }
  return totals;
}

/** Numeric authority comes from computed fields, never category names or comments. */
function sourceFact(
  value: number,
  currency: CurrencyCode,
  role: FinancialSourceFact['role'],
  periods: readonly string[],
  row: string | undefined,
  categories: readonly string[],
  record?: { id: number; date: string },
): FinancialSourceFact {
  return {
    value: value.toFixed(getCurrencyPrecision(currency)),
    currency,
    role,
    categories,
    periods,
    ...(row === undefined ? {} : { row }),
    ...(record ? { recordId: record.id, recordDate: record.date } : {}),
  };
}

function statsFacts(
  stats: ExpenseStats,
  currency: CurrencyCode,
  periods: readonly string[],
  categories: readonly string[],
  totalRole: 'total' | 'copy' = 'total',
): FinancialSourceFact[] {
  const rows = formatStats(stats, currency).split('\n');
  const amounts = [
    ['total', stats.total],
    ['avg', stats.avg],
    ['median', stats.median],
    ['min', stats.min?.amount],
    ['max', stats.max?.amount],
  ] as const;
  return amounts.flatMap(([label, amount]) =>
    amount === undefined
      ? []
      : [
          sourceFact(
            amount,
            currency,
            label === 'total' ? totalRole : 'copy',
            periods,
            rows.find((row) => row.startsWith(`${label}:`)),
            categories,
          ),
        ],
  );
}

function monthOrdinal(date: string): number {
  const month = /^(\d{4})-(0[1-9]|1[0-2])(?:-|$)/.exec(date);
  if (!month) throw new RangeError('Expense period has an unsupported month');
  return Number(month[1]) * 12 + Number(month[2]) - 1;
}

function periodMonths(periodData: PeriodData[]): string[] {
  const months = new Set<string>();
  for (const period of periodData) {
    const start = monthOrdinal(period.startDate);
    const end = monthOrdinal(period.endDate);
    if (start > end) throw new RangeError('Expense period starts after its end');
    // Numeric ordinals stay finite when the next ISO year needs an expanded representation.
    for (let ordinal = start; ordinal <= end; ordinal++) {
      const year = Math.floor(ordinal / 12)
        .toString()
        .padStart(4, '0');
      const month = ((ordinal % 12) + 1).toString().padStart(2, '0');
      months.add(`${year}-${month}`);
    }
  }
  return [...months];
}

/** One period of the summary: header, total, per-category lines (largest first) and stats. */
function renderPeriodSummary(
  pd: PeriodData,
  displayCurrency: CurrencyCode,
  isBatch: boolean,
  facts: FinancialSourceFact[],
  categories: readonly string[],
): { lines: string[]; stats: ExpenseStats } {
  const lines: string[] = [];
  if (isBatch) lines.push(`=== ${pd.label} ===`);
  lines.push(`Period: ${pd.startDate} to ${pd.endDate}`);

  if (pd.expenses.length === 0) {
    lines.push('No expenses', '');
    return { lines, stats: { count: 0, total: 0, avg: 0, median: 0, min: null, max: null } };
  }

  const totals = aggregateByCategory(pd.expenses);
  const totalDisplay = sumExpensesInCurrency(pd.expenses, displayCurrency);
  const totalRow = `Total: ${formatAmount(totalDisplay, displayCurrency, true)}`;
  lines.push(totalRow, '');
  const periods = periodMonths([pd]);
  facts.push(sourceFact(totalDisplay, displayCurrency, 'total', periods, totalRow, categories));

  const sorted = Object.entries(totals)
    .map(([category, data]) => ({
      category,
      data,
      displayTotal: sumExpensesInCurrency(data.expenses, displayCurrency),
    }))
    .sort((a, b) => b.displayTotal - a.displayTotal);
  for (const { category: cat, data, displayTotal } of sorted) {
    const amountParts = Object.entries(data.amounts)
      .map(([c, a]) => formatAmount(a, c as CurrencyCode, true))
      .join(', ');
    const row = `${cat}: ${formatAmount(displayTotal, displayCurrency, true)} (${data.count} ops) [${amountParts}]`;
    lines.push(row);
    facts.push(sourceFact(displayTotal, displayCurrency, 'spent', periods, row, [cat]));
    for (const [currency, amount] of Object.entries(data.amounts))
      facts.push(sourceFact(amount, currency as CurrencyCode, 'copy', periods, row, [cat]));
  }

  const stats = computeExpenseStats(pd.expenses, displayCurrency);
  facts.push(...statsFacts(stats, displayCurrency, periods, categories));
  lines.push('', `=== Stats${isBatch ? ` (${pd.label})` : ''} ===`);
  lines.push(formatStats(stats, displayCurrency));
  lines.push('');
  return { lines, stats };
}

/** Diff for exactly two periods, trend for three or more, nothing otherwise. */
function renderPeriodComparison(
  periodData: PeriodData[],
  perPeriodStats: ExpenseStats[],
  displayCurrency: CurrencyCode,
): string[] {
  if (periodData.length >= 3) {
    const entries: TrendEntry[] = [];
    for (let i = 0; i < periodData.length; i++) {
      const pd = periodData[i];
      const stats = perPeriodStats[i];
      if (pd && stats) entries.push({ label: pd.label, stats });
    }
    return [formatStatsTrend(entries, displayCurrency)];
  }

  const [first, second] = periodData;
  const [firstStats, secondStats] = perPeriodStats;
  if (periodData.length !== 2 || !first || !second || !firstStats || !secondStats) return [];
  return [
    formatStatsDiff(
      firstStats,
      secondStats,
      first.label,
      second.label,
      displayCurrency,
      first.expenses,
      second.expenses,
    ),
  ];
}

/** Batch-only tail: overall total and stats, then the diff / trend across periods. */
function renderBatchOverall(
  periodData: PeriodData[],
  perPeriodStats: ExpenseStats[],
  allExpenses: Expense[],
  displayCurrency: CurrencyCode,
  facts: FinancialSourceFact[],
  categories: readonly string[],
): string[] {
  const overallStats = computeExpenseStats(allExpenses, displayCurrency);
  const overallDisplay = sumExpensesInCurrency(allExpenses, displayCurrency);
  facts.push(...statsFacts(overallStats, displayCurrency, periodMonths(periodData), categories));
  return [
    '=== Overall ===',
    `Total: ${formatAmount(overallDisplay, displayCurrency, true)}`,
    formatStats(overallStats, displayCurrency),
    '',
    ...renderPeriodComparison(periodData, perPeriodStats, displayCurrency),
  ];
}

function buildSummaryOutput(
  periodData: PeriodData[],
  allExpenses: Expense[],
  displayCurrency: CurrencyCode,
  isBatch: boolean,
  categories: readonly string[],
): ToolResult {
  const lines: string[] = [];
  const perPeriodStats: ExpenseStats[] = [];
  const facts: FinancialSourceFact[] = [];

  for (const pd of periodData) {
    const section = renderPeriodSummary(pd, displayCurrency, isBatch, facts, categories);
    lines.push(...section.lines);
    perPeriodStats.push(section.stats);
  }

  if (isBatch && allExpenses.length > 0) {
    lines.push(
      ...renderBatchOverall(
        periodData,
        perPeriodStats,
        allExpenses,
        displayCurrency,
        facts,
        categories,
      ),
    );
  }

  const output = lines.join('\n');
  logger.info(
    `[TOOL] get_expenses summary output (${allExpenses.length} expenses, ${periodData.length} periods)`,
  );
  return { success: true, output, financialFacts: facts };
}

function buildDetailOutput(
  periodData: PeriodData[],
  allExpenses: Expense[],
  displayCurrency: CurrencyCode,
  defaultCurrency: CurrencyCode,
  isBatch: boolean,
  page: number,
  pageSize: number,
  categories: readonly string[],
): ToolResult {
  // Sort all expenses by date desc
  allExpenses.sort((a, b) => b.date.localeCompare(a.date));

  const totalPages = Math.max(1, Math.ceil(allExpenses.length / pageSize));
  const offset = (page - 1) * pageSize;
  const pageItems = allExpenses.slice(offset, offset + pageSize);

  const totalDisplay = sumExpensesInCurrency(allExpenses, displayCurrency);
  // A requested currency other than the group's also gets the total in the group currency, so
  // the model never has to convert the authoritative total itself.
  const totalInDefault =
    displayCurrency === defaultCurrency
      ? ''
      : ` (= ${formatAmount(sumExpensesInCurrency(allExpenses, defaultCurrency), defaultCurrency, true)})`;

  const firstPeriod = periodData[0];
  const lastPeriod = periodData[periodData.length - 1];
  const dateRange =
    isBatch && firstPeriod && lastPeriod
      ? `${firstPeriod.startDate} to ${lastPeriod.endDate}`
      : `${firstPeriod?.startDate ?? '?'} to ${firstPeriod?.endDate ?? '?'}`;

  // Stage QA 2026-10-15: a model summed page 1 of 8 and called it the total. Every page says what
  // it shows, the total for the whole filtered set (authoritative), and how to get the rest.
  const lines = [
    `Period: ${dateRange}`,
    pageItems.length > 0
      ? `Showing ${offset + 1}–${offset + pageItems.length} of ${allExpenses.length} expenses (page ${page} of ${totalPages})`
      : `Showing none of ${allExpenses.length} expenses (page ${page} of ${totalPages})`,
    `Total for all ${allExpenses.length} expenses: ${formatAmount(totalDisplay, displayCurrency, true)}${totalInDefault}`,
  ];
  if (page < totalPages) {
    lines.push(
      `More pages: ${page + 1}–${totalPages} are not shown. For totals use the "Total for all" line above (or get_expenses with summary_only: true) — never add up the rows of one page as the total. For the individual rows call get_expenses again with page=${page + 1} … page=${totalPages} with page_size=${pageSize} and the same filters.`,
    );
  }
  lines.push('');

  // Stats for ALL expenses (not just page)
  const allStats = computeExpenseStats(allExpenses, displayCurrency);
  const periods = periodMonths(periodData);
  const facts: FinancialSourceFact[] = [
    sourceFact(totalDisplay, displayCurrency, 'total', periods, lines[2], categories),
    ...statsFacts(allStats, displayCurrency, periods, categories),
  ];
  if (displayCurrency !== defaultCurrency)
    facts.push(
      sourceFact(
        sumExpensesInCurrency(allExpenses, defaultCurrency),
        defaultCurrency,
        'total',
        periods,
        lines[2],
        categories,
      ),
    );
  lines.push('=== Stats (all) ===');
  lines.push(formatStats(allStats, displayCurrency));
  lines.push('');

  // Stats for current page
  if (totalPages > 1) {
    const pageStats = computeExpenseStats(pageItems, displayCurrency);
    facts.push(...statsFacts(pageStats, displayCurrency, periods, categories, 'copy'));
    lines.push('=== Stats (this page only, not the total) ===');
    lines.push(formatStats(pageStats, displayCurrency));
    lines.push('');
  }

  for (const e of pageItems) {
    const displayComment = formatReceiptCommentForTelegram(e.comment).trim() || '(no comment)';
    const row = `[id:${e.id}] ${e.date} | ${e.category} | ${formatAmount(e.amount, e.currency, true)} (EUR ${formatAmount(e.eur_amount, BASE_CURRENCY, true)}) | ${displayComment}`;
    lines.push(row);
    const scope = [e.date.slice(0, 7)];
    facts.push(sourceFact(e.amount, e.currency, 'record', scope, row, [e.category], e));
    facts.push(sourceFact(e.eur_amount, BASE_CURRENCY, 'record', scope, row, [e.category], e));
  }

  const output = lines.join('\n');
  logger.info(
    `[TOOL] get_expenses detail output (page ${page}/${totalPages}, ${allExpenses.length} total)`,
  );
  return { success: true, output, financialFacts: facts };
}
