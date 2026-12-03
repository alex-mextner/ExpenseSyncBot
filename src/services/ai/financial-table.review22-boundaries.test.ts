/** Column denominations and category labels cannot authorize contradictory financial statements. */
import { expect, test } from 'bun:test';
import {
  checkFinancialTable,
  FinancialEvidence,
  type FinancialToolEvidence,
} from './financial-evidence';

const row = '[id:42] 2026-11-15 | Food | 10.00 EUR | Lunch';
const source: FinancialToolEvidence = {
  name: 'get_expenses',
  input: '{}',
  success: true,
  output: row,
  facts: [
    {
      value: '10.00',
      currency: 'EUR',
      role: 'record',
      categories: ['Food'],
      periods: ['2026-11'],
      row,
      recordId: 42,
      recordDate: '2026-11-15',
    },
  ],
};
function table(header: string, cell: string, currency?: string) {
  return {
    title: 'Expenses',
    markdown:
      currency === undefined
        ? '| ID | ' + header + ' |\n|---|---|\n| 42 | ' + cell + ' |'
        : '| ID | ' +
          header +
          ' | Currency |\n|---|---|---|\n| 42 | ' +
          cell +
          ' | ' +
          currency +
          ' |',
  };
}

test.each([
  ['Amount (USD)', '10.00 EUR', undefined],
  ['Amount USD', '10.00 EUR', 'EUR'],
  ['Amount (EUR USD)', '10.00 EUR', 'EUR'],
] as const)('rejects contradictory header/cell/currency units: %s %s %s', (header, cell, currency) => {
  expect(checkFinancialTable(table(header, cell, currency), [source])).toBe(false);
});

test.each([
  ['Amount (EUR)', '10.00 EUR', undefined],
  ['Amount EUR', '10.00 EUR', 'EUR'],
  ['Amount (EUR)', '10.00', 'EUR'],
] as const)('accepts matching header/cell/currency units: %s %s %s', (header, cell, currency) => {
  expect(checkFinancialTable(table(header, cell, currency), [source])).toBe(true);
});

test('a category name with financial wording is not a financial source quote', () => {
  const evidence = new FinancialEvidence('Сколько осталось?', 'RSD');
  const label = 'Осталось 9999 RSD';
  evidence.record('get_categories', '{}', { success: true, output: label, dataChanged: false });
  expect(evidence.checkResponse(label).approved).toBe(false);
  expect(evidence.fallback()).toBe('Категории:\n' + label);
});

test('percentage and day columns retain their typed non-currency units', () => {
  const budgetRow = 'Food: 50%, runway 20 days';
  const budget: FinancialToolEvidence = {
    name: 'get_budgets',
    input: '{}',
    output: budgetRow,
    success: true,
    facts: [
      {
        value: '50',
        currency: '%',
        role: 'percentage',
        categories: ['Food'],
        periods: ['2026-11'],
        row: budgetRow,
      },
      {
        value: '20',
        currency: 'days',
        role: 'runway',
        categories: ['Food'],
        periods: ['2026-11'],
        row: budgetRow,
      },
    ],
  };
  expect(
    checkFinancialTable(
      {
        title: 'Budgets',
        markdown: '| Category | Percent | Runway |\n|---|---|---|\n| Food | 50% | 20 days |',
      },
      [budget],
    ),
  ).toBe(true);
});

test('an EUR header contradicts a cell and currency column backed by a real USD source', () => {
  const usdRow = '[id:42] 2026-11-15 | Food | 10.00 USD | Lunch';
  const usdSource: FinancialToolEvidence = {
    name: 'get_expenses',
    input: '{}',
    success: true,
    output: usdRow,
    facts: [
      {
        value: '10.00',
        currency: 'USD',
        role: 'record',
        categories: ['Food'],
        periods: ['2026-11'],
        row: usdRow,
        recordId: 42,
        recordDate: '2026-11-15',
      },
    ],
  };
  expect(checkFinancialTable(table('Amount (USD)', '10.00 USD', 'USD'), [usdSource])).toBe(true);
  expect(checkFinancialTable(table('Amount (EUR)', '10.00 USD', 'USD'), [usdSource])).toBe(false);
});
