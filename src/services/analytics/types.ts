/**
 * Financial analytics types for smart advice system
 */
import type { CurrencyCode } from '../../config/constants';

// === Budget Burn Rate ===

export type ForecastUnavailableReason =
  | 'insufficient_activity'
  | 'insufficient_history'
  | 'irregular_history';

export interface BudgetBurnRate {
  category: string;
  budget_limit: number;
  spent: number;
  currency: string;
  days_elapsed: number;
  days_remaining: number;
  daily_burn_rate: number;
  projected_total: number;
  projected_overshoot: number;
  /** Both current activity and a supported historical model are required for forecast claims. */
  forecast_available: boolean;
  forecast_unavailable_reason?: ForecastUnavailableReason;
  runway_days: number;
  status: 'on_track' | 'warning' | 'critical' | 'exceeded';
}

// === Spending Trends ===

export interface SpendingTrend {
  period: 'week' | 'month';
  current_total: number;
  previous_total: number;
  change_percent: number;
  direction: 'up' | 'down' | 'stable';
  category_changes: CategoryChange[];
}

export interface CategoryChange {
  category: string;
  current: number;
  previous: number;
  change_percent: number;
}

// === Category Anomaly Detection ===

export interface CategoryAnomaly {
  category: string;
  current_month_total: number;
  avg_3_month: number;
  deviation_ratio: number;
  severity: 'mild' | 'significant' | 'extreme';
}

// === Day-of-Week Patterns ===

export interface DayOfWeekPattern {
  day_of_week: number; // 0=Sun, 6=Sat (SQLite strftime('%w') convention)
  day_name: string;
  avg_daily_spend: number;
  total_transactions: number;
  vs_average_percent: number;
  top_category: string;
}

// === Spending Velocity ===

export interface SpendingVelocity {
  period_1_daily_avg: number;
  period_2_daily_avg: number;
  acceleration: number;
  trend: 'accelerating' | 'decelerating' | 'stable';
}

// === Budget Utilization ===

export interface BudgetUtilization {
  /** All amounts use this currency and include only listed categories with positive limits. */
  currency: CurrencyCode;
  categories: string[];
  total_budget: number;
  total_spent: number;
  remaining: number;
  utilization_percent: number;
  remaining_percent: number;
}

// === Spending Streak ===

export interface SpendingStreak {
  current_streak_days: number;
  streak_type: 'above_average' | 'below_average' | 'no_spending';
  avg_daily_during_streak: number;
  overall_daily_average: number;
}

// === Monthly Projection ===

export interface MonthlyProjection {
  days_elapsed: number;
  days_in_month: number;
  current_total: number;
  projected_total: number;
  projected_vs_last_month: number;
  confidence: 'low' | 'medium' | 'high';
  category_projections: CategoryProjection[];
}

export interface CategoryProjection {
  category: string;
  current: number;
  projected: number;
  budget_limit: number | null;
  will_exceed: boolean;
}

// === Financial Snapshot (aggregate) ===

export interface TechnicalAnalysis {
  /** Per-category TA analysis with forecasts, volatility, anomaly, trend */
  categories: import('./ta/analyzer').CategoryTaAnalysis[];
  /** Cross-category correlations (only significant ones) */
  correlations: import('./ta/types').CorrelationResult[];
}

/** Display-only amounts built from original currency rows; analytical fields remain EUR. */
export interface AdviceDisplayAmounts {
  currency: CurrencyCode;
  month_total: number;
  week_total: number;
  anomalies: Pick<CategoryAnomaly, 'category' | 'current_month_total' | 'avg_3_month'>[];
  velocity: Pick<SpendingVelocity, 'period_1_daily_avg' | 'period_2_daily_avg'>;
}

export interface FinancialSnapshot {
  /** Absent only in legacy snapshots, whose trend/anomaly/velocity amounts are EUR. */
  adviceDisplay?: AdviceDisplayAmounts;
  burnRates: BudgetBurnRate[];
  weekTrend: SpendingTrend;
  monthTrend: SpendingTrend;
  anomalies: CategoryAnomaly[];
  dayOfWeekPatterns: DayOfWeekPattern[];
  velocity: SpendingVelocity;
  budgetUtilization: BudgetUtilization | null;
  streak: SpendingStreak;
  projection: MonthlyProjection | null;
  /** Technical analysis results (47 methods per category) */
  technicalAnalysis: TechnicalAnalysis | null;
}

// === SQL result types ===

export interface CategoryTotal {
  category: string;
  total: number;
  tx_count: number;
}

export interface DailyTotal {
  date: string;
  total: number;
  tx_count: number;
}

export interface DayOfWeekStats {
  dow: number;
  tx_count: number;
  total: number;
  unique_days: number;
}

export interface DayOfWeekTopCategory {
  dow: number;
  category: string;
  cat_total: number;
}

export interface WeekPeriodRow {
  period: string;
  category: string;
  total: number;
}

export interface MonthComparisonRow {
  category: string;
  current_month: number;
  previous_month: number;
}

export interface VelocityRow {
  period: string;
  total: number;
  tx_count: number;
}

export interface MonthlyHistoryRow {
  category: string;
  month: string;
  monthly_total: number;
  tx_count: number;
}

// === Category Profile (for smart projections) ===

export interface CategoryProfile {
  /** Exponential moving average of monthly totals (EUR) */
  ema: number;
  /** Coefficient of variation (stddev / mean) — 0 = perfectly stable, >1 = very irregular */
  cv: number;
  /** How many months of history we have */
  monthsOfData: number;
  /** Average transactions per month (for activity gate) */
  avgTxPerMonth: number;
  /** Fraction of months with zero spending (for intermittent detection) */
  zeroMonthRatio: number;
  /** Monthly totals in chronological order — used by TSB/Croston for intermittent categories */
  monthlyTotals?: number[];
}

// === Interval Profile (for cycle-based categories like refueling, salon, etc.) ===

export interface IntervalProfile {
  /** Average interval between transactions in days */
  avgInterval: number;
  /** CV of intervals (stability measure) */
  intervalCv: number;
  /** Average transaction amount */
  avgAmount: number;
  /** Whether the cycle is stable enough to use (intervalCv < 0.4) */
  isStable: boolean;
}

// === Advice tiers ===

export type AdviceTier = 'quick' | 'alert' | 'deep';

export type TriggerType =
  | 'budget_threshold'
  | 'anomaly'
  | 'velocity_spike'
  | 'weekly_check'
  | 'first_expense_of_month'
  | 'recurring_missed'
  | 'pending_bank_transactions'
  | 'ta_trend_change'
  | 'ta_anomaly'
  | 'manual';

export type OverallSeverity = 'good' | 'watch' | 'concern' | 'critical';

// === Advice log ===

export interface AdviceLog {
  id: number;
  group_id: number;
  tier: AdviceTier;
  trigger_type: string;
  trigger_data: string | null;
  topic: string | null;
  advice_text: string;
  created_at: string;
}

export interface CreateAdviceLogData {
  group_id: number;
  tier: AdviceTier;
  trigger_type: string;
  trigger_data?: string;
  topic?: string;
  advice_text: string;
}

// === Trigger result ===

export interface TriggerResult {
  type: TriggerType;
  tier: AdviceTier;
  topic: string;
  data: Record<string, unknown>;
}
