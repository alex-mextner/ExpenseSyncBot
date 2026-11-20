/** Authored arithmetic operands retain provenance; run boundary controls through the managed route. */
import { expect, test } from 'bun:test';
import Big from 'big.js';
import { evaluateCurrencyExpression } from '../currency/calculator';
import {
  checkFinancialResponse,
  FinancialEvidence,
  monetaryInputError,
} from './financial-evidence';
import { normalizeUserNumberText } from './financial-user-numbers';

function calculated(request: string, expression: string, expected: Big) {
  const result = evaluateCurrencyExpression(expression, 'RSD');
  if (!result) throw new Error('The real calculator rejected the fixture expression');
  expect(result.value.toString()).toBe(expected.toString());
  const output = result.hasCurrency ? `${result.value.toString()} RSD` : result.value.toString();
  const ledger = new FinancialEvidence(request, 'RSD');
  ledger.record('calculate', JSON.stringify({ expression, target_currency: 'RSD' }), {
    success: true,
    output,
  });
  return { ledger, output, amount: result.value.toNumber() };
}

function saveError(request: string, amount: number, ledger?: FinancialEvidence) {
  return monetaryInputError(
    'add_expense',
    { amount, currency: 'RSD', category: 'Test' },
    request,
    ledger?.current() ?? [],
    'RSD',
  );
}

test.each([
  ['3000 - 1900 RSD', '3000 - 1900 RSD', '3000', '1900', '-'],
  ['3000-1900', '3000-1900', '3000', '1900', '-'],
  ['100+50', '100+50', '100', '50', '+'],
  ['2000-10', '2000-10', '2000', '10', '-'],
] as const)('authored arithmetic %s grounds the real calculator result', (source, expression, left, right, operator) => {
  const expected = operator === '+' ? new Big(left).plus(right) : new Big(left).minus(right);
  const request = `Сколько будет ${source}?`;
  const result = calculated(request, expression, expected);
  expect(saveError(request, result.amount)).toBeString();
  expect(result.ledger.current().map((entry) => entry.name)).toEqual(['calculate']);
  expect(
    checkFinancialResponse(result.output, result.ledger.current(), request, 'RSD'),
  ).toMatchObject({
    approved: true,
    ambiguous: false,
  });
  expect(saveError(request, result.amount, result.ledger)).toBeNull();
});

test.each([
  'Дата 2026-11-19, цена 10 RSD.',
  'Покажи расходы за 2026-11, цена 10 RSD.',
  'Покажи расходы в 2026-11, цена 10 RSD.',
])('calendar metadata supplies no arithmetic operand: %s', (request) => {
  const result = calculated(request, '2026 + 10', new Big('2026').plus('10'));
  expect(result.ledger.current()).toEqual([]);
  expect(saveError(request, result.amount, result.ledger)).toBeString();
});

test('a telephone number supplies no arithmetic operand', () => {
  const request = 'Телефон +381-64-1234567, цена 10 RSD.';
  const result = calculated(request, '381 + 10', new Big('381').plus('10'));
  expect(result.ledger.current()).toEqual([]);
  expect(saveError(request, result.amount, result.ledger)).toBeString();
});

test('a unary negative operand keeps its sign across an adjacent binary operator', () => {
  const request = 'Сколько будет -100+250 RSD?';
  // Unary calculator syntax is unsupported; this control must not expand that separate API.
  expect(evaluateCurrencyExpression('-100+250 RSD', 'RSD')).toBeNull();
  expect(
    normalizeUserNumberText(request, 'calculation')
      .split('\n')
      .map((line) => line.trim()),
  ).toEqual(['-100', '250 RSD']);
  const wrong = calculated(request, '100+250 RSD', new Big('100').plus('250'));
  expect(wrong.ledger.current()).toEqual([]);
  expect(saveError(request, wrong.amount, wrong.ledger)).toBeString();
});

test('a separately authored scale retains its existing coefficient binding', () => {
  const request = 'Сложи 2k RSD и 50 RSD.';
  const result = calculated(request, '2 * 1000 + 50 RSD', new Big('2').times('1000').plus('50'));
  expect(saveError(request, result.amount)).toBeString();
  expect(result.ledger.current().map((entry) => entry.name)).toEqual(['calculate']);
  expect(saveError(request, result.amount, result.ledger)).toBeNull();
});

test.each([
  'Телефон',
  'phone',
  'tel',
])('an explicitly labeled telephone without a plus supplies no operand: %s', (label) => {
  const request = `${label}: 381-64-1234567, цена 10 RSD.`;
  const result = calculated(request, '381 + 10', new Big('381').plus('10'));
  expect(result.ledger.current()).toEqual([]);
  expect(saveError(request, result.amount, result.ledger)).toBeString();
});
