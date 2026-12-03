/** Titles and captions cannot contradict a fully source-backed expense row. */
import { expect, test } from 'bun:test';
import { checkFinancialTable, type FinancialToolEvidence } from './financial-evidence';

const evidence: FinancialToolEvidence[] = [
  {
    name: 'get_expenses',
    input: '{}',
    output: 'Period: 2026-11-01 to 2026-11-30\n[id:42] 2026-11-15 | Food | 10.00 EUR | Lunch',
    success: true,
  },
];
const table = {
  title: 'Expenses',
  markdown:
    '| ID | Категория | Сумма | Валюта | Описание |\n' +
    '|---|---|---|---|---|\n' +
    '| 42 | Food | 10.00 EUR | EUR | Lunch |',
};

test('a supported expense row does not authorize an empty-month claim in its title', () => {
  expect(checkFinancialTable({ ...table, title: 'За 2026-11 расходов не было.' }, evidence)).toBe(
    false,
  );
});

test('a supported expense row does not authorize an empty-month claim in its caption', () => {
  expect(checkFinancialTable({ ...table, caption: 'За 2026-11 расходов не было.' }, evidence)).toBe(
    false,
  );
});

test('a neutral heading preserves a completely source-backed expense row', () => {
  expect(checkFinancialTable(table, evidence)).toBe(true);
});

test('a heading retains the month actually represented by its source-backed expense row', () => {
  expect(checkFinancialTable({ ...table, title: 'Расходы за 2026-11' }, evidence)).toBe(true);
});
