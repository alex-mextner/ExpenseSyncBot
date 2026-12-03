/** Budget utilization excludes disabled limits; full recorded spending keeps its own scope. */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import Big from 'big.js';
import type { Budget, Expense } from '../../database/types';
import { makeExpense } from '../../test-utils/fixtures';
import { formatAmount } from '../currency/converter';
import {
  ctx,
  executeTool,
  mockBudgets,
  mockExpenses,
  mockGetFinancialSnapshot,
  resetAllMocks,
} from './tool-executor.test-support';

function budget(category: string, limit: number, month = '2026-03'): Budget {
  return {
    id: 1,
    group_id: 1,
    category,
    month,
    limit_amount: limit,
    currency: 'EUR',
    created_at: '',
    updated_at: '',
  };
}

function expense(category: string, amount: number, date = '2026-03-05'): Expense {
  return makeExpense({ category, amount, eur_amount: amount, currency: 'EUR', date });
}

function forecast(category: string, projected: number) {
  return {
    category,
    projected_total: projected,
    daily_burn_rate: 10,
    forecast_available: true,
    runway_days: 20,
  };
}

function line(output: string | undefined, prefix: string): string {
  const found = output?.split('\n').find((item) => item.startsWith(prefix));
  expect(found).toBeString();
  return found ?? '';
}

beforeEach(() => {
  resetAllMocks();
  setSystemTime(new Date(2026, 2, 10, 12));
  mockGetFinancialSnapshot.mockReset();
  mockGetFinancialSnapshot.mockReturnValue({ technicalAnalysis: null, burnRates: [] });
});
afterEach(() => setSystemTime());

describe('budget scope source regressions', () => {
  test.each([
    0, -10,
  ])('a disabled %s limit cannot inflate active utilization or create a negative balance', async (disabledLimit) => {
    mockBudgets.getAllBudgetsForMonth.mockReturnValue([
      budget('Food', 300),
      budget('Rent', disabledLimit),
    ]);
    mockExpenses.findByDateRange.mockReturnValue([
      expense('Food', 100),
      expense('Rent', 1000),
      expense('Unlisted', 2000),
    ]);
    mockGetFinancialSnapshot.mockReturnValue({
      technicalAnalysis: null,
      burnRates: [forecast('Food', 250)],
    });

    const result = await executeTool('get_budgets', {}, ctx);
    const percentage = new Big(100).div(300).times(100).round(0).toNumber();
    const allRecorded = new Big(100).plus(1000).toNumber();
    expect(line(result.output, 'Total for active listed budgets:')).toContain(
      `100.00 EUR/300.00 EUR (${percentage}%)`,
    );
    expect(line(result.output, 'Total for active listed budgets:')).toContain(
      'projected: 250.00 EUR',
    );
    expect(line(result.output, 'Rent:')).toBe(
      'Rent: recorded spending: 1000.00 EUR [DISABLED] | no active limit',
    );
    expect(result.output).toContain('Recorded spending in disabled budget categories: 1000.00 EUR');
    expect(result.output).toContain(
      `Total recorded spending for all listed categories: ${formatAmount(allRecorded, 'EUR', true)}`,
    );
    expect(result.output).not.toContain('remaining: -1000.00 EUR');
    expect(result.output).not.toContain('Unlisted');
  });

  test('all disabled budgets retain actual spending without claiming budget utilization', async () => {
    mockBudgets.getAllBudgetsForMonth.mockReturnValue([budget('Rent', 0)]);
    mockExpenses.findByDateRange.mockReturnValue([expense('Rent', 1000)]);
    const result = await executeTool('get_budgets', {}, ctx);
    expect(result.output).toContain(
      'Rent: recorded spending: 1000.00 EUR [DISABLED] | no active limit',
    );
    expect(result.output).toContain(
      'Total recorded spending for all listed categories: 1000.00 EUR',
    );
    expect(result.output).toContain('Forecast unavailable: no active budgets');
    expect(result.output).not.toContain('/0.00 EUR');
    expect(result.output).not.toContain('remaining:');
    expect(result.output).not.toContain('projected:');
  });

  test('future-dated active rows keep full facts and withhold incompatible category and total forecasts', async () => {
    mockBudgets.getAllBudgetsForMonth.mockReturnValue([
      budget('Food', 1000),
      budget('Transport', 100),
    ]);
    mockExpenses.findByDateRange.mockReturnValue([
      expense('Food', 200),
      expense('Food', 500, '2026-03-25'),
      expense('Transport', 40),
    ]);
    mockGetFinancialSnapshot.mockReturnValue({
      technicalAnalysis: null,
      burnRates: [forecast('Food', 450), forecast('Transport', 80)],
    });
    const result = await executeTool('get_budgets', {}, ctx);
    const food = line(result.output, 'Food:');
    const total = line(result.output, 'Total for listed budgets:');
    expect(food).toContain(
      `${formatAmount(new Big(200).plus(500).toNumber(), 'EUR', true)}/1000.00 EUR`,
    );
    expect(total).toContain(
      `${formatAmount(new Big(200).plus(500).plus(40).toNumber(), 'EUR', true)}/1100.00 EUR`,
    );
    for (const affected of [food, total]) {
      expect(affected).toContain('forecast unavailable: future-dated recorded spending');
      expect(affected).not.toContain('projected:');
      expect(affected).not.toContain('runway:');
      expect(affected).not.toContain('burn:');
      expect(
        result.financialFacts
          ?.filter((fact) => fact.row === affected)
          .some((fact) => ['burn', 'projected', 'runway'].includes(fact.role)),
      ).toBe(false);
    }
    expect(line(result.output, 'Transport:')).toContain('projected: 80.00 EUR');
    expect(
      result.financialFacts?.find(
        (fact) => fact.row === line(result.output, 'Transport:') && fact.role === 'projected',
      ),
    ).toMatchObject({
      value: '80.00',
      currency: 'EUR',
      categories: ['Transport'],
      periods: ['2026-03'],
    });
    expect(mockExpenses.findByDateRange).toHaveBeenCalledWith(1, '2026-03-01', '2026-03-31', -1);
  });

  test('future-dated disabled spending does not suppress an unrelated active forecast', async () => {
    mockBudgets.getAllBudgetsForMonth.mockReturnValue([budget('Food', 300), budget('Rent', 0)]);
    mockExpenses.findByDateRange.mockReturnValue([
      expense('Food', 100),
      expense('Rent', 1000, '2026-03-25'),
    ]);
    mockGetFinancialSnapshot.mockReturnValue({
      technicalAnalysis: null,
      burnRates: [forecast('Food', 250)],
    });
    const result = await executeTool('get_budgets', {}, ctx);
    expect(line(result.output, 'Total for active listed budgets:')).toContain(
      'projected: 250.00 EUR',
    );
    expect(result.output).toContain('Recorded spending in disabled budget categories: 1000.00 EUR');
    expect(result.output).not.toContain('future-dated recorded spending');
  });

  test("batch factual totals preserve each month's active and disabled category membership", async () => {
    mockBudgets.getAllBudgetsForMonth.mockImplementation((_group: number, month: string) => [
      budget('Food', month === '2026-01' ? 100 : 0, month),
      budget('Rent', month === '2026-01' ? 0 : 1000, month),
    ]);
    mockExpenses.findByDateRange.mockImplementation((_group: number, start: string) =>
      start === '2026-01-01'
        ? [expense('Food', 40, '2026-01-05'), expense('Rent', 700, '2026-01-05')]
        : [expense('Food', 50, '2026-02-05'), expense('Rent', 800, '2026-02-05')],
    );
    const result = await executeTool('get_budgets', { month: ['2026-01', '2026-02'] }, ctx);
    expect(result.output).toContain(
      `Active budget spending: ${formatAmount(new Big(40).plus(800).toNumber(), 'EUR', true)}`,
    );
    expect(result.output).toContain(
      `Disabled budget category spending: ${formatAmount(new Big(700).plus(50).toNumber(), 'EUR', true)}`,
    );
    expect(result.output).toContain(
      `=== Total for listed budgets (2 months) ===\n${formatAmount(new Big(40).plus(700).plus(50).plus(800).toNumber(), 'EUR', true)}`,
    );
  });
});
