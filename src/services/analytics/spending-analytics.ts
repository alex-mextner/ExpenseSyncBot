/** Spending analytics — computes financial snapshots with trends, anomalies, and budget burn rates */
import Big from 'big.js';
import { format, getDaysInMonth, startOfMonth, subDays, subMonths } from 'date-fns';
import { BASE_CURRENCY, type CurrencyCode, getCurrencyPrecision } from '../../config/constants';
import { database } from '../../database';
import type { Budget } from '../../database/types';
import { normalizeCategoryName } from '../../utils/fuzzy-search';
import { convertCurrency, convertCurrencyBig } from '../currency/converter';
import { sumExpensesInCurrency, sumExpensesInCurrencyBig } from '../currency/totals';
import {
  buildCategoryProfiles,
  buildIntervalProfiles,
  forecastHistoryUnavailableReason,
  forecastUnavailableReason,
  passesActivityGate,
  projectCategory,
} from './forecast-core';
import type { CategoryTaAnalysis } from './ta/analyzer';
import { analyzeCategory } from './ta/analyzer';
import { categoryCorrelation } from './ta/pattern';
import type { CorrelationResult } from './ta/types';
import type {
  AdviceDisplayAmounts,
  BudgetBurnRate,
  BudgetUtilization,
  CategoryAnomaly,
  CategoryChange,
  CategoryProfile,
  CategoryProjection,
  CategoryTotal,
  DayOfWeekPattern,
  FinancialSnapshot,
  IntervalProfile,
  MonthlyProjection,
  SpendingStreak,
  SpendingTrend,
  SpendingVelocity,
  TechnicalAnalysis,
} from './types';

// Re-export pure functions for tests and backwards compatibility
export { buildCategoryProfiles, buildIntervalProfiles, passesActivityGate, projectCategory };

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Number of historical months to look back for category profiles */
const HISTORY_MONTHS = 6;

/** Percent change from previous to current; a new (previously zero) spend counts as +100%. */
function percentChange(current: number, previous: number): number {
  if (previous > 0) return ((current - previous) / previous) * 100;
  return current > 0 ? 100 : 0;
}

function trendDirection(changePercent: number): SpendingTrend['direction'] {
  if (Math.abs(changePercent) <= 5) return 'stable';
  return changePercent > 0 ? 'up' : 'down';
}

/** Sums per-category totals of the current and previous week; rows of other periods are ignored. */
function splitWeekRows(rows: { period: string; category: string; total: number }[]): {
  currentByCategory: Record<string, number>;
  previousByCategory: Record<string, number>;
  currentTotal: number;
  previousTotal: number;
} {
  const currentByCategory: Record<string, number> = {};
  const previousByCategory: Record<string, number> = {};
  let currentTotal = 0;
  let previousTotal = 0;

  for (const row of rows) {
    if (row.period === 'current_week') {
      currentByCategory[row.category] = (currentByCategory[row.category] || 0) + row.total;
      currentTotal += row.total;
    } else if (row.period === 'previous_week') {
      previousByCategory[row.category] = (previousByCategory[row.category] || 0) + row.total;
      previousTotal += row.total;
    }
  }

  return { currentByCategory, previousByCategory, currentTotal, previousTotal };
}

/** Total spend and number of months with data per category over the history window. */
function sumHistoryByCategory(
  historyRows: { category: string; monthly_total: number }[],
): Record<string, { total: number; months: number }> {
  const categoryHistory: Record<string, { total: number; months: number }> = {};
  for (const row of historyRows) {
    const entry = categoryHistory[row.category] ?? { total: 0, months: 0 };
    entry.total += row.monthly_total;
    entry.months += 1;
    categoryHistory[row.category] = entry;
  }
  return categoryHistory;
}

function classifyAnomalySeverity(deviationRatio: number): CategoryAnomaly['severity'] {
  if (deviationRatio >= 2.5) return 'extreme';
  if (deviationRatio >= 1.5) return 'significant';
  return 'mild';
}

/** Confidence in a projection grows with the number of elapsed days. */
function projectionConfidence(daysElapsed: number): MonthlyProjection['confidence'] {
  if (daysElapsed < 7) return 'low';
  if (daysElapsed >= 20) return 'high';
  return 'medium';
}

/**
 * Aggregate profile across all categories for the overall projection:
 * summed EMA / tx rate, EMA-weighted CV (real value instead of a hardcoded 0.5).
 */
function buildOverallProfile(
  categoryProfiles: Map<string, CategoryProfile>,
): CategoryProfile | null {
  const profileValues = [...categoryProfiles.values()];
  const aggregateEma = profileValues.reduce((s, p) => s + p.ema, 0);

  const totalEma = aggregateEma || 1;
  const weightedCv = profileValues.reduce((s, p) => s + p.cv * (p.ema / totalEma), 0);

  if (categoryProfiles.size === 0) return null;
  return {
    ema: aggregateEma,
    cv: Math.round(weightedCv * 1000) / 1000,
    monthsOfData: Math.max(...profileValues.map((p) => p.monthsOfData)),
    avgTxPerMonth: profileValues.reduce((s, p) => s + p.avgTxPerMonth, 0),
    zeroMonthRatio: 0,
  };
}

/** Projects one category's month-end total and compares it with its budget (converted to EUR). */
function projectOneCategory(
  cat: CategoryTotal,
  budget: { limit: number; currency: string } | undefined,
  daysElapsed: number,
  daysInMonth: number,
  history: {
    profile: CategoryProfile | null;
    lastTxDay: number | undefined;
    intervalProfile: IntervalProfile | undefined;
  },
): CategoryProjection | null {
  if (
    forecastUnavailableReason(
      cat.tx_count,
      daysElapsed,
      daysInMonth,
      history.profile,
      history.intervalProfile,
    )
  ) {
    return null;
  }
  const daysSinceLastTx =
    history.lastTxDay !== undefined ? daysElapsed - history.lastTxDay : undefined;
  const projected = projectCategory(
    cat.total,
    daysElapsed,
    daysInMonth,
    history.profile,
    daysSinceLastTx,
    history.intervalProfile,
  );

  let budgetLimitEur: number | null = null;
  let willExceed = false;
  if (budget && budget.limit > 0) {
    budgetLimitEur = convertCurrency(budget.limit, budget.currency as CurrencyCode, BASE_CURRENCY);
    willExceed = projected > budgetLimitEur;
  }

  return {
    category: cat.category,
    current: Math.round(cat.total * 100) / 100,
    projected: Math.round(projected * 100) / 100,
    budget_limit: budgetLimitEur !== null ? Math.round(budgetLimitEur * 100) / 100 : null,
    will_exceed: willExceed,
  };
}

/**
 * Walks backwards from today while consecutive days stay on the same side of the
 * overall daily average. A day without expenses breaks the streak.
 */
function measureCurrentStreak(
  dailyMap: Record<string, number>,
  today: string,
  overallDailyAvg: number,
): { streakDays: number; streakSum: number; streakType: SpendingStreak['streak_type'] } {
  let streakDays = 0;
  let streakSum = 0;
  let streakType: SpendingStreak['streak_type'] = 'no_spending';
  let currentDate = new Date(today);

  for (let i = 0; i < 30; i++) {
    const dayTotal = dailyMap[format(currentDate, 'yyyy-MM-dd')];
    if (dayTotal === undefined) break;

    const isAbove = dayTotal > overallDailyAvg;
    if (streakDays === 0) {
      // First day - determine streak type
      streakType = isAbove ? 'above_average' : 'below_average';
    } else if ((streakType === 'above_average') !== isAbove) {
      break;
    }

    streakDays++;
    streakSum += dayTotal;
    currentDate = subDays(currentDate, 1);
  }

  return { streakDays, streakSum, streakType };
}

/** Calendar position of "today" within the month being analysed. */
interface MonthProgress {
  dayOfMonth: number;
  daysInMonth: number;
  daysElapsed: number;
  daysRemaining: number;
}

/** Per-category inputs for one budget's burn-rate computation (amounts in EUR). */
interface CategorySpendInputs {
  spent: number;
  txCount: number;
  profileEur: CategoryProfile | null;
  lastTxDay: number | undefined;
  intervalProfile: IntervalProfile | undefined;
}

/**
 * Status cascade, top-down: exceeded > critical > warning > on_track.
 *
 * Dynamic warning threshold: volatile categories need higher projection before warning
 * CV=0 → 85%, CV=0.5 → 90%, CV≥1.0 → 95%
 *
 * If historical norm (EMA) exceeds budget, projection-based alerts are meaningless —
 * the category chronically overspends, so every projection > budget is expected, not a signal.
 * Only factual exceedance (spent >= budget) should trigger alerts in this case.
 */
function classifyBurnStatus(
  spent: number,
  limit: number,
  projectedTotal: number,
  profile: CategoryProfile | null,
  cv: number,
): BudgetBurnRate['status'] {
  const warningThreshold = 0.85 + 0.1 * Math.min(1, cv);
  const normExceedsBudget = profile && profile.ema > limit;

  if (spent >= limit) return 'exceeded';
  if (!normExceedsBudget && projectedTotal > limit) return 'critical';
  if (!normExceedsBudget && projectedTotal > limit * warningThreshold) return 'warning';
  return 'on_track';
}

function computeBudgetBurnRate(
  budget: Budget,
  month: MonthProgress,
  inputs: CategorySpendInputs,
): BudgetBurnRate {
  const { dayOfMonth, daysInMonth, daysElapsed, daysRemaining } = month;
  const { spent, txCount, profileEur, lastTxDay, intervalProfile } = inputs;
  const currency = budget.currency as CurrencyCode;

  const precision = getCurrencyPrecision(currency);
  const dailyBurnRate = daysElapsed > 0 ? new Big(spent).div(daysElapsed) : new Big(0);

  // Historical profiles are in EUR: all monetary inputs must match native current spending.
  const convertHistory = (value: number) =>
    convertCurrencyBig(new Big(value), BASE_CURRENCY, currency).toNumber();
  const profile: CategoryProfile | null = profileEur
    ? {
        ...profileEur,
        ema: convertHistory(profileEur.ema),
        ...(profileEur.monthlyTotals
          ? { monthlyTotals: profileEur.monthlyTotals.map(convertHistory) }
          : {}),
      }
    : null;
  const nativeInterval = intervalProfile
    ? { ...intervalProfile, avgAmount: convertHistory(intervalProfile.avgAmount) }
    : undefined;
  const unavailableReason = forecastUnavailableReason(
    txCount,
    daysElapsed,
    daysInMonth,
    profile,
    nativeInterval,
  );
  const forecastAvailable = unavailableReason === undefined;
  const daysSinceLastTx = lastTxDay !== undefined ? dayOfMonth - lastTxDay : undefined;
  const projectedTotal = forecastAvailable
    ? projectCategory(
        spent,
        daysElapsed,
        daysInMonth,
        profile,
        daysSinceLastTx,
        nativeInterval,
        precision,
      )
    : spent;

  const projectedOvershoot = new Big(projectedTotal).minus(budget.limit_amount);
  // Divide once so a repeating daily rate cannot move runway below a rounding boundary.
  const runwayDays = dailyBurnRate.gt(0)
    ? new Big(budget.limit_amount).minus(spent).times(daysElapsed).div(spent).round(1).toNumber()
    : 999;

  return {
    category: budget.category,
    budget_limit: budget.limit_amount,
    spent,
    currency,
    days_elapsed: daysElapsed,
    days_remaining: daysRemaining,
    daily_burn_rate: dailyBurnRate.round(precision).toNumber(),
    projected_total: new Big(projectedTotal).round(precision).toNumber(),
    projected_overshoot: projectedOvershoot.round(precision).toNumber(),
    forecast_available: forecastAvailable,
    ...(unavailableReason ? { forecast_unavailable_reason: unavailableReason } : {}),
    runway_days: runwayDays,
    status: classifyBurnStatus(
      spent,
      budget.limit_amount,
      projectedTotal,
      profile,
      profileEur?.cv ?? 0,
    ),
  };
}

/**
 * SpendingAnalytics - computes financial metrics from expense data
 * All methods are synchronous (bun:sqlite is synchronous)
 * Uses parameterized dates from JS, not SQLite date('now'), for timezone safety
 */
export class SpendingAnalytics {
  /**
   * Main entry point: compute full financial snapshot for a group
   */
  getFinancialSnapshot(groupId: number): FinancialSnapshot {
    const now = new Date();
    const today = format(now, 'yyyy-MM-dd');
    const currentMonthStr = format(now, 'yyyy-MM');
    const currentMonthStart = format(startOfMonth(now), 'yyyy-MM-dd');

    // Compute category profiles + projection context once —
    // shared between burnRates and projection to avoid duplicate SQLite reads
    // and duplicate buildIntervalProfiles invocations.
    const profiles = this.getCategoryProfiles(groupId, now);
    const projectionCtx = this.getProjectionContext(groupId, now, currentMonthStart, today);

    // Pre-fetch shared data to avoid redundant queries
    const budgets = database.budgets.getAllBudgetsForMonth(groupId, currentMonthStr);
    const categoryTotals = database.expenses.getCategoryTotals(groupId, currentMonthStart, today);

    const snapshot: FinancialSnapshot = {
      burnRates: this.computeBurnRates(
        groupId,
        now,
        currentMonthStr,
        currentMonthStart,
        today,
        profiles,
        projectionCtx,
        budgets,
        categoryTotals,
      ),
      weekTrend: this.computeWeekOverWeek(groupId, today),
      monthTrend: this.computeMonthOverMonth(groupId, now, currentMonthStart, today),
      anomalies: this.computeAnomalies(groupId, now, currentMonthStart, today, categoryTotals),
      dayOfWeekPatterns: this.computeDayPatterns(groupId, today),
      velocity: this.computeVelocity(groupId, today),
      budgetUtilization: this.computeBudgetUtilization(
        groupId,
        currentMonthStr,
        currentMonthStart,
        today,
        budgets,
      ),
      streak: this.computeStreak(groupId, today),
      projection: this.computeProjection(
        groupId,
        now,
        currentMonthStr,
        currentMonthStart,
        today,
        profiles,
        projectionCtx,
        budgets,
        categoryTotals,
      ),
      technicalAnalysis: this.computeTechnicalAnalysis(
        groupId,
        now,
        currentMonthStart,
        today,
        categoryTotals,
      ),
    };
    snapshot.adviceDisplay = this.computeAdviceDisplay(
      groupId,
      now,
      currentMonthStart,
      today,
      snapshot.anomalies,
    );
    return snapshot;
  }

  /** Keep response amounts in the group currency without changing EUR analytical signals. */
  private computeAdviceDisplay(
    groupId: number,
    now: Date,
    monthStart: string,
    today: string,
    anomalies: readonly CategoryAnomaly[],
  ): AdviceDisplayAmounts {
    const currency = database.groups.findById(groupId)?.default_currency ?? BASE_CURRENCY;
    const rounded = (amount: Big) =>
      amount.round(getCurrencyPrecision(currency), Big.roundHalfUp).toNumber();
    const current = database.expenses.getCategoryCurrencyTotals(groupId, monthStart, today);
    const recent = database.expenses.getCategoryCurrencyTotals(
      groupId,
      format(subDays(now, 6), 'yyyy-MM-dd'),
      today,
    );
    const earlier = database.expenses.getCategoryCurrencyTotals(
      groupId,
      format(subDays(now, 13), 'yyyy-MM-dd'),
      format(subDays(now, 7), 'yyyy-MM-dd'),
    );
    const historyByMonth = anomalies.length
      ? Array.from({ length: 3 }, (_, index) => {
          const nextMonth = subMonths(startOfMonth(now), index);
          return database.expenses.getCategoryCurrencyTotals(
            groupId,
            format(subMonths(nextMonth, 1), 'yyyy-MM-dd'),
            format(subDays(nextMonth, 1), 'yyyy-MM-dd'),
          );
        })
      : [];

    return {
      currency,
      month_total: rounded(sumExpensesInCurrencyBig(current, currency)),
      week_total: rounded(sumExpensesInCurrencyBig(recent, currency)),
      anomalies: anomalies.flatMap(({ category }) => {
        const activeMonths = historyByMonth
          .map((rows) => rows.filter((row) => row.category === category))
          .filter((rows) => rows.length > 0);
        if (!activeMonths.length) return [];
        return [
          {
            category,
            current_month_total: rounded(
              sumExpensesInCurrencyBig(
                current.filter((row) => row.category === category),
                currency,
              ),
            ),
            avg_3_month: rounded(
              sumExpensesInCurrencyBig(activeMonths.flat(), currency).div(activeMonths.length),
            ),
          },
        ];
      }),
      velocity: {
        period_1_daily_avg: rounded(sumExpensesInCurrencyBig(earlier, currency).div(7)),
        period_2_daily_avg: rounded(sumExpensesInCurrencyBig(recent, currency).div(7)),
      },
    };
  }

  /**
   * Budget burn rate per category
   * Thresholds cascade top-down: exceeded > critical > warning > on_track
   */
  protected computeBurnRates(
    groupId: number,
    now: Date,
    currentMonth: string,
    monthStart: string,
    today: string,
    profiles?: Map<string, CategoryProfile>,
    projectionCtx?: {
      lastTxByCategory: Record<string, number>;
      intervalProfiles: Map<string, IntervalProfile>;
    },
    prefetchedBudgets?: Budget[],
    prefetchedCategoryTotals?: CategoryTotal[],
  ): BudgetBurnRate[] {
    const budgets =
      prefetchedBudgets ?? database.budgets.getAllBudgetsForMonth(groupId, currentMonth);
    if (budgets.length === 0) return [];

    const categoryTotals =
      prefetchedCategoryTotals ?? database.expenses.getCategoryTotals(groupId, monthStart, today);
    const currencyTotals = database.expenses.getCategoryCurrencyTotals(groupId, monthStart, today);
    const categoryTxCount: Record<string, number> = {};
    for (const ct of categoryTotals) {
      categoryTxCount[ct.category] = ct.tx_count;
    }

    const categoryProfiles = profiles ?? this.getCategoryProfiles(groupId, now);
    const { lastTxByCategory, intervalProfiles } =
      projectionCtx ?? this.getProjectionContext(groupId, now, monthStart, today);

    const dayOfMonth = now.getDate();
    const daysInMonth = getDaysInMonth(now);
    const daysElapsed = dayOfMonth; // 1-indexed: day 1 = 1 day elapsed
    const month: MonthProgress = {
      dayOfMonth,
      daysInMonth,
      daysElapsed,
      daysRemaining: daysInMonth - daysElapsed,
    };

    const results: BudgetBurnRate[] = [];

    for (const budget of budgets) {
      // Skip zero-budget categories — no meaningful projection possible
      if (budget.limit_amount <= 0) continue;

      results.push(
        computeBudgetBurnRate(budget, month, {
          spent: sumExpensesInCurrency(
            currencyTotals.filter((row) => row.category === budget.category),
            budget.currency,
          ),
          txCount: categoryTxCount[budget.category] || 0,
          profileEur: categoryProfiles.get(budget.category) ?? null,
          lastTxDay: lastTxByCategory[budget.category],
          intervalProfile: intervalProfiles.get(budget.category),
        }),
      );
    }

    return results;
  }

  /**
   * Fetch monthly history and build per-category statistical profiles.
   * Uses HISTORY_MONTHS of data, excluding the current month.
   */
  protected getCategoryProfiles(groupId: number, now: Date): Map<string, CategoryProfile> {
    const historyStart = format(subMonths(startOfMonth(now), HISTORY_MONTHS), 'yyyy-MM-dd');
    const currentMonthStart = format(startOfMonth(now), 'yyyy-MM-dd');
    const historyRows = database.expenses.getMonthlyHistoryByCategory(
      groupId,
      historyStart,
      currentMonthStart,
    );
    return buildCategoryProfiles(historyRows);
  }

  /**
   * Fetch data needed by both burn-rate and projection paths:
   *   - last-transaction day per category (for stall detection)
   *   - interval profiles (for cycle-based projection)
   *
   * Hoisted into getFinancialSnapshot so computeBurnRates and computeProjection
   * don't each hit SQLite twice for the same rows and re-run buildIntervalProfiles.
   */
  protected getProjectionContext(
    groupId: number,
    now: Date,
    monthStart: string,
    today: string,
  ): { lastTxByCategory: Record<string, number>; intervalProfiles: Map<string, IntervalProfile> } {
    const lastTxDays = database.expenses.getLastTransactionDayByCategory(
      groupId,
      monthStart,
      today,
    );
    const lastTxByCategory: Record<string, number> = {};
    for (const r of lastTxDays) lastTxByCategory[r.category] = r.last_day;

    const historyStart = format(subMonths(startOfMonth(now), HISTORY_MONTHS), 'yyyy-MM-dd');
    const recentTx = database.expenses.getRecentTransactions(groupId, historyStart, today);
    const intervalProfiles = buildIntervalProfiles(recentTx);

    return { lastTxByCategory, intervalProfiles };
  }

  /**
   * Week-over-week comparison (last 7 days vs previous 7 days)
   */
  protected computeWeekOverWeek(groupId: number, today: string): SpendingTrend {
    const rows = database.expenses.getWeekOverWeekData(groupId, today);

    const { currentByCategory, previousByCategory, currentTotal, previousTotal } =
      splitWeekRows(rows);

    const changePercent = percentChange(currentTotal, previousTotal);

    const allCategories = new Set([
      ...Object.keys(currentByCategory),
      ...Object.keys(previousByCategory),
    ]);
    const categoryChanges: CategoryChange[] = [];

    for (const category of allCategories) {
      const current = currentByCategory[category] || 0;
      const previous = previousByCategory[category] || 0;
      categoryChanges.push({
        category,
        current: Math.round(current * 100) / 100,
        previous: Math.round(previous * 100) / 100,
        change_percent: Math.round(percentChange(current, previous) * 10) / 10,
      });
    }

    // Sort by absolute change descending
    categoryChanges.sort((a, b) => Math.abs(b.change_percent) - Math.abs(a.change_percent));

    return {
      period: 'week',
      current_total: Math.round(currentTotal * 100) / 100,
      previous_total: Math.round(previousTotal * 100) / 100,
      change_percent: Math.round(changePercent * 10) / 10,
      direction: trendDirection(changePercent),
      category_changes: categoryChanges.slice(0, 10),
    };
  }

  /**
   * Month-over-month comparison (proportional: first N days of current month vs first N days of previous month)
   */
  protected computeMonthOverMonth(
    groupId: number,
    now: Date,
    currentMonthStart: string,
    today: string,
  ): SpendingTrend {
    const dayOfMonth = now.getDate();
    const prevMonth = subMonths(now, 1);
    const prevMonthStart = format(startOfMonth(prevMonth), 'yyyy-MM-dd');
    // Same day in previous month for proportional comparison
    const prevMonthDaysInMonth = getDaysInMonth(prevMonth);
    const prevMonthDay = Math.min(dayOfMonth, prevMonthDaysInMonth);
    const prevMonthSameDay = `${format(prevMonth, 'yyyy-MM')}-${String(prevMonthDay).padStart(2, '0')}`;

    const rows = database.expenses.getMonthOverMonthData(
      groupId,
      currentMonthStart,
      today,
      prevMonthStart,
      prevMonthSameDay,
    );

    let currentTotal = 0;
    let previousTotal = 0;
    const categoryChanges: CategoryChange[] = [];

    for (const row of rows) {
      currentTotal += row.current_month;
      previousTotal += row.previous_month;

      if (row.current_month > 0 || row.previous_month > 0) {
        categoryChanges.push({
          category: row.category,
          current: Math.round(row.current_month * 100) / 100,
          previous: Math.round(row.previous_month * 100) / 100,
          change_percent:
            Math.round(percentChange(row.current_month, row.previous_month) * 10) / 10,
        });
      }
    }

    const changePercent = percentChange(currentTotal, previousTotal);

    categoryChanges.sort((a, b) => Math.abs(b.change_percent) - Math.abs(a.change_percent));

    return {
      period: 'month',
      current_total: Math.round(currentTotal * 100) / 100,
      previous_total: Math.round(previousTotal * 100) / 100,
      change_percent: Math.round(changePercent * 10) / 10,
      direction: trendDirection(changePercent),
      category_changes: categoryChanges.slice(0, 10),
    };
  }

  /**
   * Category anomaly detection: current month vs 3-month average
   * Deviation > 1.5x = anomaly
   */
  protected computeAnomalies(
    groupId: number,
    now: Date,
    currentMonthStart: string,
    today: string,
    prefetchedCategoryTotals?: CategoryTotal[],
  ): CategoryAnomaly[] {
    // Get current month category totals
    const currentTotals =
      prefetchedCategoryTotals ??
      database.expenses.getCategoryTotals(groupId, currentMonthStart, today);
    const currentMap: Record<string, number> = {};
    for (const ct of currentTotals) {
      currentMap[ct.category] = ct.total;
    }

    // Get 3 months of historical data (excluding current month)
    const threeMonthsAgo = subMonths(startOfMonth(now), 3);
    const historyStart = format(threeMonthsAgo, 'yyyy-MM-dd');

    const historyRows = database.expenses.getMonthlyHistoryByCategory(
      groupId,
      historyStart,
      currentMonthStart,
    );

    const categoryHistory = sumHistoryByCategory(historyRows);

    const anomalies: CategoryAnomaly[] = [];

    for (const [category, currentTotal] of Object.entries(currentMap)) {
      const history = categoryHistory[category];
      if (!history || history.months === 0) continue;

      const avg3Month = history.total / history.months;
      if (avg3Month <= 0) continue;

      const deviationRatio = currentTotal / avg3Month;

      if (deviationRatio >= 1.3) {
        anomalies.push({
          category,
          current_month_total: Math.round(currentTotal * 100) / 100,
          avg_3_month: Math.round(avg3Month * 100) / 100,
          deviation_ratio: Math.round(deviationRatio * 100) / 100,
          severity: classifyAnomalySeverity(deviationRatio),
        });
      }
    }

    // Sort by deviation ratio descending
    anomalies.sort((a, b) => b.deviation_ratio - a.deviation_ratio);

    return anomalies;
  }

  /**
   * Day-of-week spending patterns (last 90 days)
   */
  protected computeDayPatterns(groupId: number, today: string): DayOfWeekPattern[] {
    const startDate = format(subDays(new Date(today), 90), 'yyyy-MM-dd');

    const stats = database.expenses.getDayOfWeekStats(groupId, startDate, today);
    const topCats = database.expenses.getDayOfWeekTopCategories(groupId, startDate, today);

    if (stats.length === 0) return [];

    // Build top category map
    const topCategoryMap: Record<number, string> = {};
    for (const tc of topCats) {
      topCategoryMap[tc.dow] = tc.category;
    }

    // Compute overall average daily spend
    const totalSpend = stats.reduce((sum, s) => sum + s.total, 0);
    const totalUniqueDays = stats.reduce((sum, s) => sum + s.unique_days, 0);
    const overallDailyAvg = totalUniqueDays > 0 ? totalSpend / totalUniqueDays : 0;

    const patterns: DayOfWeekPattern[] = [];

    for (const stat of stats) {
      const avgDailySpend = stat.unique_days > 0 ? stat.total / stat.unique_days : 0;
      const vsAverage = overallDailyAvg > 0 ? (avgDailySpend / overallDailyAvg) * 100 : 0;

      patterns.push({
        day_of_week: stat.dow,
        day_name: DAY_NAMES[stat.dow] || 'Unknown',
        avg_daily_spend: Math.round(avgDailySpend * 100) / 100,
        total_transactions: stat.tx_count,
        vs_average_percent: Math.round(vsAverage * 10) / 10,
        top_category: topCategoryMap[stat.dow] || 'N/A',
      });
    }

    return patterns.sort((a, b) => a.day_of_week - b.day_of_week);
  }

  /**
   * Spending velocity: last 7 days vs previous 7 days
   * Divide by fixed window size (7), not active_days
   */
  protected computeVelocity(groupId: number, today: string): SpendingVelocity {
    const rows = database.expenses.getVelocityData(groupId, today);

    let recentTotal = 0;
    let earlierTotal = 0;

    for (const row of rows) {
      if (row.period === 'recent') {
        recentTotal = row.total;
      } else if (row.period === 'earlier') {
        earlierTotal = row.total;
      }
    }

    // Fixed window size: 7 days
    const period1DailyAvg = earlierTotal / 7;
    const period2DailyAvg = recentTotal / 7;

    const acceleration =
      period1DailyAvg > 0
        ? ((period2DailyAvg - period1DailyAvg) / period1DailyAvg) * 100
        : period2DailyAvg > 0
          ? 100
          : 0;

    let trend: SpendingVelocity['trend'];
    if (Math.abs(acceleration) <= 10) {
      trend = 'stable';
    } else if (acceleration > 0) {
      trend = 'accelerating';
    } else {
      trend = 'decelerating';
    }

    return {
      period_1_daily_avg: Math.round(period1DailyAvg * 100) / 100,
      period_2_daily_avg: Math.round(period2DailyAvg * 100) / 100,
      acceleration: Math.round(acceleration * 10) / 10,
      trend,
    };
  }

  /**
   * Utilization of positive category limits; disabled and unbudgeted categories stay in factual totals.
   */
  protected computeBudgetUtilization(
    groupId: number,
    currentMonth: string,
    monthStart: string,
    today: string,
    prefetchedBudgets?: Budget[],
  ): BudgetUtilization | null {
    const budgets = (
      prefetchedBudgets ?? database.budgets.getAllBudgetsForMonth(groupId, currentMonth)
    ).filter((budget) => budget.limit_amount > 0);
    if (budgets.length === 0) return null;

    const currency = database.groups.findById(groupId)?.default_currency ?? BASE_CURRENCY;
    const categories = [...new Set(budgets.map((budget) => budget.category))];
    const categorySet = new Set(categories.map(normalizeCategoryName));
    const totalBudget = budgets
      .reduce(
        (sum, budget) =>
          sum.plus(convertCurrencyBig(new Big(budget.limit_amount), budget.currency, currency)),
        new Big(0),
      )
      .round(getCurrencyPrecision(currency))
      .toNumber();
    // Preserve each stored decimal before summing: SQLite SUM can cross an FX rounding boundary.
    const categoryExpenses = database.expenses
      .findByDateRange(groupId, monthStart, today, -1)
      .filter((expense) => categorySet.has(normalizeCategoryName(expense.category)));
    const totalSpent = sumExpensesInCurrency(categoryExpenses, currency);
    const remaining = new Big(totalBudget).minus(totalSpent).toNumber();
    const percentage = (amount: number) =>
      totalBudget > 0 ? new Big(amount).div(totalBudget).times(100).round(1).toNumber() : 0;

    return {
      currency,
      categories,
      total_budget: totalBudget,
      total_spent: totalSpent,
      remaining,
      utilization_percent: percentage(totalSpent),
      remaining_percent: percentage(remaining),
    };
  }

  /**
   * Spending streak: consecutive days above/below average
   * Days without expenses break the streak
   */
  protected computeStreak(groupId: number, today: string): SpendingStreak {
    const startDate = format(subDays(new Date(today), 30), 'yyyy-MM-dd');
    const dailyTotals = database.expenses.getDailyTotals(groupId, startDate, today);

    if (dailyTotals.length === 0) {
      return {
        current_streak_days: 0,
        streak_type: 'no_spending',
        avg_daily_during_streak: 0,
        overall_daily_average: 0,
      };
    }

    // Overall average
    const totalSpend = dailyTotals.reduce((sum, d) => sum + d.total, 0);
    const overallDailyAvg = totalSpend / dailyTotals.length;

    // Build a map of date -> total
    const dailyMap: Record<string, number> = {};
    for (const d of dailyTotals) {
      dailyMap[d.date] = d.total;
    }

    const { streakDays, streakSum, streakType } = measureCurrentStreak(
      dailyMap,
      today,
      overallDailyAvg,
    );

    return {
      current_streak_days: streakDays,
      streak_type: streakType,
      avg_daily_during_streak:
        streakDays > 0 ? Math.round((streakSum / streakDays) * 100) / 100 : 0,
      overall_daily_average: Math.round(overallDailyAvg * 100) / 100,
    };
  }

  /**
   * Monthly projection with confidence level
   * confidence: 'low' if days_elapsed < 7
   */
  protected computeProjection(
    groupId: number,
    now: Date,
    currentMonth: string,
    monthStart: string,
    today: string,
    profiles?: Map<string, CategoryProfile>,
    projectionCtx?: {
      lastTxByCategory: Record<string, number>;
      intervalProfiles: Map<string, IntervalProfile>;
    },
    prefetchedBudgets?: Budget[],
    prefetchedCategoryTotals?: CategoryTotal[],
  ): MonthlyProjection | null {
    const daysElapsed = now.getDate();
    const daysInMonth = getDaysInMonth(now);

    if (daysElapsed === 0) return null;

    const currentTotal = database.expenses.getTotalEurForRange(groupId, monthStart, today);
    if (currentTotal === 0 && daysElapsed < 3) return null;

    const categoryProfiles = profiles ?? this.getCategoryProfiles(groupId, now);
    const overallProfile = buildOverallProfile(categoryProfiles);
    const currentCatTotals =
      prefetchedCategoryTotals ?? database.expenses.getCategoryTotals(groupId, monthStart, today);
    // Every profile entering this monthly aggregate needs support, including inactive categories.
    // Current categories also need history; stable cycles remain available in budget forecasts.
    if (
      [...categoryProfiles.values()].some((profile) => forecastHistoryUnavailableReason(profile)) ||
      currentCatTotals.some((category) =>
        forecastHistoryUnavailableReason(categoryProfiles.get(category.category) ?? null),
      )
    ) {
      return null;
    }
    const totalTxCount = currentCatTotals.reduce((sum, category) => sum + category.tx_count, 0);
    if (forecastUnavailableReason(totalTxCount, daysElapsed, daysInMonth, overallProfile)) {
      return null;
    }
    const projectedTotal = projectCategory(currentTotal, daysElapsed, daysInMonth, overallProfile);

    // Get last month total for comparison
    const prevMonth = subMonths(now, 1);
    const prevMonthStart = format(startOfMonth(prevMonth), 'yyyy-MM-dd');
    const prevMonthEnd = format(
      new Date(prevMonth.getFullYear(), prevMonth.getMonth() + 1, 0),
      'yyyy-MM-dd',
    );
    const lastMonthTotal = database.expenses.getTotalEurForRange(
      groupId,
      prevMonthStart,
      prevMonthEnd,
    );

    const projectedVsLastMonth = lastMonthTotal > 0 ? (projectedTotal / lastMonthTotal) * 100 : 0;

    const confidence = projectionConfidence(daysElapsed);

    // Category projections share the same support/activity gates as budget forecasts.
    const budgets =
      prefetchedBudgets ?? database.budgets.getAllBudgetsForMonth(groupId, currentMonth);
    const budgetMap: Record<string, { limit: number; currency: string }> = {};
    for (const b of budgets) {
      budgetMap[b.category] = { limit: b.limit_amount, currency: b.currency };
    }

    const { lastTxByCategory, intervalProfiles } =
      projectionCtx ?? this.getProjectionContext(groupId, now, monthStart, today);

    const categoryProjections: CategoryProjection[] = currentCatTotals.flatMap((cat) => {
      const projection = projectOneCategory(
        cat,
        budgetMap[cat.category],
        daysElapsed,
        daysInMonth,
        {
          profile: categoryProfiles.get(cat.category) ?? null,
          lastTxDay: lastTxByCategory[cat.category],
          intervalProfile: intervalProfiles.get(cat.category),
        },
      );
      return projection ? [projection] : [];
    });

    // Sort by projected descending
    categoryProjections.sort((a, b) => b.projected - a.projected);

    return {
      days_elapsed: daysElapsed,
      days_in_month: daysInMonth,
      current_total: Math.round(currentTotal * 100) / 100,
      projected_total: Math.round(projectedTotal * 100) / 100,
      projected_vs_last_month: Math.round(projectedVsLastMonth * 10) / 10,
      confidence,
      category_projections: categoryProjections.slice(0, 15),
    };
  }
  /**
   * Technical analysis: run 47 TA methods per category on monthly history.
   * Returns per-category analysis + cross-category correlations.
   */
  protected computeTechnicalAnalysis(
    groupId: number,
    now: Date,
    currentMonthStart: string,
    today: string,
    prefetchedCategoryTotals?: CategoryTotal[],
  ): TechnicalAnalysis | null {
    // Use 12 months of history for TA (more than the 6 used for profiles)
    const historyStart = format(subMonths(startOfMonth(now), 12), 'yyyy-MM-dd');
    const historyRows = database.expenses.getMonthlyHistoryByCategory(
      groupId,
      historyStart,
      currentMonthStart,
    );

    if (historyRows.length === 0) return null;

    // Group history by category → monthly totals array
    const categoryMonthlyTotals = new Map<string, number[]>();
    for (const row of historyRows) {
      let totals = categoryMonthlyTotals.get(row.category);
      if (!totals) {
        totals = [];
        categoryMonthlyTotals.set(row.category, totals);
      }
      totals.push(row.monthly_total);
    }

    // Get current month spending per category for anomaly detection
    const currentTotals =
      prefetchedCategoryTotals ??
      database.expenses.getCategoryTotals(groupId, currentMonthStart, today);
    const currentByCategory = new Map<string, number>();
    for (const row of currentTotals) {
      currentByCategory.set(row.category, row.total);
    }

    // Run TA analysis per category
    const categories: CategoryTaAnalysis[] = [];
    for (const [category, monthlyTotals] of categoryMonthlyTotals) {
      if (monthlyTotals.length < 2) continue;
      const analysis = analyzeCategory(category, monthlyTotals, {
        currentMonthSpent: currentByCategory.get(category) ?? 0,
      });
      categories.push(analysis);
    }

    // Cross-category correlations
    const correlations: CorrelationResult[] = categoryCorrelation(categoryMonthlyTotals);

    return { categories, correlations };
  }
}

// Singleton instance
export const spendingAnalytics = new SpendingAnalytics();
