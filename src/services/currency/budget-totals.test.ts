/** Active-limit utilization has matching expense and limit scopes, including native amounts. */
import { expect, test } from 'bun:test';
import Big from 'big.js';
import { type BudgetExpense, buildBudgetTotals } from './budget-totals';

function spent(category: string, amount: number): BudgetExpense {
  return { category, amount, currency: 'EUR', eur_amount: amount };
}

test('disabled and unlisted spending do not change active budget utilization', () => {
  const result = buildBudgetTotals(
    [spent('Food', 100), spent('Rent', 1000), spent('Legacy', 20), spent('Unlisted', 2000)],
    [
      { category: 'Food', limit_amount: 300, currency: 'EUR' },
      { category: 'Rent', limit_amount: 0, currency: 'EUR' },
      { category: 'Legacy', limit_amount: -10, currency: 'EUR' },
    ],
    'EUR',
  );
  expect(result).toEqual({
    totalSpentDisplay: 100,
    totalBudgetDisplay: 300,
    percentage: new Big(100).div(300).times(100).round(0).toNumber(),
  });
});

test('all disabled budgets have no active spending, limit or utilization', () => {
  expect(
    buildBudgetTotals(
      [spent('Rent', 1000)],
      [{ category: 'Rent', limit_amount: 0, currency: 'EUR' }],
      'EUR',
    ),
  ).toEqual({
    totalSpentDisplay: 0,
    totalBudgetDisplay: 0,
    percentage: 0,
  });
});

test('active native spending still uses original amounts independently of disabled currencies', () => {
  expect(
    buildBudgetTotals(
      [
        { category: 'Food', amount: 1900, currency: 'RSD', eur_amount: 16.15 },
        { category: 'Rent', amount: 1000, currency: 'EUR', eur_amount: 1000 },
      ],
      [
        { category: 'Food', limit_amount: 3000, currency: 'RSD' },
        { category: 'Rent', limit_amount: 0, currency: 'EUR' },
      ],
      'RSD',
    ),
  ).toEqual({
    totalSpentDisplay: 1900,
    totalBudgetDisplay: 3000,
    percentage: new Big(1900).div(3000).times(100).round(0).toNumber(),
  });
});

test.each([
  [0.29, 0.4],
  [1.15, 2],
])('utilization rounds the decimal half boundary for %s spent out of %s', (amount, limit) => {
  const result = buildBudgetTotals(
    [spent('Food', amount)],
    [{ category: 'Food', limit_amount: limit, currency: 'EUR' }],
    'EUR',
  );
  expect(result).toEqual({
    totalSpentDisplay: amount,
    totalBudgetDisplay: limit,
    percentage: new Big(amount).div(limit).times(100).round(0, Big.roundHalfUp).toNumber(),
  });
});
