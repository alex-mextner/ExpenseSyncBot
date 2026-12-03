/** Authored amount provenance; execute through the coordinated managed verification route. */
import { describe, expect, test } from 'bun:test';
import { normalizeUserNumberText, userScaleOperands } from './financial-user-numbers';

function literals(source: string, mode: 'copied' | 'calculation') {
  return normalizeUserNumberText(source, mode)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

for (const mode of ['copied', 'calculation'] as const) {
  describe(`authored literals in ${mode} mode`, () => {
    test.each([
      ['Возврат -$100', '-100 USD'],
      ['Возврат -€100', '-100 EUR'],
    ])('a sign before a currency symbol remains part of the amount: %s', (source, expected) => {
      expect(literals(source, mode)).toEqual([expected]);
    });

    test.each([
      ['Цена $100', '100 USD'],
      ['Цена +$100', '100 USD'],
      ['Возврат $-100', '-100 USD'],
      ['Возврат -100 USD', '-100 USD'],
    ])('ordinary signed and unsigned monetary literals stay usable: %s', (source, expected) => {
      expect(literals(source, mode)).toEqual([expected]);
    });

    test.each([
      'Телефон: +12025550123; цена 10 RSD.',
      'Телефон: 2025550123; цена 10 RSD.',
      'phone: 202-5550123; price 10 RSD.',
      'tel. (202) 555-0123; price 10 RSD.',
      'Телефон: +1-202-5550123; цена 10 RSD.',
      'Запиши кофе 10 RSD; телефон +12025550123.',
    ])('explicit telephone metadata supplies no amount: %s', (source) => {
      expect(literals(source, mode)).toEqual(['10 RSD']);
    });

    test.each([
      ['Купил телефон 100 RSD', '100 RSD'],
      ['Купил телефон 1200000 RSD', '1200000 RSD'],
      ['phone bill 10 RSD', '10 RSD'],
      ['Лимит 12025550123 RSD', '12025550123 RSD'],
    ])('monetary prose is preserved when it is not telephone metadata: %s', (source, expected) => {
      expect(literals(source, mode)).toEqual([expected]);
    });
  });
}

test('ordinary subtraction is still authored arithmetic, not a telephone span', () => {
  expect(literals('Сколько будет 100-50?', 'calculation')).toEqual(['100', '50']);
});

function scaleProvenance(source: string, coefficientCurrency: string) {
  const coefficient = coefficientCurrency ? `2 ${coefficientCurrency}` : '2';
  const expression = `${coefficient} * 1000`;
  const operands = [
    { value: '2', unit: coefficientCurrency, start: 0, end: coefficient.length },
    { value: '1000', unit: '', start: expression.indexOf('1000'), end: expression.length },
  ];
  return userScaleOperands(source, expression, operands).map(({ value, unit, sourceIndex }) => ({
    value,
    unit,
    sourceIndex,
  }));
}

test.each([
  'RSD',
  'EUR',
])('an untyped authored scale does not acquire the expression currency %s', (currency) => {
  expect(scaleProvenance('Аренда 2k', currency)).toEqual([
    { value: '2', unit: '', sourceIndex: 0 },
    { value: '1000', unit: '', sourceIndex: 0 },
  ]);
});

test.each([
  'EUR',
  '',
])('an explicitly denominated scale preserves its authored currency with coefficient unit %s', (coefficientCurrency) => {
  expect(scaleProvenance('Аренда 2k EUR', coefficientCurrency)).toEqual([
    { value: '2', unit: 'EUR', sourceIndex: 0 },
    { value: '1000', unit: '', sourceIndex: 0 },
  ]);
});

test('an explicitly denominated scale rejects a differently denominated coefficient', () => {
  expect(scaleProvenance('Аренда 2k EUR', 'RSD')).toEqual([]);
});

test('a bare scale coefficient remains untyped for the caller to bind to the request currency', () => {
  expect(scaleProvenance('Аренда 2k', '')).toEqual([
    { value: '2', unit: '', sourceIndex: 0 },
    { value: '1000', unit: '', sourceIndex: 0 },
  ]);
});
