/** Explicit digit amounts keep their own provenance beside prose and other amounts. */
import { expect, test } from 'bun:test';
import { monetaryInputError } from './financial-evidence';
import { normalizeUserNumberText } from './financial-user-numbers';

function numbers(request: string, mode: 'copied' | 'calculation'): readonly string[] {
  return normalizeUserNumberText(request, mode)
    .split('\n')
    .filter(Boolean)
    .map((line) => line.trim());
}

test.each([
  ['Ремонт на СТО 15000', ['15000'], [15000]],
  ['Кофе 300 плюс круассан 200', ['300', '200'], [300, 200]],
  ['Пицца 800 две штуки', ['800'], [800]],
] as const)('prose beside a literal does not consume the authored amount: %s', (request, expected, amounts) => {
  expect(numbers(request, 'copied')).toEqual(expected);
  expect(numbers(request, 'calculation')).toEqual(expected);
  expect(
    monetaryInputError(
      'add_expense',
      { items: amounts.map((amount) => ({ amount, currency: 'RSD' })) },
      request,
      [],
      'RSD',
    ),
  ).toBeNull();
});

test.each([
  ['Ремонт на СТО 15000 RSD', ['15000 RSD']],
  ['Пицца 800 две покупки', ['800']],
  ['Пицца EUR 800 две штуки', ['800 EUR']],
] as const)('only a unit attached to the literal is retained: %s', (request, expected) => {
  expect(numbers(request, 'copied')).toEqual(expected);
  expect(numbers(request, 'calculation')).toEqual(expected);
});

test.each([
  'сто 20 RSD',
  'двести 30 RSD',
  '300 двадцать RSD',
  '3 hundred purchases',
  '300 двадцать покупок',
  '200 сто покупок',
  '2 полторы штуки',
  'сто пятьдесят 300',
  '300 twenty one',
  '300 плюс три',
  'минус 300',
  '300 миллиона',
  '300 сотен',
  '300 и три',
  '300-три',
  'три300',
  '300 плюс',
])('an unsupported compound still supplies no fragment: %s', (request) => {
  expect(numbers(request, 'copied')).toEqual([]);
  expect(numbers(request, 'calculation')).toEqual([]);
});

test.each([
  ['Кофе 100 EUR\n50 USD такси', ['100 EUR', '50 USD']],
  ['Аренда 300 EUR 2 месяца', ['300 EUR', '2 count']],
  ['сто пятьдесят EUR 50', ['50']],
] as const)('an earlier suffix is not reused as the next amount prefix: %s', (request, expected) => {
  expect(numbers(request, 'copied')).toEqual(expected);
  expect(numbers(request, 'calculation')).toEqual(expected);
});

test('a suffix on rent cannot authorize rewriting an untyped count as euros', () => {
  expect(
    monetaryInputError(
      'add_expense',
      { amount: 2, currency: 'EUR' },
      'Аренда 300 EUR 2 месяца',
      [],
      'RSD',
    ),
  ).toBeString();
});

test('a separately authored currency prefix still belongs to the following amount', () => {
  const request = 'Кофе 100 EUR, USD 50 такси';
  expect(numbers(request, 'copied')).toEqual(['100 EUR', '50 USD']);
  expect(numbers(request, 'calculation')).toEqual(['100 EUR', '50 USD']);
});
