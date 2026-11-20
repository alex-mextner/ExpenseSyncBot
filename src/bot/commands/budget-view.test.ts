// Tests for the rich-text /budget view: Russian month, aligned <pre> table, totals, markers, 4096 split

import { mock } from 'bun:test';
import Big from 'big.js';
import type { CurrencyCode } from '../../config/constants';
import { createMockLogger } from '../../test-utils/mocks/logger';

interface BudgetStub {
  category: string;
  limit_amount: number;
  currency: CurrencyCode;
}

const mockExpenses = {
  getCategoryCurrencyTotals: mock(
    (
      _groupId: number,
      _from: string,
      _to: string,
    ): Array<{
      category: string;
      currency: CurrencyCode;
      amount: number;
      eur_amount: number;
    }> => [],
  ),
};
const mockBudgets = {
  getAllBudgetsForMonth: mock((_groupId: number, _month: string): BudgetStub[] => []),
};
const mockGroups = {
  findById: mock((_id: number) => ({ id: 1, default_currency: 'EUR' as CurrencyCode })),
};

mock.module('../../database', () => ({
  database: { expenses: mockExpenses, budgets: mockBudgets, groups: mockGroups },
}));

const logMock = createMockLogger();
mock.module('../../utils/logger', () => ({ createLogger: () => logMock, logger: logMock }));

const snapshotMock = mock((_groupId: number): { technicalAnalysis: unknown } => ({
  technicalAnalysis: null,
}));
mock.module('../../services/analytics/spending-analytics', () => ({
  spendingAnalytics: { getFinancialSnapshot: snapshotMock },
}));

import { beforeEach, describe, expect, it } from 'bun:test';
import { formatBudgetProgress } from './budget-view';

const OCTOBER = new Date('2026-10-15T12:00:00Z');

function budget(category: string, limit: number, currency: CurrencyCode = 'EUR'): BudgetStub {
  return { category, limit_amount: limit, currency };
}

function render(now: Date = OCTOBER): { messages: string[]; hasBudgets: boolean } {
  return formatBudgetProgress(1, now);
}

function allText(): string {
  return render().messages.join('\n');
}

function tableRows(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.replace(/<\/?pre>/g, ''))
    .filter((line) => line.includes(' / ') && /[🟢🟡🔴⚪]/u.test(line));
}

beforeEach(() => {
  mockExpenses.getCategoryCurrencyTotals.mockReset();
  mockExpenses.getCategoryCurrencyTotals.mockReturnValue([]);
  mockBudgets.getAllBudgetsForMonth.mockReset();
  mockBudgets.getAllBudgetsForMonth.mockReturnValue([]);
  snapshotMock.mockReset();
  snapshotMock.mockReturnValue({ technicalAnalysis: null });
  mockGroups.findById.mockReset();
  mockGroups.findById.mockReturnValue({ id: 1, default_currency: 'EUR' });
  logMock.error.mockClear();
  logMock.warn.mockClear();
});

describe('formatBudgetProgress', () => {
  it('reports no budgets with the localized month', () => {
    const result = render();
    expect(result.hasBudgets).toBe(false);
    expect(result.messages.join('\n')).toContain('Бюджеты не установлены');
    expect(result.messages.join('\n')).toContain('октябрь 2026');
  });

  it('uses Russian month names, not English ones', () => {
    mockBudgets.getAllBudgetsForMonth.mockReturnValue([budget('Food', 500)]);
    const september = formatBudgetProgress(1, new Date('2026-09-02T12:00:00Z')).messages.join('\n');
    expect(september).toContain('сентябрь 2026');
    expect(september).not.toContain('September');
    expect(allText()).toContain('<b>');
  });

  it('renders categories inside an HTML <pre> table with matching tags', () => {
    mockBudgets.getAllBudgetsForMonth.mockReturnValue([budget('Food', 500), budget('Rent', 900)]);
    const text = allText();
    expect(text.match(/<pre>/g)?.length).toBe(text.match(/<\/pre>/g)?.length);
    expect(text).toContain('<pre>');
    expect(tableRows(text)).toHaveLength(2);
  });

  it('aligns the amount separator across rows', () => {
    mockBudgets.getAllBudgetsForMonth.mockReturnValue([
      budget('Food', 500),
      budget('Transportation costs', 1200),
      budget('Hi', 50),
    ]);
    mockExpenses.getCategoryCurrencyTotals.mockReturnValue([
      { category: 'Food', currency: 'EUR', amount: 77, eur_amount: 77 },
    ]);
    const rows = tableRows(allText());
    const positions = rows.map((row) => row.indexOf(' / '));
    expect(rows).toHaveLength(3);
    expect(new Set(positions).size).toBe(1);
  });

  it('escapes HTML in category names', () => {
    mockBudgets.getAllBudgetsForMonth.mockReturnValue([budget('R&D <b>', 100)]);
    const text = allText();
    expect(text).toContain('R&amp;D &lt;b&gt;');
    expect(text).not.toContain('R&D <b>');
  });

  it('shows per-currency totals plus a combined line for mixed currencies', () => {
    mockBudgets.getAllBudgetsForMonth.mockReturnValue([
      budget('Food', 500, 'EUR'),
      budget('Taxi', 20000, 'RSD'),
    ]);
    mockExpenses.getCategoryCurrencyTotals.mockReturnValue([
      { category: 'Food', currency: 'EUR', amount: 50, eur_amount: 50 },
      { category: 'Taxi', currency: 'RSD', amount: 1900, eur_amount: 16.33 },
      { category: 'Unbudgeted', currency: 'RSD', amount: 9000, eur_amount: 77.4 },
    ]);
    const text = allText();
    const taxiRow = tableRows(text).find((row) => row.includes('Taxi'));
    expect(taxiRow).toContain('1900.00');
    expect(text).not.toContain('Unbudgeted');
    expect(mockExpenses.getCategoryCurrencyTotals).toHaveBeenCalledWith(
      1,
      '2026-10-01',
      '2026-10-31',
    );
    expect(text).toContain('Итого активные EUR');
    expect(text).toContain('Итого активные RSD');
    expect(text).toContain('Всего активные');
  });

  it.each([
    [0.29, 0.4, 73],
    [1.15, 2, 58],
  ] as const)('keeps the shared decimal percentage in per-currency totals (%s / %s)', (spent, limit, percentage) => {
    mockBudgets.getAllBudgetsForMonth.mockReturnValue([
      budget('Food', limit, 'EUR'),
      budget('Taxi', 0.01, 'RSD'),
    ]);
    mockExpenses.getCategoryCurrencyTotals.mockReturnValue([
      { category: 'Food', currency: 'EUR', amount: spent, eur_amount: spent },
    ]);
    const text = allText();
    const subtotal = text.split('\n').find((line) => line.includes('Итого активные EUR'));
    const combined = text.split('\n').find((line) => line.includes('Всего активные'));
    // The unused RSD limit rounds to zero EUR; both lines show identical EUR amounts.
    for (const line of [subtotal, combined]) {
      expect(line).toContain(spent.toFixed(2));
      expect(line).toContain(limit.toFixed(2));
      expect(line).toContain(`${percentage}%`);
    }
  });

  it('mixed-currency grand total preserves original amounts in the display currency', () => {
    mockGroups.findById.mockReturnValue({ id: 1, default_currency: 'RSD' });
    mockBudgets.getAllBudgetsForMonth.mockReturnValue([
      budget('Food', 100, 'EUR'),
      budget('Taxi', 10_000, 'RSD'),
    ]);
    mockExpenses.getCategoryCurrencyTotals.mockReturnValue([
      { category: 'Food', currency: 'RSD', amount: 1901, eur_amount: 16.35 },
      { category: 'Taxi', currency: 'EUR', amount: 10, eur_amount: 10 },
      { category: 'Unbudgeted', currency: 'RSD', amount: 9000, eur_amount: 77.4 },
    ]);
    // Oracle uses original RSD plus the foreign EUR subtotal; never the rounded Food budget row.
    const expectedSpent = new Big(1901).plus(new Big(10).div('0.0086')).round(2).toFixed(2);
    const expectedLimit = new Big(100).div('0.0086').plus(10_000).round(2).toFixed(2);
    const combined = allText()
      .split('\n')
      .find((line) => line.includes('Всего'));
    expect(combined).toContain('RSD');
    expect(combined).toContain(expectedSpent);
    expect(combined).toContain(expectedLimit);
  });

  it('does not add a combined line for a single currency', () => {
    mockBudgets.getAllBudgetsForMonth.mockReturnValue([budget('Food', 500), budget('Rent', 900)]);
    const text = allText();
    expect(text).toContain('Итого активные EUR');
    expect(text).not.toContain('Всего');
  });

  it('orders rows by usage percentage, highest first', () => {
    mockBudgets.getAllBudgetsForMonth.mockReturnValue([budget('Low', 1000), budget('High', 100)]);
    mockExpenses.getCategoryCurrencyTotals.mockReturnValue([
      { category: 'Low', currency: 'EUR', amount: 100, eur_amount: 100 },
      { category: 'High', currency: 'EUR', amount: 90, eur_amount: 90 },
    ]);
    const text = allText();
    expect(text.indexOf('High')).toBeLessThan(text.indexOf('Low'));
  });

  it('marks under-limit, warning and exceeded budgets differently', () => {
    mockBudgets.getAllBudgetsForMonth.mockReturnValue([
      budget('Calm', 100),
      budget('Warn', 100),
      budget('Over', 100),
    ]);
    mockExpenses.getCategoryCurrencyTotals.mockReturnValue([
      { category: 'Calm', currency: 'EUR', amount: 10, eur_amount: 10 },
      { category: 'Warn', currency: 'EUR', amount: 95, eur_amount: 95 },
      { category: 'Over', currency: 'EUR', amount: 150, eur_amount: 150 },
    ]);
    const rows = tableRows(allText());
    expect(rows.find((r) => r.includes('Calm'))).toContain('🟢');
    expect(rows.find((r) => r.includes('Warn'))).toContain('🟡');
    expect(rows.find((r) => r.includes('Over'))).toContain('🔴');
  });

  it('active-only totals and disabled rows retain their own factual scopes', () => {
    mockBudgets.getAllBudgetsForMonth.mockReturnValue([budget('Food', 100), budget('Rent', 0)]);
    mockExpenses.getCategoryCurrencyTotals.mockReturnValue([
      { category: 'Food', currency: 'EUR', amount: 50, eur_amount: 50 },
      { category: 'Rent', currency: 'EUR', amount: 1000, eur_amount: 1000 },
      { category: 'Unlisted', currency: 'EUR', amount: 2000, eur_amount: 2000 },
    ]);
    const text = allText();
    const active = text.split('\n').find((line) => line.includes('Итого активные EUR'));
    expect(active).toContain('50.00');
    expect(active).toContain('100.00');
    expect(active).toContain('50%');
    const disabled = tableRows(text).find((row) => row.includes('Rent'));
    expect(disabled).toContain('⚪');
    expect(disabled).toContain('1000.00');
    expect(disabled).toContain('выкл.');
    expect(disabled).not.toContain('🔴');
    expect(disabled).not.toContain('%');
    expect(text).toContain('Расходы в отключённых категориях: 1000.00 EUR');
    expect(text).toContain(
      `Всего записано по указанным категориям: ${new Big(50).plus(1000).toFixed(2)} EUR`,
    );
    expect(text).not.toContain('Unlisted');
  });

  it('all disabled budgets retain recorded amounts without active utilization', () => {
    mockBudgets.getAllBudgetsForMonth.mockReturnValue([budget('Rent', 0)]);
    mockExpenses.getCategoryCurrencyTotals.mockReturnValue([
      { category: 'Rent', currency: 'EUR', amount: 1000, eur_amount: 1000 },
    ]);
    const text = allText();
    expect(text).toContain('Активные бюджеты не установлены.');
    expect(text).toContain('Расходы в отключённых категориях: 1000.00 EUR');
    expect(text).toContain('Всего записано по указанным категориям: 1000.00 EUR');
    const disabled = tableRows(text).find((row) => row.includes('Rent'));
    expect(disabled).toContain('⚪');
    expect(disabled).toContain('1000.00');
    expect(disabled).toContain('выкл.');
    expect(disabled).not.toContain('🔴');
    expect(disabled).not.toContain('%');
    expect(text).not.toContain('Итого активные');
  });

  it('shows 0% when nothing was spent', () => {
    mockBudgets.getAllBudgetsForMonth.mockReturnValue([budget('Food', 1000)]);
    expect(allText()).toContain('0%');
  });

  it('adds forecast insights for categories heading over budget', () => {
    mockBudgets.getAllBudgetsForMonth.mockReturnValue([budget('Food', 100)]);
    snapshotMock.mockReturnValue({
      technicalAnalysis: {
        categories: [
          {
            category: 'Food',
            forecasts: { ensemble: 150 },
            trend: { direction: 'rising', confidence: 0.9 },
            anomaly: { isAnomaly: false },
          },
        ],
      },
    });
    expect(allText()).toContain('Прогноз');
  });

  it('splits long output into valid messages under 4096 characters', () => {
    const many = Array.from({ length: 220 }, (_, i) =>
      budget(`Category <${i}> with a very long name & more`, 100 + i),
    );
    mockBudgets.getAllBudgetsForMonth.mockReturnValue(many);
    const result = render();
    expect(result.messages.length).toBeGreaterThan(1);
    for (const message of result.messages) {
      expect(message.length).toBeLessThanOrEqual(4096);
      expect(message.match(/<pre>/g)?.length ?? 0).toBe(message.match(/<\/pre>/g)?.length ?? 0);
    }
    expect(result.messages.join('\n')).toContain('Category &lt;219&gt;');
  });

  it('does not log errors on the happy path', () => {
    mockBudgets.getAllBudgetsForMonth.mockReturnValue([budget('Food', 500)]);
    render();
    expect(logMock.error).not.toHaveBeenCalled();
    expect(logMock.warn).not.toHaveBeenCalled();
  });
});
