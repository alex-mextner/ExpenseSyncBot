/** Actual expense reports retain filter, page and native-currency subtotal scope. */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type { Expense } from '../../database/types';
import { makeExpense } from '../../test-utils/fixtures';
import { createMockLogger } from '../../test-utils/mocks/logger';

const log = createMockLogger();
mock.module('../../utils/logger.ts', () => ({ createLogger: () => log, logger: log }));
const { ctx, executeTool, mockExpenses, resetAllMocks } = await import(
  './tool-executor.test-support'
);
const { checkFinancialTable, FinancialEvidence } = await import('./financial-evidence');

beforeEach(() => {
  resetAllMocks();
  log.warn.mockClear();
  log.error.mockClear();
});
afterEach(() => {
  expect(log.warn).not.toHaveBeenCalled();
  expect(log.error).not.toHaveBeenCalled();
});

function expenses(rows: Expense[]) {
  mockExpenses.findByDateRange.mockImplementation((groupId, start, end) => {
    expect(groupId).toBe(ctx.groupId);
    return rows.filter((row) => row.date >= start && row.date <= end);
  });
}

async function report(input: {
  period: string | string[];
  category?: string;
  summary_only?: boolean;
  currency?: string;
  page_size?: number;
}) {
  const result = await executeTool('get_expenses', input, ctx);
  expect(result.success).toBe(true);
  if (!result.output) throw new Error('Expected the actual expense report');
  const evidence = new FinancialEvidence('Покажи расходы.');
  evidence.record('get_expenses', JSON.stringify(input), result);
  return { result, evidence };
}

function filteredRows() {
  return [
    makeExpense({ id: 801, date: '2026-11-15', category: 'Food', amount: 150, eur_amount: 150 }),
    makeExpense({ id: 802, date: '2026-11-14', category: 'Taxi', amount: 70, eur_amount: 70 }),
  ];
}

test.each([
  true,
  false,
])('filtered expense totals retain their category scope with summary_only=%s', async (summary_only) => {
  expenses(filteredRows());
  const whole = await report({ period: '2026-11', summary_only });
  expect(
    whole.evidence.checkResponse('Всего за 2026-11 по всем категориям: 220.00 EUR.').approved,
  ).toBe(true);

  const filtered = await report({ period: '2026-11', category: 'food', summary_only });
  expect(filtered.result.output).toContain('150.00 EUR');
  expect(filtered.result.output).not.toContain('Taxi');
  expect(filtered.evidence.checkResponse('Итого Food за 2026-11: 150.00 EUR.').approved).toBe(true);
  expect(filtered.evidence.checkResponse('Итого Food за 2026-10: 150.00 EUR.').approved).toBe(
    false,
  );
  expect(
    filtered.evidence.checkResponse('Всего за 2026-11 по всем категориям: 150.00 EUR.').approved,
  ).toBe(false);
});

test('a filtered detail total in the default currency keeps its filter', async () => {
  expenses(filteredRows());
  const { result, evidence } = await report({
    period: '2026-11',
    category: 'Food',
    currency: 'USD',
  });
  expect(result.output).toContain('(= 150.00 EUR)');
  expect(evidence.checkResponse('Итого Food за 2026-11: 150.00 EUR.').approved).toBe(true);
  expect(evidence.checkResponse('Всего за 2026-11 по всем категориям: 150.00 EUR.').approved).toBe(
    false,
  );
});

test('filtered multi-period overall statistics retain the category scope', async () => {
  expenses([
    ...filteredRows(),
    makeExpense({ id: 803, date: '2026-10-15', category: 'Food', amount: 100, eur_amount: 100 }),
    makeExpense({ id: 804, date: '2026-10-14', category: 'Taxi', amount: 50, eur_amount: 50 }),
  ]);
  const { result, evidence } = await report({
    period: ['2026-10', '2026-11'],
    category: 'Food',
    summary_only: true,
  });
  expect(result.output).toContain('=== Overall ===\nTotal: 250.00 EUR');
  expect(evidence.checkResponse('Итого Food за 2026-10 и 2026-11: 250.00 EUR.').approved).toBe(
    true,
  );
  expect(evidence.checkResponse('Общий итог за 2026-10 и 2026-11: 250.00 EUR.').approved).toBe(
    false,
  );
});

test('page statistics cannot replace the whole-period total and preserve row binding', async () => {
  expenses([
    makeExpense({ id: 801, date: '2026-11-15', category: 'Food', amount: 20, eur_amount: 20 }),
    makeExpense({ id: 802, date: '2026-11-14', category: 'Taxi', amount: 30, eur_amount: 30 }),
    makeExpense({ id: 803, date: '2026-11-13', category: 'Books', amount: 70, eur_amount: 70 }),
  ]);
  const { result, evidence } = await report({ period: '2026-11', page_size: 2 });
  expect(result.output).toContain('Total for all 3 expenses: 120.00 EUR');
  expect(result.output).toContain('=== Stats (this page only, not the total) ===');
  expect(result.output).toContain('total: 50.00 EUR');
  expect(evidence.checkResponse('Итого за 2026-11: 120.00 EUR.').approved).toBe(true);
  expect(evidence.checkResponse('На показанной странице: 50.00 EUR за 2026-11.').approved).toBe(
    true,
  );
  const table = (date: string, category: string) => ({
    title: 'Expenses',
    markdown: `| ID | Date | Category | Amount |
| --- | --- | --- | --- |
| 801 | ${date} | ${category} | 20.00 EUR |`,
  });
  expect(checkFinancialTable(table('2026-11-15', 'Food'), evidence.current())).toBe(true);
  expect(checkFinancialTable(table('2026-11-14', 'Food'), evidence.current())).toBe(false);
  expect(checkFinancialTable(table('2026-11-15', 'Taxi'), evidence.current())).toBe(false);
  expect(evidence.checkResponse('Итого за 2026-11: 50.00 EUR.').approved).toBe(false);
});

test('a native-currency subtotal is copyable but cannot claim full category spending', async () => {
  expenses([
    makeExpense({ id: 801, date: '2026-11-15', category: 'Food', amount: 100, eur_amount: 100 }),
    makeExpense({
      id: 802,
      date: '2026-11-14',
      category: 'Food',
      amount: 60,
      currency: 'USD',
      eur_amount: 50,
    }),
  ]);
  const { result, evidence } = await report({ period: '2026-11', summary_only: true });
  expect(result.output).toContain('Food: 150.00 EUR (2 ops) [100.00 EUR, 60.00 USD]');
  expect(evidence.checkResponse('На Food потрачено 150.00 EUR за 2026-11.').approved).toBe(true);
  expect(evidence.checkResponse('Food: 60.00 USD за 2026-11.').approved).toBe(true);
  expect(evidence.checkResponse('На Food потрачено 60.00 USD за 2026-11.').approved).toBe(false);
});
