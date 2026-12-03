/** Currency aliases consume complete grouped amounts and reject malformed partial groups. */
import { expect, test } from 'bun:test';
import { evaluateCurrencyExpression } from './calculator';
import { currencyAmountTokens, normalizeCalculationExpression } from './tokens';

test.each([
  ['1 900 лари', '1 900', 'GEL', '1900'],
  ['£1 900', '1 900', 'GBP', '1900'],
  ['1 500 динаров', '1 500', 'RSD', '1500'],
  ['1\u00a0900 лари', '1\u00a0900', 'GEL', '1900'],
  ['£1\u00a0900', '1\u00a0900', 'GBP', '1900'],
  ['1\u202f500 динаров', '1\u202f500', 'RSD', '1500'],
  ['£1\u202f900', '1\u202f900', 'GBP', '1900'],
  ['1\u202f234,50 лари', '1\u202f234,50', 'GEL', '1234.5'],
  ['£1 234.50', '1 234.50', 'GBP', '1234.5'],
  ['12 345 678 лари', '12 345 678', 'GEL', '12345678'],
] as const)('a complete grouped amount stays consistent with the calculator: %s', (source, amount, currency, value) => {
  expect(currencyAmountTokens(source)).toEqual([
    { amount, currency, start: 0, end: source.length },
  ]);
  expect(evaluateCurrencyExpression(source, currency)?.value.toString()).toBe(value);
});

test.each([
  '12 34 лари',
  '£12 34',
  '1234 567 лари',
  '£1234 567',
  '1  900 лари',
  '£1  900',
  '1\u00a090 лари',
  '£1\u00a090',
  '1\u202f90 лари',
  '£1\u202f90',
  '1 900 50 лари',
  '£1 900 50',
])('a malformed grouped amount cannot emit a shorter currency amount: %s', (source) => {
  expect(currencyAmountTokens(source)).toEqual([]);
  expect(normalizeCalculationExpression(source)).toBeNull();
});

test('separate amounts retain their independent source spans', () => {
  expect(currencyAmountTokens('100 лари; £50')).toEqual([
    { amount: '100', currency: 'GEL', start: 0, end: 8 },
    { amount: '50', currency: 'GBP', start: 10, end: 13 },
  ]);
});
