/** Real calculator output and authored operands must describe the same exact monetary operation. */
import { beforeEach, expect, test } from 'bun:test';
import Big from 'big.js';
import { makeExpense } from '../../test-utils/fixtures';
import { FinancialEvidence, monetaryInputError } from './financial-evidence';
import {
  ctx,
  executeTool,
  mockBudgets,
  mockExpenses,
  resetAllMocks,
} from './tool-executor.test-support';

beforeEach(resetAllMocks);

function saveError(request: string, amount: number, currency = 'RSD', ledger?: FinancialEvidence) {
  return monetaryInputError(
    'add_expense',
    { amount, currency, category: 'Test' },
    request,
    ledger?.current() ?? [],
    currency,
  );
}

async function calculate(request: string, expression: string, currency = 'RSD') {
  const ledger = new FinancialEvidence(request, currency);
  const input = { expression, target_currency: currency };
  const result = await executeTool('calculate', input, ctx);
  expect(result.success).toBe(true);
  ledger.record('calculate', JSON.stringify(input), result);
  return { ledger, result };
}

async function budgetSource(request: string) {
  const month = '2026-02';
  mockBudgets.getAllBudgetsForMonth.mockReturnValue([
    {
      id: 1,
      group_id: 1,
      category: 'Food',
      month,
      limit_amount: 100,
      currency: 'EUR',
      created_at: '',
      updated_at: '',
    },
  ]);
  mockExpenses.findByDateRange.mockReturnValue([
    makeExpense({
      category: 'Food',
      amount: 40,
      eur_amount: 40,
      currency: 'EUR',
      date: `${month}-05`,
    }),
  ]);
  const result = await executeTool('get_budgets', { month }, ctx);
  expect(result.success).toBe(true);
  expect(result.output).toContain('Food: 40.00 EUR/100.00 EUR');
  const ledger = new FinancialEvidence(request, 'EUR');
  ledger.record('get_budgets', JSON.stringify({ month }), result);
  return ledger;
}

test('adjacent unequal-width numbers cannot become a different grounded calculator amount', async () => {
  const request = 'Вычисли разницу лимита и расходов бюджета Food и запиши результат.';
  const ledger = await budgetSource(request);
  const input = { expression: '100 40 - 40', target_currency: 'EUR' };
  const result = await executeTool('calculate', input, ctx);
  ledger.record('calculate', JSON.stringify(input), result);
  expect(saveError(request, 10000, 'EUR', ledger)).toBeString();
  expect(result.success).toBe(false);
});

test('ordinary budget subtraction retains source-grounded calculator authority', async () => {
  const request = 'Вычисли разницу лимита и расходов бюджета Food и запиши результат.';
  const ledger = await budgetSource(request);
  const input = { expression: '100 - 40', target_currency: 'EUR' };
  const result = await executeTool('calculate', input, ctx);
  expect(result).toMatchObject({ success: true, output: '60' });
  ledger.record('calculate', JSON.stringify(input), result);
  expect(saveError(request, 60, 'EUR', ledger)).toBeNull();
});

test('a grouped currency amount is converted as one operand before subtraction', async () => {
  const request = 'Из суммы 1 900 RSD вычти 100 RSD; запиши разницу в EUR.';
  const { ledger, result } = await calculate(request, '1 900 RSD - 100 RSD', 'EUR');
  // The isolated converter uses the declared fallback quote 1 RSD = 0.0086 EUR.
  const expected = new Big('1900').minus('100').times('0.0086').round(2, Big.roundHalfUp);
  expect(result.output).toBe(`${expected.toString()} EUR`);
  expect(saveError(request, expected.toNumber(), 'EUR', ledger)).toBeNull();
});

test('a correctly grouped bare amount retains ordinary calculator authority', async () => {
  const request = 'Посчитай 1 234 + 5 и запиши результат.';
  const { ledger, result } = await calculate(request, '1 234 + 5');
  expect(result.output).toBe('1239');
  expect(saveError(request, 1239, 'RSD', ledger)).toBeNull();
});

test.each([
  '567',
  '567.89',
])('a large calculator amount keeps its currency precision: %s', async (right) => {
  const request = `Посчитай 1234000 RSD + ${right} RSD и запиши результат.`;
  const { ledger, result } = await calculate(request, `1234000 RSD + ${right} RSD`);
  const expected = new Big('1234000').plus(right).round(2, Big.roundHalfUp);
  expect(saveError(request, 1235000, 'RSD', ledger)).toBeString();
  expect(new Big((result.output ?? '').split(' ')[0] ?? '').eq(expected)).toBe(true);
  expect(saveError(request, expected.toNumber(), 'RSD', ledger)).toBeNull();
});

test.each([
  ['Запиши продукты за 2 дня 1500.', 1500],
  ['Каждый день 300 RSD запиши в Coffee.', 300],
] as const)('a preceding day word does not change the monetary unit: %s', (request, amount) => {
  expect(saveError(request, amount)).toBeNull();
});

test('a suffixed day count still cannot become a money amount', () => {
  expect(saveError('Только срок 2 дня.', 2)).toBeString();
});

test('an explicit percentage prefix cannot become a dimensionless money amount', () => {
  expect(saveError('Ставка % 15.', 15)).toBeString();
});

test.each([
  ['Прибавь к 500 RSD ещё 100 RSD и запиши результат.', '500 RSD + 100 RSD', 600],
  ['Сколько будет, если к 3000 прибавить 1900?', '3000 + 1900', 4900],
] as const)('a leading preposition retains the authored calculation operand: %s', async (request, expression, amount) => {
  expect(saveError(request, amount)).toBeString();
  const { ledger } = await calculate(request, expression);
  expect(ledger.current().map((entry) => entry.name)).toEqual(['calculate']);
  expect(saveError(request, amount, 'RSD', ledger)).toBeNull();
});

test.each([
  ['Запиши 300 плюс 50 RSD.', '300 RSD + 50 RSD', 300, 350],
  ['Запиши 3000 минус 1900 RSD.', '3000 RSD - 1900 RSD', 3000, 1100],
] as const)('a word operator grounds calculate without authorizing a copied operand: %s', async (request, expression, operand, amount) => {
  expect(saveError(request, operand)).toBeString();
  expect(saveError(request, amount)).toBeString();
  const { ledger } = await calculate(request, expression);
  expect(ledger.current().map((entry) => entry.name)).toEqual(['calculate']);
  expect(saveError(request, amount, 'RSD', ledger)).toBeNull();
  expect(saveError(request, operand, 'RSD', ledger)).toBeString();
});

test('an unsupported unary word cannot become a positive operand', async () => {
  const request = 'Прибавь к минус три ещё 5 RSD.';
  const { ledger } = await calculate(request, '3 RSD + 5 RSD');
  expect(ledger.current()).toEqual([]);
  expect(saveError(request, 8, 'RSD', ledger)).toBeString();
});

test.each([
  '4к',
  '4 тыс',
])('the documented scale stays distinct from the preposition: %s', async (source) => {
  const request = `Сложи ${source} RSD и 100 RSD.`;
  const { ledger } = await calculate(request, '4 * 1000 + 100 RSD');
  expect(saveError(request, 4100)).toBeString();
  expect(saveError(request, 4100, 'RSD', ledger)).toBeNull();
});
