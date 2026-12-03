/** Calendar metadata and explicit quantities cannot become monetary operands or saved prices. */
import { expect, test } from 'bun:test';
import Big from 'big.js';
import { evaluateCurrencyExpression } from '../currency/calculator';
import { FinancialEvidence, monetaryInputError } from './financial-evidence';
import { normalizeUserNumberText } from './financial-user-numbers';

function writeError(
  request: string,
  amount: number,
  evidence = new FinancialEvidence(request, 'RSD'),
) {
  return monetaryInputError(
    'add_expense',
    { amount, currency: 'RSD', category: 'Synthetic' },
    request,
    evidence.current(),
    'RSD',
  );
}

function calculation(request: string, expression: string) {
  const result = evaluateCurrencyExpression(expression, 'RSD');
  if (!result) throw new Error('The real calculator rejected a regression fixture.');
  const evidence = new FinancialEvidence(request, 'RSD');
  evidence.record('calculate', JSON.stringify({ expression, target_currency: 'RSD' }), {
    success: true,
    output: `${result.value.toString()} RSD`,
  });
  return { amount: result.value.toNumber(), evidence };
}

test.each([
  { request: 'Запиши кофе за 15 ноября.', amount: 15 },
  { request: 'Запиши кофе 15.11.', amount: 15.11 },
  { request: 'Запиши кофе за 15.11 - встреча.', amount: 15.11 },
  { request: 'Запиши кофе: встреча - 15.11.', amount: 15.11 },
  { request: 'Запиши кофе за 15 ноября 2026.', amount: 2026 },
  { request: 'Запиши кофе 15.11.2026.', amount: 15.11 },
  { request: 'Coffee on November 15, 2026.', amount: 15 },
  { request: 'Такси в 15:30.', amount: 15 },
  { request: 'Такси в 15:30.', amount: 30 },
])('date or time metadata is not a copied price: %j', ({ request, amount }) => {
  expect(writeError(request, amount)).toBeString();
});

test.each([
  ['Запиши кофе за 15 ноября.', '15 RSD'],
  ['Запиши кофе 15.11.', '15.11 RSD'],
  ['Такси в 15:30.', '15 RSD + 30 RSD'],
])('a calculator cannot convert metadata into price authority: %s', (request, expression) => {
  const result = calculation(request, expression);
  expect(writeError(request, result.amount, result.evidence)).toBeString();
});

test.each([
  { request: 'кофе 15.11 RSD', amount: 15.11 },
  { request: 'кофе RSD 15.11', amount: 15.11 },
  { request: 'кофе 15.11RSD', amount: 15.11 },
  { request: 'кофе 15.50', amount: 15.5 },
  { request: 'Такси в 15:30, 20 RSD.', amount: 20 },
  { request: 'Кофе за 15 ноября 2026, 20 RSD.', amount: 20 },
  { request: 'Кофе 15.11.2026, 20 RSD.', amount: 20 },
])('an explicit price beside date-like text remains copyable: %j', ({ request, amount }) => {
  expect(writeError(request, amount)).toBeNull();
});

test.each([
  'штуки',
  'штук',
  'pieces',
  'месяца',
  'months',
  'часа',
  'hours',
])('an explicit %s quantity never becomes a copied price', (unit) => {
  const request = `Запиши 3 ${unit} по 40 RSD.`;
  expect(normalizeUserNumberText(request, 'copied')).toContain('3 count');
  expect(writeError(request, 3)).toBeString();
});

test.each([
  'штуки',
  'pieces',
  'месяца',
  'months',
])('adding %s quantities never creates a default-currency amount', (unit) => {
  const request = `Сложи 4 ${unit} и 2 ${unit}.`;
  const result = calculation(request, '4 + 2');
  expect(writeError(request, result.amount, result.evidence)).toBeString();
});

test('a piece count multiplied by an explicit price requires and accepts the real calculator', () => {
  const request = 'Запиши 3 штуки по 40 RSD.';
  const result = calculation(request, '3 * 40 RSD');
  expect(writeError(request, result.amount)).toBeString();
  expect(writeError(request, result.amount, result.evidence)).toBeNull();
});

test.each([
  { expression: '1500-50-25', expected: new Big('1500').minus('50').minus('25') },
  { expression: '15.11 + 1', expected: new Big('15.11').plus('1') },
  { expression: '1 + 15.11', expected: new Big('1').plus('15.11') },
])('unambiguous arithmetic %j is not erased as a calendar date', ({ expression, expected }) => {
  const request = `Посчитай ${expression}.`;
  const result = calculation(request, expression);
  expect(result.amount).toBe(expected.toNumber());
  expect(writeError(request, result.amount)).toBeString();
  expect(writeError(request, result.amount, result.evidence)).toBeNull();
});

test('an actual ISO date stays metadata before an independent price', () => {
  const request = 'Запиши кофе за 2026-11-15, 20 RSD.';
  expect(writeError(request, 2026)).toBeString();
  expect(writeError(request, 11)).toBeString();
  expect(writeError(request, 15)).toBeString();
  expect(writeError(request, 20)).toBeNull();
});

test('an explicit decimal percentage remains a ratio beside an authored price', () => {
  const request = 'Запиши товар 100 RSD со скидкой 15.11%.';
  const result = calculation(request, '100 RSD - 15.11%');
  expect(normalizeUserNumberText(request, 'calculation')).toContain('15.11 %');
  expect(writeError(request, result.amount)).toBeString();
  expect(writeError(request, result.amount, result.evidence)).toBeNull();
});
