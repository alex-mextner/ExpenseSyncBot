/** Typed advice sources retain native money, explicit scope and existing forecast eligibility. */
import { describe, expect, test } from 'bun:test';
import { buildNeutralSnapshot } from '../../test-utils/fixtures';
import type { BudgetBurnRate, TriggerResult } from '../analytics/types';
import { buildAdviceSourceFacts } from './advice-sources';

const budget: BudgetBurnRate = {
  category: 'Доставка',
  budget_limit: 3000,
  spent: 1900,
  currency: 'RSD',
  days_elapsed: 15,
  days_remaining: 15,
  daily_burn_rate: 126.67,
  projected_total: 3800,
  projected_overshoot: 800,
  forecast_available: false,
  runway_days: 9,
  status: 'warning',
};
const manual: TriggerResult = { type: 'manual', tier: 'deep', topic: 'manual', data: {} };

describe('buildAdviceSourceFacts', () => {
  test('copies native amounts and suppresses an ineligible forecast', () => {
    const facts = buildAdviceSourceFacts(buildNeutralSnapshot({ burnRates: [budget] }), manual);
    expect(facts).toContain(
      'За текущий месяц, «Доставка»: потрачено 1900.00 RSD; бюджет 3000.00 RSD.',
    );
    expect(facts.join('\n')).not.toMatch(/Прогноз|3800|1899\.64|126\.67|9 дней/);
  });

  test('retains three-decimal currencies without forcing EUR or two decimals', () => {
    const facts = buildAdviceSourceFacts(
      buildNeutralSnapshot({
        burnRates: [{ ...budget, spent: 0.123, budget_limit: 1, currency: 'OMR' }],
      }),
      manual,
    );
    expect(facts[0]).toContain('0.123 OMR; бюджет 1.000 OMR');
  });

  test('a category trigger gets only its own contextual facts', () => {
    const facts = buildAdviceSourceFacts(
      buildNeutralSnapshot({
        burnRates: [budget, { ...budget, category: 'Транспорт', spent: 25 }],
      }),
      {
        type: 'budget_threshold',
        tier: 'alert',
        topic: 'budget:Доставка',
        data: { category: 'Доставка' },
      },
    );
    expect(facts).toHaveLength(1);
    expect(facts[0]).toContain('«Доставка»');
    expect(facts.join('\n')).not.toContain('Транспорт');
  });

  test('keeps a qualified forecast and its category/period together', () => {
    const facts = buildAdviceSourceFacts(
      buildNeutralSnapshot({
        burnRates: [{ ...budget, forecast_available: true }],
      }),
      manual,
    );
    expect(facts).toContain('Прогноз до конца текущего месяца, «Доставка»: 3800.00 RSD.');
  });

  test('preserves the category-budget scope of the aggregate', () => {
    const facts = buildAdviceSourceFacts(
      buildNeutralSnapshot({
        budgetUtilization: {
          currency: 'RSD',
          categories: ['Доставка'],
          total_budget: 3000,
          total_spent: 1900,
          remaining: 1100,
          utilization_percent: 63.33,
          remaining_percent: 36.67,
        },
      }),
      manual,
    );
    expect(facts[0]).toContain('по категориям с бюджетом («Доставка»)');
    expect(facts[0]).toContain('1900.00 RSD из 3000.00 RSD; остаток 1100.00 RSD');
  });

  test('does not turn an unrelated snapshot into a missing category source', () => {
    expect(
      buildAdviceSourceFacts(buildNeutralSnapshot({ burnRates: [budget] }), {
        type: 'budget_threshold',
        tier: 'alert',
        topic: 'missing',
        data: { category: 'Несуществующая' },
      }),
    ).toEqual([]);
  });

  test('keeps plain category text on one line and ignores invalid amount data', () => {
    const facts = buildAdviceSourceFacts(
      buildNeutralSnapshot({
        burnRates: [
          { ...budget, category: '<b>Кафе & бары</b>\n\tсегодня' },
          { ...budget, spent: Number.NaN },
        ],
      }),
      manual,
    );
    expect(facts[0]).toContain('«<b>Кафе & бары</b> сегодня»');
    expect(facts[0]).not.toContain('&amp;');
    expect(facts[0]).not.toContain('\n');
    expect(facts.join('\n')).not.toContain('NaN');
  });
});
