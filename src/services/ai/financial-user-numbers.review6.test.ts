/** Concrete lexical and occurrence regressions; execute only through the managed route. */
import { expect, test } from 'bun:test';
import { evaluateMathExpressionBig } from '../currency/parser';
import { type FinancialToolEvidence, monetaryInputError } from './financial-evidence';
import { normalizeUserNumberText, userScaleOperands } from './financial-user-numbers';

function scaleBindings(request: string, expression: string) {
  const operands = [...expression.matchAll(/\d+(?:\.\d+)?/gu)].map((match) => ({
    value: match[0],
    unit: '',
    start: match.index,
    end: match.index + match[0].length,
  }));
  return userScaleOperands(request, expression, operands);
}

function calculatedSaveError(request: string, expression: string) {
  const result = evaluateMathExpressionBig(expression);
  if (!result) throw new Error('Invalid deterministic test oracle');
  const evidence: FinancialToolEvidence[] = [
    {
      name: 'calculate',
      input: JSON.stringify({ expression, target_currency: 'RSD' }),
      output: `${result.toString()} RSD`,
      success: true,
    },
  ];
  return monetaryInputError(
    'add_expense',
    { amount: result.toNumber(), currency: 'RSD' },
    request,
    evidence,
    'RSD',
  );
}

test('a spaced Russian preposition keeps 500 literal and cannot supply a thousand scale', () => {
  const request = 'Добавь 500 к продуктам';
  const expression = '500 * 1000';
  expect({
    normalized: normalizeUserNumberText(request, 'copied').trim(),
    copiedError: monetaryInputError(
      'add_expense',
      { amount: 500, currency: 'RSD' },
      request,
      [],
      'RSD',
    ),
    scaledError: calculatedSaveError(request, expression),
    scaleBindings: scaleBindings(request, expression),
  }).toEqual({
    normalized: '500',
    copiedError: null,
    scaledError: expect.any(String),
    scaleBindings: [],
  });
});

test('two literal amounts joined by и remain independent user operands', () => {
  const request = 'Запиши 300 и 200 RSD';
  expect({
    normalized: normalizeUserNumberText(request, 'copied')
      .split('\n')
      .map((line) => line.trim()),
    copiedError: monetaryInputError(
      'add_expense',
      {
        items: [
          { amount: 300, currency: 'RSD' },
          { amount: 200, currency: 'RSD' },
        ],
      },
      request,
      [],
      'RSD',
    ),
    calculatedError: calculatedSaveError(request, '300 + 200'),
  }).toEqual({ normalized: ['300', '200 RSD'], copiedError: null, calculatedError: null });
});

test('one 2k occurrence cannot ground overlapping pairs in 2 * 1000 * 2', () => {
  const request = 'rent 2k RSD';
  const expression = '2 * 1000 * 2';
  expect({
    error: calculatedSaveError(request, expression),
    boundOperands: scaleBindings(request, expression).length,
  }).toEqual({ error: expect.any(String), boundOperands: 2 });
});

test('one 50к occurrence cannot ground two disjoint scaled terms', () => {
  const request = 'аренда 50к RSD';
  const expression = '50 * 1000 + 50 * 1000';
  expect({
    error: calculatedSaveError(request, expression),
    boundOperands: scaleBindings(request, expression).length,
  }).toEqual({ error: expect.any(String), boundOperands: 2 });
});

test('two genuinely separate scale occurrences can ground two non-overlapping pairs', () => {
  const request = 'аренда 50к RSD и продукты 50к RSD';
  const expression = '50 * 1000 + 1000 * 50';
  expect({
    error: calculatedSaveError(request, expression),
    boundOperands: scaleBindings(request, expression).length,
  }).toEqual({ error: null, boundOperands: 4 });
});

test('a separately authored ordinary multiplier remains usable beside one scaled source', () => {
  const request = 'Аренда 2k RSD за 2 месяца';
  const expression = '2 * 1000 * 2';
  expect({
    error: calculatedSaveError(request, expression),
    boundOperands: scaleBindings(request, expression).length,
  }).toEqual({ error: null, boundOperands: 2 });
});

// Preservation control: an ambiguous spaced short form must never become a copied coefficient.
test.each([
  ['50 к', 50],
  ['2 k', 2],
] as const)('a bare spaced short form cannot authorize its literal coefficient: %s', (source, amount) => {
  const request = `Запиши ${source}`;
  expect({
    normalized: normalizeUserNumberText(request, 'copied'),
    error: monetaryInputError('add_expense', { amount, currency: 'RSD' }, request, [], 'RSD'),
  }).toEqual({ normalized: '', error: expect.any(String) });
});
