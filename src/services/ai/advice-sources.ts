/** Builds complete user-facing advice facts from typed analytics without model arithmetic. */
import Big from 'big.js';
import { BASE_CURRENCY, getCurrencyPrecision } from '../../config/constants';
import type { FinancialSnapshot, TriggerResult } from '../analytics/types';

function label(value: string): string {
  // Keep source data plain; only the Telegram boundary encodes markup and ampersands.
  return value.replace(/\s+/g, ' ').trim();
}

function money(amount: number, currency: string): string {
  return `${new Big(amount).toFixed(getCurrencyPrecision(currency))} ${currency}`;
}

function validAmounts(...amounts: number[]): boolean {
  return amounts.every(Number.isFinite);
}

function budgetFacts(
  snapshot: FinancialSnapshot,
  category?: string,
  minForecastDays = 0,
): string[] {
  const facts: string[] = [];
  const forecasts: string[] = [];
  for (const budget of snapshot.burnRates) {
    if (category !== undefined && budget.category !== category) continue;
    if (!validAmounts(budget.spent, budget.budget_limit)) continue;
    const name = label(budget.category);
    facts.push(
      `За текущий месяц, «${name}»: потрачено ${money(budget.spent, budget.currency)}; бюджет ${money(budget.budget_limit, budget.currency)}.`,
    );
    if (
      budget.forecast_available &&
      budget.days_elapsed >= minForecastDays &&
      Number.isFinite(budget.projected_total)
    ) {
      forecasts.push(
        `Прогноз до конца текущего месяца, «${name}»: ${money(budget.projected_total, budget.currency)}.`,
      );
    }
  }
  return [...facts, ...forecasts];
}

function anomalyFacts(snapshot: FinancialSnapshot, category: string): string[] {
  const display = snapshot.adviceDisplay;
  const anomaly = (display ? display.anomalies : snapshot.anomalies).find(
    (entry) => entry.category === category,
  );
  const currency = display?.currency ?? BASE_CURRENCY;
  if (!anomaly || !validAmounts(anomaly.current_month_total, anomaly.avg_3_month)) return [];
  return [
    `За текущий месяц, «${label(category)}»: расходы ${money(anomaly.current_month_total, currency)}; среднее по месяцам с записями расходов за предыдущие три месяца — ${money(anomaly.avg_3_month, currency)}.`,
  ];
}

function overviewFacts(snapshot: FinancialSnapshot): string[] {
  const facts = budgetFacts(snapshot);
  const utilization = snapshot.budgetUtilization;
  if (
    utilization?.categories.length &&
    validAmounts(utilization.total_spent, utilization.total_budget, utilization.remaining)
  ) {
    const categories = utilization.categories.map((category) => `«${label(category)}»`).join(', ');
    facts.unshift(
      `За текущий месяц по категориям с бюджетом (${categories}): потрачено ${money(utilization.total_spent, utilization.currency)} из ${money(utilization.total_budget, utilization.currency)}; остаток ${money(utilization.remaining, utilization.currency)}.`,
    );
  }
  const display = snapshot.adviceDisplay;
  const currency = display?.currency ?? BASE_CURRENCY;
  const monthTotal = display ? display.month_total : snapshot.monthTrend.current_total;
  const weekTotal = display ? display.week_total : snapshot.weekTrend.current_total;
  if (Number.isFinite(monthTotal)) {
    facts.push(`Все расходы за текущий месяц: ${money(monthTotal, currency)}.`);
  }
  if (Number.isFinite(weekTotal)) {
    facts.push(`Все расходы за последние семь дней: ${money(weekTotal, currency)}.`);
  }
  return facts;
}

function velocityFacts(snapshot: FinancialSnapshot): string[] {
  const display = snapshot.adviceDisplay;
  const { period_1_daily_avg: earlier, period_2_daily_avg: recent } = display
    ? display.velocity
    : snapshot.velocity;
  const currency = display?.currency ?? BASE_CURRENCY;
  return validAmounts(earlier, recent)
    ? [
        `Средние расходы в день за последние семь дней: ${money(recent, currency)}; за предыдущие семь дней: ${money(earlier, currency)}.`,
      ]
    : [];
}

function recurringFacts(trigger: TriggerResult, category: string | undefined): string[] {
  const { expected_amount: amount, currency, next_expected_date: date } = trigger.data;
  return category &&
    typeof amount === 'number' &&
    Number.isFinite(amount) &&
    typeof currency === 'string' &&
    /^[A-Z]{3}$/.test(currency) &&
    typeof date === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(date)
    ? [
        `Ожидаемый платёж по категории «${label(category)}» на ${date}: ${money(amount, currency)}; подтверждённая запись пока не найдена.`,
      ]
    : [];
}

function pendingBankFacts(trigger: TriggerResult): string[] {
  const count = trigger.data['count'];
  return typeof count === 'number' && Number.isInteger(count) && count > 0
    ? [`Банковские операции, ожидающие подтверждения: ${count}.`]
    : [];
}

function technicalFacts(
  snapshot: FinancialSnapshot,
  trigger: TriggerResult,
  category: string | undefined,
): string[] {
  const analysis = snapshot.technicalAnalysis?.categories.find(
    (entry) => entry.category === category,
  );
  if (!analysis || !category) return [];
  if (trigger.type === 'ta_anomaly' && analysis.anomaly.isAnomaly) {
    return [
      `По текущему анализу расходов в категории «${label(category)}» есть необычное отклонение.`,
    ];
  }
  if (trigger.type === 'ta_trend_change' && analysis.trend.direction === 'rising') {
    return [`По текущему анализу расходы в категории «${label(category)}» растут.`];
  }
  return [];
}

/** Trigger data here is produced by deterministic repository/analytics reads, never by a model. */
function triggerFacts(snapshot: FinancialSnapshot, trigger: TriggerResult): string[] {
  const category =
    typeof trigger.data['category'] === 'string' ? trigger.data['category'] : undefined;
  switch (trigger.type) {
    case 'budget_threshold':
      // Measured alerts share the automatic forecast confidence gate even before its first week.
      return category ? budgetFacts(snapshot, category, 7) : [];
    case 'anomaly':
      return category ? anomalyFacts(snapshot, category) : [];
    case 'velocity_spike':
      return velocityFacts(snapshot);
    case 'recurring_missed':
      return recurringFacts(trigger, category);
    case 'pending_bank_transactions':
      return pendingBankFacts(trigger);
    case 'ta_anomaly':
    case 'ta_trend_change':
      return technicalFacts(snapshot, trigger, category);
    default:
      return overviewFacts(snapshot);
  }
}

export function buildAdviceSourceFacts(
  snapshot: FinancialSnapshot,
  trigger: TriggerResult,
): string[] {
  // Keep complete facts: a long category must never truncate an amount or its scope.
  return [...new Set(triggerFacts(snapshot, trigger))].filter((fact) => fact.length <= 2000);
}
