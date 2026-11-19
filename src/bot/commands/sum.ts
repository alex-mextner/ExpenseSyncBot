/** /sum command — current-month spending, historical comparisons and scoped budget progress. */
import Big from 'big.js';
import { endOfMonth, format, startOfMonth } from 'date-fns';
import { InlineKeyboard } from 'gramio';
import { getCategoryEmoji } from '../../config/category-emojis';
import { BASE_CURRENCY, type CurrencyCode, getCurrencyPrecision } from '../../config/constants';
import { database } from '../../database';
import { computeBudgetProgress } from '../../database/repositories/budget.repository';
import type { Expense, Group } from '../../database/types';
import { spendingAnalytics } from '../../services/analytics/spending-analytics';
import type { CategoryTaAnalysis } from '../../services/analytics/ta/analyzer';
import type { TechnicalAnalysis } from '../../services/analytics/types';
import { sendMessage } from '../../services/bank/telegram-sender';
import {
  type BudgetExpense,
  type BudgetLimit,
  buildBudgetTotals,
} from '../../services/currency/budget-totals';
import { convertCurrency, formatAmount } from '../../services/currency/converter';
import { sumExpensesInCurrency, sumExpensesInCurrencyBig } from '../../services/currency/totals';
import { googleConn } from '../../services/google/sheets';
import { truncateForTelegram } from '../../utils/html';
import { createLogger } from '../../utils/logger.ts';
import { buildMiniAppUrl } from '../../utils/miniapp-url';
import { silentSyncBudgets } from '../services/budget-sync';
import type { Ctx } from '../types';
import { maybeSmartAdvice } from './ask';

const logger = createLogger('sum');

type SumExpense = Pick<Expense, 'date' | 'category' | 'amount' | 'currency' | 'eur_amount'>;

interface CategoryDifference {
  category: string;
  diff: number;
  percent: number;
}

/** Keep the exact mean for comparisons; monetary rendering rounds separately. */
function averageMonthlySpending(
  expenses: readonly SumExpense[],
  monthsCount: number,
  displayCurrency: CurrencyCode,
): Big {
  if (monthsCount === 0) return new Big(0);
  return sumExpensesInCurrencyBig(expenses, displayCurrency).div(monthsCount);
}

/** Average spend over complete past months with recorded expenses (0 when there are none). */
function computeMonthlyAverage(
  pastExpenses: SumExpense[],
  displayCurrency: CurrencyCode,
): { monthsCount: number; averagePerMonth: Big } {
  const monthsCount = new Set(pastExpenses.map((expense) => expense.date.substring(0, 7))).size;
  return {
    monthsCount,
    averagePerMonth: averageMonthlySpending(pastExpenses, monthsCount, displayCurrency),
  };
}

function expensesByCategory(expenses: SumExpense[]): Map<string, SumExpense[]> {
  const grouped = new Map<string, SumExpense[]>();
  for (const expense of expenses) {
    const categoryExpenses = grouped.get(expense.category) ?? [];
    categoryExpenses.push(expense);
    grouped.set(expense.category, categoryExpenses);
  }
  return grouped;
}

/** Number of distinct months in which each category has spending. */
function countMonthsPerCategory(expenses: SumExpense[]): Map<string, number> {
  const months = new Map<string, Set<string>>();
  for (const expense of expenses) {
    const set = months.get(expense.category) ?? new Set<string>();
    set.add(expense.date.substring(0, 7));
    months.set(expense.category, set);
  }
  return new Map([...months].map(([category, set]) => [category, set.size]));
}

/**
 * Current-month total vs. the category's average over the months it appeared in,
 * sorted by absolute percent difference. Categories without history are skipped.
 */
function computeCategoryDifferences(
  currentExpenses: SumExpense[],
  pastExpenses: SumExpense[],
  displayCurrency: CurrencyCode,
): CategoryDifference[] {
  const currentByCategory = expensesByCategory(currentExpenses);
  const pastByCategory = expensesByCategory(pastExpenses);
  const monthsPerCategory = countMonthsPerCategory(pastExpenses);

  const differences: CategoryDifference[] = [];
  const precision = getCurrencyPrecision(displayCurrency);
  for (const [category, categoryExpenses] of currentByCategory) {
    const currentTotal = sumExpensesInCurrencyBig(categoryExpenses, displayCurrency);
    const avgForCategory = averageMonthlySpending(
      pastByCategory.get(category) ?? [],
      monthsPerCategory.get(category) ?? 0,
      displayCurrency,
    );

    if (avgForCategory.gt(0)) {
      differences.push({
        category,
        diff: currentTotal.round(precision).minus(avgForCategory.round(precision)).toNumber(),
        percent: currentTotal.minus(avgForCategory).div(avgForCategory).times(100).toNumber(),
      });
    }
  }

  differences.sort((a, b) => Math.abs(b.percent) - Math.abs(a.percent));
  return differences;
}

function renderAverageComparison(
  averagePerMonth: Big,
  currentMonthTotal: Big,
  displayCurrency: CurrencyCode,
): string {
  const precision = getCurrencyPrecision(displayCurrency);
  const displayedAverage = averagePerMonth.round(precision);
  const difference = currentMonthTotal.round(precision).minus(displayedAverage).toNumber();
  const rawDifference = currentMonthTotal.minus(averagePerMonth);
  const percentDifference = averagePerMonth.gt(0)
    ? rawDifference.div(averagePerMonth).times(100).toNumber()
    : 0;

  let text = `📈 Средняя: ${formatAmount(displayedAverage.toNumber(), displayCurrency)}\n`;
  if (rawDifference.eq(0)) {
    text += `📊 Разница: точно в среднем\n`;
  } else if (difference === 0) {
    const sign = percentDifference > 0 ? '+' : '';
    text += `📊 Разница: ${formatAmount(0, displayCurrency)} после округления (${sign}${percentDifference.toFixed(1)}%)\n`;
  } else if (difference > 0) {
    text += `📊 Разница: +${formatAmount(difference, displayCurrency)} (+${percentDifference.toFixed(1)}%)\n`;
  } else {
    text += `📊 Разница: ${formatAmount(difference, displayCurrency)} (${percentDifference.toFixed(1)}%)\n`;
  }
  return `${text}Проценты рассчитаны до округления сумм.\n`;
}

/** Up to 3 categories as bullet lines; sign is the sign prefix for positive diffs ('+' or ''). */
function renderCategoryDeltaLines(
  entries: CategoryDifference[],
  positiveSign: string,
  displayCurrency: CurrencyCode,
): string {
  if (entries.length === 0) return `  • Нет категорий\n`;
  let text = '';
  for (const { category, diff, percent } of entries.slice(0, 3)) {
    const amount =
      diff === 0
        ? `${formatAmount(0, displayCurrency)} после округления`
        : `${positiveSign}${formatAmount(diff, displayCurrency)}`;
    text += `  • ${category}: ${amount} (${positiveSign}${percent.toFixed(1)}%)\n`;
  }
  return text;
}

/** Top categories above/below their own average (±5% dead zone). */
function renderCategoryDifferences(
  categoryDifferences: CategoryDifference[],
  displayCurrency: CurrencyCode,
): string {
  if (categoryDifferences.length === 0) return '';

  const above = categoryDifferences.filter((c) => c.percent > 5);
  // Sort by percent ascending (most negative first)
  const below = categoryDifferences
    .filter((c) => c.percent < -5)
    .sort((a, b) => a.percent - b.percent);

  let text = `\n🔥 Больше среднего:\n`;
  text += renderCategoryDeltaLines(above, '+', displayCurrency);
  text += `\n❄️ Меньше среднего:\n`;
  text += renderCategoryDeltaLines(below, '', displayCurrency);
  return text;
}

function describeTrendSignals(cat: CategoryTaAnalysis): string[] {
  const signals: string[] = [];
  if (cat.anomaly.isAnomaly) signals.push('⚠️ необычный расход');
  if (cat.trend.direction === 'rising' && cat.trend.confidence >= 0.6) signals.push('↑ растут');
  else if (cat.trend.direction === 'falling' && cat.trend.confidence >= 0.6)
    signals.push('↓ снижаются');
  if (cat.trend.macd.crossover === 'bullish') signals.push('📈 начали расти');
  else if (cat.trend.macd.crossover === 'bearish') signals.push('📉 пошли на спад');
  if (cat.volatility.donchian.isBreakoutHigh) signals.push('🚨 рекорд');
  return signals;
}

/**
 * Trend summary for top spending categories — cap at 10 entries so the
 * message still fits Telegram's 4096-char limit alongside budget info. Per
 * the N+2 rule, only emit "и ещё N..." when N ≥ 3.
 */
function renderTrendSummary(analysis: TechnicalAnalysis, displayCurrency: CurrencyCode): string {
  const taLines: string[] = [];
  for (const cat of analysis.categories) {
    const signals = describeTrendSignals(cat);
    if (signals.length === 0) continue;
    const forecast = convertCurrency(cat.forecasts.ensemble, BASE_CURRENCY, displayCurrency);
    const emoji = getCategoryEmoji(cat.category);
    taLines.push(
      `  ${emoji} ${cat.category}: ${signals.join(', ')} (прогноз ${formatAmount(forecast, displayCurrency)})`,
    );
  }
  if (taLines.length === 0) return '';

  const MAX_TA_LINES = 10;
  const hidden = taLines.length - MAX_TA_LINES;
  const visibleLines = hidden >= 3 ? taLines.slice(0, MAX_TA_LINES) : taLines;
  let text = `\n📈 Тренды:\n${visibleLines.join('\n')}\n`;
  if (hidden >= 3) {
    text += `  … и ещё ${hidden}\n`;
  }
  return text;
}

function logCurrentMonthExpenses(currentMonthExpenses: Expense[]): void {
  logger.info(`[SUM] Current month expenses: ${currentMonthExpenses.length}`);
  logger.info(`[SUM] Current month expenses details:`);
  currentMonthExpenses.forEach((exp) => {
    logger.info(
      `  - ${exp.date}: ${exp.amount} ${exp.currency} = ${exp.eur_amount} EUR (${exp.category})`,
    );
  });
}

/**
 * /sum and /total command handler - show current month expenses summary
 */
export async function handleSumCommand(ctx: Ctx['Command'], group: Group): Promise<void> {
  void ctx;
  // Silent sync budgets from Google Sheets
  if (group.google_refresh_token) {
    const syncedCount = await silentSyncBudgets(googleConn(group), group.id);
    if (syncedCount > 0) {
      await sendMessage(`🔄 Синхронизировано записей бюджета: ${syncedCount}`);
    }
  }

  // Get current month boundaries
  const now = new Date();
  const currentMonthStart = format(startOfMonth(now), 'yyyy-MM-dd');
  const currentMonthEnd = format(endOfMonth(now), 'yyyy-MM-dd');

  // Read the complete history so current-month totals and past-month comparisons cannot truncate.
  const allExpenses = database.expenses.findByGroupId(group.id, -1);

  logger.info(`[SUM] Group ${group.id}: Total expenses: ${allExpenses.length}`);
  logger.info(`[SUM] Date range: ${currentMonthStart} to ${currentMonthEnd}`);

  if (allExpenses.length === 0) {
    await sendMessage('📊 Пока нет расходов');
    return;
  }

  const currentMonthExpenses = allExpenses.filter(
    (expense) => expense.date >= currentMonthStart && expense.date <= currentMonthEnd,
  );
  logCurrentMonthExpenses(currentMonthExpenses);

  if (currentMonthExpenses.length === 0) {
    await sendMessage(`📊 В ${format(now, 'LLLL yyyy')} пока нет расходов`);
    return;
  }

  const displayCurrency = group.default_currency;
  const currentMonthTotal = sumExpensesInCurrencyBig(currentMonthExpenses, displayCurrency);
  const currentMonthTotalDisplay = currentMonthTotal
    .round(getCurrencyPrecision(displayCurrency))
    .toNumber();
  logger.info(`[SUM] Current month total: ${currentMonthTotalDisplay} ${displayCurrency}`);

  // Compare all complete past months on the same native/foreign basis as the current total.
  const pastExpenses = allExpenses.filter((exp) => exp.date < currentMonthStart);
  const { monthsCount, averagePerMonth } = computeMonthlyAverage(pastExpenses, displayCurrency);

  let message = `📊 Расходы за ${format(now, 'LLLL yyyy')}\n\n`;
  message += `💰 Всего: ${formatAmount(currentMonthTotalDisplay, displayCurrency)}\n`;

  if (monthsCount > 0) {
    message += renderAverageComparison(averagePerMonth, currentMonthTotal, displayCurrency);
  }

  message += renderCategoryDifferences(
    computeCategoryDifferences(currentMonthExpenses, pastExpenses, displayCurrency),
    displayCurrency,
  );

  const snapshot = spendingAnalytics.getFinancialSnapshot(group.id);
  if (snapshot.technicalAnalysis && snapshot.technicalAnalysis.categories.length > 0) {
    message += renderTrendSummary(snapshot.technicalAnalysis, displayCurrency);
  }

  // Add budget information
  await addBudgetInfo(message, group, currentMonthExpenses);

  // Maybe send daily advice (20% probability)
  await maybeSmartAdvice(group.id);
}

/**
 * Add budget information to /sum output
 */
async function addBudgetInfo(
  baseMessage: string,
  group: {
    id: number;
    telegram_group_id: number;
    google_refresh_token: string | null;
    spreadsheet_id: string | null;
    default_currency: import('../../config/constants').CurrencyCode;
  },
  currentMonthExpenses: readonly BudgetExpense[],
): Promise<void> {
  const now = new Date();
  const currentMonth = format(now, 'yyyy-MM');

  const miniAppUrl = buildMiniAppUrl('dashboard', group.telegram_group_id);
  const keyboard = miniAppUrl ? new InlineKeyboard().url('📊 Дашборд', miniAppUrl) : undefined;

  // Get budgets for current month
  const budgets = database.budgets.getAllBudgetsForMonth(group.id, currentMonth);

  if (budgets.length === 0) {
    // No budgets set - just send base message
    await sendMessage(truncateForTelegram(baseMessage), keyboard ? { reply_markup: keyboard } : {});
    return;
  }

  // Retain original amounts so each category can be totaled in its budget currency.
  const categoryExpenses = new Map<string, BudgetExpense[]>();
  for (const expense of currentMonthExpenses) {
    const expenses = categoryExpenses.get(expense.category) ?? [];
    expenses.push(expense);
    categoryExpenses.set(expense.category, expenses);
  }

  const budgetProgress = budgets.map((budget) =>
    buildBudgetProgressEntry(categoryExpenses.get(budget.category) ?? [], budget),
  );

  // Calculate totals in group's display currency
  const {
    totalSpentDisplay,
    totalBudgetDisplay,
    percentage: totalPercentage,
  } = buildBudgetTotals(currentMonthExpenses, budgets, group.default_currency);

  // Sort by percentage descending
  budgetProgress.sort((a, b) => b.percentage - a.percentage);

  // Build budget section
  let budgetMessage = `\n\n💰 Бюджет:\n`;
  budgetMessage += budgets.some((budget) => budget.limit_amount > 0)
    ? `По активным бюджетам: ${formatAmount(totalSpentDisplay, group.default_currency)} / ${formatAmount(totalBudgetDisplay, group.default_currency)} (${totalPercentage}%)\n\n`
    : 'Активные бюджеты не установлены.\n\n';
  const disabledCategories = new Set(
    budgets.filter((budget) => budget.limit_amount <= 0).map((budget) => budget.category),
  );
  if (disabledCategories.size > 0) {
    const disabledSpent = sumExpensesInCurrency(
      currentMonthExpenses.filter((expense) => disabledCategories.has(expense.category)),
      group.default_currency,
    );
    budgetMessage += `Расходы в отключённых категориях: ${formatAmount(disabledSpent, group.default_currency, true)}\n\n`;
  }

  // Show only exceeded and warning categories
  const importantCategories = budgetProgress.filter((bp) => bp.is_exceeded || bp.is_warning);

  if (importantCategories.length > 0) {
    for (const bp of importantCategories) {
      const emoji = getCategoryEmoji(bp.category);
      const status = bp.is_exceeded ? '🔴' : '⚠️';
      budgetMessage += `${status} ${emoji} ${bp.category}: ${formatAmount(bp.spentInCurrency, bp.currency)} / ${formatAmount(bp.limit, bp.currency)} (${bp.percentage}%)\n`;
    }
  }

  // Add hint to view full budget
  if (budgets.length > importantCategories.length) {
    budgetMessage += `\nℹ️ Используй /budget для полного отчета`;
  }

  await sendMessage(
    truncateForTelegram(baseMessage + budgetMessage),
    keyboard ? { reply_markup: keyboard } : {},
  );
}

/**
 * Compute progress for a single budget entry.
 * Preserve native category amounts and convert only foreign spending from its stored EUR value.
 */
export function buildBudgetProgressEntry(
  categoryExpenses: readonly Pick<Expense, 'amount' | 'currency' | 'eur_amount'>[],
  budget: BudgetLimit,
): {
  category: string;
  spentInCurrency: number;
  limit: number;
  currency: CurrencyCode;
  percentage: number;
  is_exceeded: boolean;
  is_warning: boolean;
} {
  const currency = budget.currency;
  const spentInCurrency = sumExpensesInCurrency(categoryExpenses, currency);
  const progress = computeBudgetProgress(budget, spentInCurrency);
  return {
    category: budget.category,
    spentInCurrency,
    limit: budget.limit_amount,
    currency,
    percentage: progress.percentage,
    is_exceeded: budget.limit_amount > 0 && progress.is_exceeded,
    is_warning: budget.limit_amount > 0 && progress.is_warning,
  };
}
