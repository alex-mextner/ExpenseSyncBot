/** User operand normalization preserves calculator provenance and explicit currency meaning. */
import { describe, expect, test } from 'bun:test';
import { evaluateMathExpressionBig } from '../currency/parser';
import { type FinancialToolEvidence, monetaryInputError } from './financial-evidence';

function calculated(expression: string, oracle: string, currency = 'RSD') {
  const value = evaluateMathExpressionBig(oracle);
  if (!value) throw new Error('Invalid deterministic test oracle');
  return {
    amount: value.toNumber(),
    evidence: [
      {
        name: 'calculate',
        input: JSON.stringify({ expression, target_currency: currency }),
        output: `${value.toString()} ${currency}`,
        success: true,
      },
    ] satisfies FinancialToolEvidence[],
  };
}
function rejected(
  request: string,
  amount: number,
  currency: string,
  evidence: readonly FinancialToolEvidence[] = [],
) {
  return monetaryInputError('add_expense', { amount, currency }, request, evidence, 'EUR');
}
describe('ordinary user operand forms', () => {
  test('a word count needs calculate, then permits the verified save amount', () => {
    const request = 'Запиши продукты: три покупки по 40 RSD.';
    const result = calculated('40 RSD * 3', '40*3');
    expect(rejected(request, result.amount, 'RSD')).toBeString();
    expect(rejected(request, result.amount, 'RSD', result.evidence)).toBeNull();
  });
  test.each([
    ['кофе 350р', 350, 'RUB'],
    ['доставка 1900дин', 1900, 'RSD'],
  ] as const)('an explicit currency suffix is an unchanged copied literal: %s', (request, amount, currency) => {
    expect(rejected(request, amount, currency)).toBeNull();
  });
  test.each([
    ['аренда 50к RSD', '50 * 1000', '50*1000'],
    ['rent 2k RSD', '2 * 1000', '2*1000'],
    ['аренда 50 тыс RSD', '50 * 1000', '50*1000'],
    ['аренда полторы тысячи RSD', '1.5 * 1000', '1.5*1000'],
    ['еда триста RSD', '300 RSD', '300*1'],
  ])('a complete word/scaled source is usable only after calculate: %s', (request, expression, oracle) => {
    const result = calculated(expression, oracle);
    expect(rejected(request, result.amount, 'RSD')).toBeString();
    expect(rejected(request, result.amount, 'RSD', result.evidence)).toBeNull();
  });
});

// Boundary/provenance cases run only through the managed verification route.
describe('user operand boundaries', () => {
  test.each([
    'двадцать три',
    'сто пятьдесят три',
    'три тысячи миллиона',
    'три с половиной',
    'one hundred and three',
    'twenty-three',
    'минус три',
  ])('an unsupported compound supplies no three fragment: %s', (phrase) => {
    const result = calculated('3 * 40 RSD', '3*40');
    expect(
      rejected(`Запиши ${phrase} покупки по 40 RSD`, result.amount, 'RSD', result.evidence),
    ).toBeString();
  });
  test.each([
    'семья',
    'threefold',
    '@три',
    '_три',
    'три_',
    'три@x',
    '3три',
    'три3',
    'три\u0301',
    '@3',
  ])('an identifier supplies no count: %s', (identifier) => {
    const result = calculated('3 * 40 RSD', '3*40');
    expect(
      rejected(`${identifier}, цена 40 RSD`, result.amount, 'RSD', result.evidence),
    ).toBeString();
  });
  test('a scale phrase is not a direct copy of its coefficient', () => {
    expect(rejected('аренда 50 тыс RSD', 50, 'RSD')).toBeString();
    const result = calculated('50 RSD', '50*1');
    expect(rejected('аренда 50 тыс RSD', result.amount, 'RSD', result.evidence)).toBeString();
  });
  test.each([
    ['50 + 1000', '50+1000'],
    ['1000 RSD', '1000*1'],
    ['2 * 1000', '2*1000'],
    ['50 * 1000 + 1000', '50*1000+1000'],
  ])('a scale is not a global constant: %s', (expression, oracle) => {
    const result = calculated(expression, oracle);
    expect(rejected('аренда 50к RSD', result.amount, 'RSD', result.evidence)).toBeString();
  });
  test('stacked scales supply neither a coefficient nor a scale', () => {
    const result = calculated('1.5 * 1000', '1.5*1000');
    expect(
      rejected('аренда полторы тысячи тысяч RSD', result.amount, 'RSD', result.evidence),
    ).toBeString();
  });
  test.each([
    ['350р', 'RSD'],
    ['1900дин', 'RUB'],
  ])('a currency alias cannot be rewritten to another currency: %s', (source, currency) => {
    const literal = source.startsWith('350') ? 350 : 1900;
    expect(rejected(`Запиши ${source}`, literal, currency)).toBeString();
  });
  test.each([
    ['аренда 50к EUR', '50 * 1000', '50*1000'],
    ['еда триста EUR', '300', '300*1'],
  ])('bare arithmetic retains the source currency: %s', (request, expression, oracle) => {
    const result = calculated(expression, oracle, 'USD');
    expect(rejected(request, result.amount, 'USD', result.evidence)).toBeString();
  });
  test.each([
    ['ID три', '3'],
    ['#три', '3'],
    ['ID 3', '3'],
    ['дата 2026-11-16', '2026'],
  ])('identity/date metadata is not a count: %s', (source, operand) => {
    const result = calculated(`${operand} * 40 RSD`, `${operand}*40`);
    expect(rejected(`${source}, цена 40 RSD`, result.amount, 'RSD', result.evidence)).toBeString();
  });
  test('an abbreviation dot retains the explicit source currency', () => {
    const request = 'аренда 50 тыс. EUR';
    const rightCurrency = calculated('50 * 1000', '50*1000', 'EUR');
    const wrongCurrency = calculated('50 * 1000', '50*1000', 'USD');
    expect(rejected(request, rightCurrency.amount, 'EUR')).toBeString();
    expect(rejected(request, rightCurrency.amount, 'EUR', rightCurrency.evidence)).toBeNull();
    expect(rejected(request, wrongCurrency.amount, 'USD', wrongCurrency.evidence)).toBeString();
  });
  test('an unsupported decimal fraction supplies no integer fragment', () => {
    const result = calculated('3 * 40 RSD', '3*40');
    const request = 'Запиши три целых пять десятых килограмма по 40 RSD';
    expect(rejected(request, result.amount, 'RSD', result.evidence)).toBeString();
  });
  test('failed calculation cannot authorize a word-derived save', () => {
    const result = calculated('40 RSD * 3', '40*3');
    const evidence = result.evidence.map((source) => ({ ...source, success: false }));
    expect(rejected('три покупки по 40 RSD', result.amount, 'RSD', evidence)).toBeString();
  });
});
