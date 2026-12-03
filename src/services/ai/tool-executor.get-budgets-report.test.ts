/**
 * get_budgets report text, pinned line by line.
 *
 * The report is the only place the model reads budget progress, burn rate, projection and the
 * listed-budget total from, so its exact wording and the arithmetic behind it are pinned here
 * (EMA vs linear projection, status labels, per-currency conversion, batch listed-budget total).
 * The clock is fixed to 2026-03-10 (day 10 of 31) so "current month" figures are deterministic.
 */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import type { CurrencyCode } from '../../config/constants';
import type { Budget, Expense } from '../../database/types';
import { makeExpense } from '../../test-utils/fixtures';
import { convertCurrency, formatAmount } from '../currency/converter';
import {
  ctx,
  executeTool,
  mockBudgets,
  mockExpenses,
  mockGetFinancialSnapshot,
  mockGroups,
  resetAllMocks,
} from './tool-executor.test-support';
import type { ToolResult } from './types';

function budget(category: string, limit: number, currency: CurrencyCode, month: string): Budget {
  return {
    id: 1,
    group_id: 1,
    category,
    month,
    limit_amount: limit,
    currency,
    created_at: '',
    updated_at: '',
  };
}

function spend(id: number, category: string, date: string, eur: number): Expense {
  return makeExpense({ id, category, date, amount: eur, eur_amount: eur });
}

function factsForRow(result: ToolResult, prefix: string) {
  const row = result.output?.split('\n').find((line) => line.startsWith(prefix));
  expect(row).toBeString();
  expect(result.financialFacts).toBeArray();
  return result.financialFacts?.filter((fact) => fact.row === row) ?? [];
}

describe('get_budgets report', () => {
  beforeEach(() => {
    resetAllMocks();
    setSystemTime(new Date(2026, 2, 10, 12, 0, 0));
    mockGetFinancialSnapshot.mockReset();
    mockGetFinancialSnapshot.mockReturnValue({ technicalAnalysis: null, burnRates: [] });
  });
  afterEach(() => {
    setSystemTime();
  });

  test('disabled budgets keep factual totals without suppressing the explicitly scoped active forecast', async () => {
    mockBudgets.getAllBudgetsForMonth.mockReturnValue([
      budget('Food', 100, 'EUR', '2026-03'),
      budget('Disabled', 0, 'EUR', '2026-03'),
    ]);
    mockExpenses.findByDateRange.mockReturnValue([
      spend(1, 'Food', '2026-03-05', 40),
      spend(2, 'Disabled', '2026-03-05', 7),
    ]);
    mockGetFinancialSnapshot.mockReturnValue({
      technicalAnalysis: null,
      burnRates: [
        {
          category: 'Food',
          daily_burn_rate: 4,
          projected_total: 80,
          forecast_available: true,
          runway_days: 15,
        },
      ],
    });
    const result = await executeTool('get_budgets', {}, ctx);
    expect(result.output).toContain('Total for active listed budgets: 40.00 EUR/100.00 EUR (40%)');
    expect(result.output).toContain('Recorded spending in disabled budget categories: 7.00 EUR');
    expect(result.output).toContain('Total recorded spending for all listed categories: 47.00 EUR');
    expect(result.output).toContain(
      'Disabled: recorded spending: 7.00 EUR [DISABLED] | no active limit',
    );
    expect(result.output).not.toContain('insufficient history');
    const totalLine = result.output
      ?.split('\n')
      .find((line) => line.startsWith('Total for active listed budgets:'));
    expect(totalLine).toContain('projected: 80.00 EUR');
    expect(factsForRow(result, 'Disabled:').map((fact) => [fact.role, fact.value])).toEqual([
      ['spent', '7.00'],
    ]);
    expect(
      factsForRow(result, 'Total for active listed budgets:').every(
        (fact) => fact.categories.length === 1 && fact.categories[0] === 'Food',
      ),
    ).toBe(true);
    expect(
      factsForRow(result, 'Recorded spending in disabled budget categories:')[0]?.categories,
    ).toEqual(['Disabled']);
    expect(
      factsForRow(result, 'Total recorded spending for all listed categories:')[0]?.categories,
    ).toEqual(['Food', 'Disabled']);
  });

  test('all disabled budgets report no active budget forecast', async () => {
    mockBudgets.getAllBudgetsForMonth.mockReturnValue([budget('Disabled', 0, 'EUR', '2026-03')]);
    const result = await executeTool('get_budgets', {}, ctx);
    expect(result.output).toContain('Forecast unavailable: no active budgets');
    expect(result.output).not.toContain('projected:');
    expect(result.output).not.toContain('insufficient history');
    expect(
      result.financialFacts?.every((fact) => fact.role === 'spent' || fact.role === 'total'),
    ).toBe(true);
  });

  test('an activity-gated forecast names activity rather than claiming history is missing', async () => {
    mockBudgets.getAllBudgetsForMonth.mockReturnValue([budget('Food', 100, 'EUR', '2026-03')]);
    mockExpenses.findByDateRange.mockReturnValue([spend(1, 'Food', '2026-03-05', 40)]);
    mockGetFinancialSnapshot.mockReturnValue({
      technicalAnalysis: null,
      burnRates: [
        {
          category: 'Food',
          daily_burn_rate: 4,
          projected_total: 40,
          forecast_available: false,
          forecast_unavailable_reason: 'insufficient_activity',
          runway_days: 15,
        },
      ],
    });
    const result = await executeTool('get_budgets', {}, ctx);
    expect(result.output).toContain('forecast unavailable: insufficient activity');
    expect(result.output).not.toContain('insufficient history');
    expect(result.output).not.toContain('runway:');
    expect(
      result.financialFacts?.some((fact) => fact.role === 'projected' || fact.role === 'runway'),
    ).toBe(false);
  });

  test('sparse delivery history keeps exact balances but cannot expose category or total forecasts', async () => {
    setSystemTime(new Date(2026, 10, 15, 12, 0, 0));
    const group = mockGroups.findById();
    if (!group) throw new Error('fixture group missing');
    mockGroups.findById.mockReturnValue({ ...group, default_currency: 'RSD' });
    mockBudgets.getAllBudgetsForMonth.mockReturnValue([budget('Доставка', 3000, 'RSD', '2026-11')]);
    mockExpenses.findByDateRange.mockReturnValue([
      makeExpense({
        id: 4242,
        category: 'Доставка',
        date: '2026-11-15',
        amount: 1900,
        currency: 'RSD',
        eur_amount: 16.15,
      }),
    ]);

    // Both an activity-gated analytics result and missing analytics must withhold forecasts.
    for (const burnRates of [
      [
        {
          category: 'Доставка',
          daily_burn_rate: 126.67,
          projected_total: 1900,
          runway_days: 8.7,
          forecast_available: false,
        },
      ],
      [],
    ]) {
      mockGetFinancialSnapshot.mockReturnValue({ technicalAnalysis: null, burnRates });
      const result = await executeTool('get_budgets', { category: 'Доставка' }, ctx);
      expect(result.output).toContain(
        'Доставка: 1900.00 RSD/3000.00 RSD (63%) [OK] | remaining: 1100.00 RSD',
      );
      expect(result.output).toContain('Total for listed budgets: 1900.00 RSD/3000.00 RSD (63%)');
      expect(result.output).toContain('insufficient data');
      expect(result.output).not.toContain('runway:');
      expect(result.output).not.toContain('projected:');
      expect(
        result.financialFacts?.some((fact) => fact.role === 'projected' || fact.role === 'runway'),
      ).toBe(false);
    }
  });

  test('current month: every status label, qualified EMA forecasts, sparse history and scoped totals', async () => {
    mockBudgets.getAllBudgetsForMonth.mockImplementation((_g: number, m: string) => [
      budget('Food', 300, 'EUR', m),
      budget('Transport', 200, 'EUR', m),
      budget('Fun', 100, 'EUR', m),
      budget('Rent', 50, 'EUR', m),
      budget('Bills', 100, 'EUR', m),
      budget('Gifts', 1000, 'RSD', m),
    ]);
    mockExpenses.findByDateRange.mockReturnValue([
      spend(1, 'Food', '2026-03-05', 75),
      spend(7, 'Food', '2026-03-06', 75),
      spend(2, 'Transport', '2026-03-05', 90),
      spend(3, 'Fun', '2026-03-05', 60),
      spend(8, 'Fun', '2026-03-06', 60),
      spend(4, 'Bills', '2026-03-06', 95),
      spend(5, 'Gifts', '2026-03-07', 5),
      spend(6, 'Other', '2026-03-08', 10),
    ]);
    mockGetFinancialSnapshot.mockReturnValue({
      technicalAnalysis: null,
      burnRates: [
        {
          category: 'Food',
          daily_burn_rate: 15.5,
          projected_total: 465,
          forecast_available: true,
          runway_days: 9.6,
        },
        {
          category: 'Fun',
          daily_burn_rate: 12,
          projected_total: 372,
          forecast_available: true,
          runway_days: 999,
        },
      ],
    });

    const result = await executeTool('get_budgets', {}, ctx);

    // Gifts is budgeted in RSD: the EUR spend is converted into the budget's own currency.
    const giftsSpent = convertCurrency(5, 'EUR', 'RSD');
    const giftsDaily = giftsSpent / 10;
    expect(giftsSpent).toBeCloseTo(581.4, 5);
    expect(result).toEqual({
      success: true,
      financialFacts: expect.any(Array),
      output: [
        'Budgets for 2026-03 (day 10/31):',
        '',
        // EMA path: figures come from the analytics snapshot; runway 9.6 rounds to 10d.
        'Food: 150.00 EUR/300.00 EUR (50%) [OK] | remaining: 150.00 EUR | burn: 15.50 EUR/day, projected: 465.00 EUR, runway: 10d',
        // Measured burn remains, but missing analytics cannot justify a forecast.
        'Transport: 90.00 EUR/200.00 EUR (45%) [OK] | remaining: 110.00 EUR | burn: 9.00 EUR/day, forecast unavailable: insufficient data',
        // EMA runway >= 999 is shown as infinity; EXCEEDED beats WARNING.
        'Fun: 120.00 EUR/100.00 EUR (120%) [EXCEEDED] | remaining: -20.00 EUR | burn: 12.00 EUR/day, projected: 372.00 EUR, runway: ∞',
        // No history does not establish an unlimited runway.
        'Rent: 0.00 EUR/50.00 EUR (0%) [OK] | remaining: 50.00 EUR | burn: 0.00 EUR/day, forecast unavailable: insufficient data',
        // 95% of the limit, not over it: WARNING.
        'Bills: 95.00 EUR/100.00 EUR (95%) [WARNING] | remaining: 5.00 EUR | burn: 9.50 EUR/day, forecast unavailable: insufficient data',
        `Gifts: ${formatAmount(giftsSpent, 'RSD', true)}/1000.00 RSD (58%) [OK] | remaining: 418.60 RSD | burn: ${formatAmount(giftsDaily, 'RSD', true)}/day, forecast unavailable: insufficient data`,
        '',
        // Listed-budget total sums only budgeted categories (Other is left out); EUR limit total is
        // 750 EUR + 1000 RSD converted back.
        `Total for listed budgets: 460.00 EUR/${formatAmount(750 + convertCurrency(1000, 'RSD', 'EUR'), 'EUR', true)} (${Math.round((460 / (750 + convertCurrency(1000, 'RSD', 'EUR'))) * 100)}%) | burn: 46.00 EUR/day, forecast unavailable: insufficient data, 21d left`,
        '',
      ].join('\n'),
    });

    const foodRow = result.output?.split('\n').find((line) => line.startsWith('Food:'));
    if (!foodRow) throw new Error('The fixture report must contain its Food row.');
    expect(factsForRow(result, 'Food:')).toEqual(
      (
        [
          ['spent', '150.00', 'EUR'],
          ['limit', '300.00', 'EUR'],
          ['percentage', '50', '%'],
          ['remaining', '150.00', 'EUR'],
          ['burn', '15.50', 'EUR'],
          ['projected', '465.00', 'EUR'],
          ['runway', '10', 'days'],
        ] as const
      ).map(([role, value, currency]) => ({
        role,
        value,
        currency,
        categories: ['Food'],
        periods: ['2026-03'],
        row: foodRow,
      })),
    );
    expect(factsForRow(result, 'Fun:').some((fact) => fact.role === 'runway')).toBe(false);
    expect(
      factsForRow(result, 'Transport:').some(
        (fact) => fact.role === 'projected' || fact.role === 'runway',
      ),
    ).toBe(false);

    const qualified = await executeTool('get_budgets', { category: ['Food', 'Fun'] }, ctx);
    expect(qualified.output).toContain(
      'Total for listed budgets: 270.00 EUR/400.00 EUR (68%) | burn: 27.00 EUR/day, projected: 837.00 EUR, 21d left',
    );
  });

  test('category filter is case-insensitive and shrinks the listed-budget total to the filtered budgets', async () => {
    mockBudgets.getAllBudgetsForMonth.mockImplementation((_g: number, m: string) => [
      budget('Food', 300, 'EUR', m),
      budget('Transport', 200, 'EUR', m),
      budget('Rent', 50, 'EUR', m),
    ]);
    mockExpenses.findByDateRange.mockReturnValue([
      spend(1, 'Food', '2026-03-05', 150),
      spend(2, 'Transport', '2026-03-05', 90),
    ]);

    const result = await executeTool(
      'get_budgets',
      { month: '2026-03', category: ['food', 'RENT'] },
      ctx,
    );

    expect(result.output).toBe(
      [
        'Budgets for 2026-03 (day 10/31):',
        '',
        'Food: 150.00 EUR/300.00 EUR (50%) [OK] | remaining: 150.00 EUR | burn: 15.00 EUR/day, forecast unavailable: insufficient data',
        'Rent: 0.00 EUR/50.00 EUR (0%) [OK] | remaining: 50.00 EUR | burn: 0.00 EUR/day, forecast unavailable: insufficient data',
        '',
        'Total for listed budgets: 150.00 EUR/350.00 EUR (43%) | burn: 15.00 EUR/day, forecast unavailable: insufficient data, 21d left',
        '',
      ].join('\n'),
    );
  });

  test('past month: no burn details, listed-budget total without projection, spending after the month is ignored', async () => {
    mockBudgets.getAllBudgetsForMonth.mockImplementation((_g: number, m: string) => [
      budget('Food', 200, 'EUR', m),
    ]);
    mockExpenses.findByDateRange.mockReturnValue([spend(1, 'Food', '2026-01-20', 50)]);

    const result = await executeTool('get_budgets', { month: '2026-01' }, ctx);

    expect(mockExpenses.findByDateRange).toHaveBeenCalledWith(1, '2026-01-01', '2026-01-31', -1);
    expect(mockGetFinancialSnapshot).not.toHaveBeenCalled();
    expect(
      result.financialFacts?.some((fact) => ['burn', 'projected', 'runway'].includes(fact.role)),
    ).toBe(false);
    expect(
      result.financialFacts?.every(
        (fact) => fact.periods.length === 1 && fact.periods[0] === '2026-01',
      ),
    ).toBe(true);
    expect(result.output).toBe(
      [
        'Budgets for 2026-01 (day 31/31):',
        '',
        'Food: 50.00 EUR/200.00 EUR (25%) [OK] | remaining: 150.00 EUR',
        '',
        'Total for listed budgets: 50.00 EUR/200.00 EUR (25%)',
        '',
      ].join('\n'),
    );
  });

  test('zero limits retain factual spending without implying an exceeded limit or utilization', async () => {
    mockBudgets.getAllBudgetsForMonth.mockImplementation((_g: number, m: string) => [
      budget('Food', 0, 'EUR', m),
    ]);
    mockExpenses.findByDateRange.mockReturnValue([spend(1, 'Food', '2026-01-20', 50)]);

    const result = await executeTool('get_budgets', { month: '2026-01' }, ctx);

    expect(result.output).toContain(
      'Food: recorded spending: 50.00 EUR [DISABLED] | no active limit',
    );
    expect(result.output).toContain('Total recorded spending for all listed categories: 50.00 EUR');
    expect(result.output).not.toContain('remaining:');
    expect(result.output).not.toContain('/0.00 EUR');
  });

  test('listed-budget total is shown in the group default currency', async () => {
    const group = mockGroups.findById();
    if (!group) throw new Error('fixture group missing');
    mockGroups.findById.mockReturnValue({ ...group, default_currency: 'USD' });
    mockBudgets.getAllBudgetsForMonth.mockImplementation((_g: number, m: string) => [
      budget('Food', 200, 'EUR', m),
    ]);
    mockExpenses.findByDateRange.mockReturnValue([spend(1, 'Food', '2026-01-20', 50)]);

    const result = await executeTool('get_budgets', { month: '2026-01' }, ctx);

    const spentUsd = convertCurrency(50, 'EUR', 'USD');
    const limitUsd = convertCurrency(200, 'EUR', 'USD');
    expect(result.output).toContain(
      `Total for listed budgets: ${formatAmount(spentUsd, 'USD', true)}/${formatAmount(limitUsd, 'USD', true)} (25%)`,
    );
  });

  test.each([
    ['EUR', 3, 0.01, '0.05 EUR', 20, '0.05 EUR'],
    ['OMR', 1, 0.001, '0.007 OMR', 14, '0.008 OMR'],
  ] as const)('rounds %s limit and qualified forecast totals only after direct conversion and aggregation', async (currency, rsdLimit, spent, total, percentage, projected) => {
    const group = mockGroups.findById();
    if (!group) throw new Error('fixture group missing');
    mockGroups.findById.mockReturnValue({ ...group, default_currency: currency });
    mockBudgets.getAllBudgetsForMonth.mockReturnValue([
      budget('Food', rsdLimit, 'RSD', '2026-03'),
      budget('Transport', rsdLimit, 'RSD', '2026-03'),
    ]);
    mockExpenses.findByDateRange.mockReturnValue([
      makeExpense({
        category: 'Food',
        date: '2026-03-05',
        amount: spent,
        currency,
        eur_amount: currency === 'EUR' ? spent : 0,
      }),
    ]);
    mockGetFinancialSnapshot.mockReturnValue({
      technicalAnalysis: null,
      burnRates: ['Food', 'Transport'].map((category) => ({
        category,
        daily_burn_rate: 0.1,
        projected_total: rsdLimit,
        forecast_available: true,
        runway_days: 20,
      })),
    });

    const result = await executeTool('get_budgets', {}, ctx);

    expect(result.output).toContain(
      `Total for listed budgets: ${formatAmount(spent, currency, true)}/${total} (${percentage}%)`,
    );
    // Native spending remains even when its EUR normalization rounded to zero.
    expect(result.output).toContain(`projected: ${projected}, 21d left`);
    const totalFacts = factsForRow(result, 'Total for listed budgets:');
    expect(totalFacts.find((fact) => fact.role === 'projected')).toMatchObject({
      value: projected.split(' ')[0],
      currency,
      categories: ['Food', 'Transport'],
      periods: ['2026-03'],
    });
  });

  test('single month without budgets', async () => {
    const result = await executeTool('get_budgets', { month: '2026-01' }, ctx);

    expect(result).toEqual({
      success: true,
      output: 'No budgets set for 2026-01.',
      financialFacts: [],
    });
    expect(mockExpenses.findByDateRange).not.toHaveBeenCalled();
  });

  test('category filter that matches nothing reports no budgets', async () => {
    mockBudgets.getAllBudgetsForMonth.mockImplementation((_g: number, m: string) => [
      budget('Food', 200, 'EUR', m),
    ]);

    const result = await executeTool('get_budgets', { month: '2026-01', category: 'Pets' }, ctx);

    expect(result).toEqual({
      success: true,
      output: 'No budgets set for 2026-01.',
      financialFacts: [],
    });
  });

  test('burn rates are only requested when the current month is in the list', async () => {
    mockBudgets.getAllBudgetsForMonth.mockImplementation((_g: number, m: string) => [
      budget('Food', 200, 'EUR', m),
    ]);

    await executeTool('get_budgets', { month: ['2026-01', '2026-02'] }, ctx);
    expect(mockGetFinancialSnapshot).not.toHaveBeenCalled();

    await executeTool('get_budgets', { month: ['2026-02', '2026-03'] }, ctx);
    expect(mockGetFinancialSnapshot).toHaveBeenCalledWith(1);
  });

  test('batch: per-month sections and total exclude unbudgeted categories', async () => {
    mockBudgets.getAllBudgetsForMonth.mockImplementation((_g: number, m: string) =>
      m === '2026-02' ? [] : [budget('Food', 200, 'EUR', m)],
    );
    mockExpenses.findByDateRange.mockImplementation((_g: number, start: string): Expense[] => {
      if (start === '2026-01-01') {
        return [spend(1, 'Food', '2026-01-05', 50), spend(2, 'Other', '2026-01-06', 25)];
      }
      return [spend(3, 'Food', '2026-03-02', 100)];
    });

    const result = await executeTool(
      'get_budgets',
      { month: ['2026-01', '2026-02', '2026-03'] },
      ctx,
    );

    expect(result.output).toBe(
      [
        '=== 2026-01 ===',
        'Food: 50.00 EUR/200.00 EUR (25%) [OK] | remaining: 150.00 EUR',
        '',
        '=== 2026-02 ===',
        'No budgets set.',
        '',
        '=== 2026-03 ===',
        'Food: 100.00 EUR/200.00 EUR (50%) [OK] | remaining: 100.00 EUR | burn: 10.00 EUR/day, forecast unavailable: insufficient data',
        '',
        // Only listed budgets count: Food 50 + 100; unbudgeted Other 25 is excluded.
        '=== Total for listed budgets (3 months) ===',
        '150.00 EUR',
      ].join('\n'),
    );
  });

  test('batch without any spending has no listed-budget total section', async () => {
    mockBudgets.getAllBudgetsForMonth.mockImplementation((_g: number, m: string) => [
      budget('Food', 200, 'EUR', m),
    ]);

    const result = await executeTool('get_budgets', { month: ['2026-01', '2026-02'] }, ctx);

    expect(result.output).toBe(
      [
        '=== 2026-01 ===',
        'Food: 0.00 EUR/200.00 EUR (0%) [OK] | remaining: 200.00 EUR',
        '',
        '=== 2026-02 ===',
        'Food: 0.00 EUR/200.00 EUR (0%) [OK] | remaining: 200.00 EUR',
        '',
      ].join('\n'),
    );
  });

  test('batch listed-budget total is converted into the group default currency', async () => {
    const group = mockGroups.findById();
    if (!group) throw new Error('fixture group missing');
    mockGroups.findById.mockReturnValue({ ...group, default_currency: 'RSD' });
    mockBudgets.getAllBudgetsForMonth.mockImplementation((_g: number, m: string) => [
      budget('Food', 200, 'EUR', m),
    ]);
    mockExpenses.findByDateRange.mockReturnValue([spend(1, 'Food', '2026-01-20', 50)]);

    const result = await executeTool('get_budgets', { month: ['2026-01', '2026-02'] }, ctx);

    const totalFact = result.financialFacts?.at(-1);
    expect(totalFact).toMatchObject({
      role: 'total',
      currency: 'RSD',
      categories: ['Food'],
      periods: ['2026-01', '2026-02'],
    });
    expect(totalFact?.row).toBe(result.output?.split('\n').at(-1));
    // Each month's query returns the same 50 EUR, so two months add up to 100 EUR.
    expect(
      result.output?.endsWith(
        `=== Total for listed budgets (2 months) ===\n${formatAmount(convertCurrency(100, 'EUR', 'RSD'), 'RSD', true)}`,
      ),
    ).toBe(true);
  });
});
