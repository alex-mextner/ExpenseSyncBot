/** Review13 operand multiplicity and inherited-unit contracts use the real calculator executor. */
import { beforeEach, expect, test } from 'bun:test';
import Big from 'big.js';
import { makeExpense } from '../../test-utils/fixtures';
import {
  checkFinancialResponse,
  checkFinancialTable,
  FinancialEvidence,
  monetaryInputError,
} from './financial-evidence';
import {
  ctx,
  executeTool,
  mockBudgets,
  mockCategories,
  mockExpenses,
  resetAllMocks,
} from './tool-executor.test-support';

beforeEach(resetAllMocks);

async function calculate(
  evidence: FinancialEvidence,
  expression: string,
  expected: Big,
  targetCurrency = 'RSD',
) {
  const input = { expression, target_currency: targetCurrency };
  const result = await executeTool('calculate', input, ctx);
  expect(result.success).toBe(true);
  expect(new Big((result.output ?? '').split(' ')[0] ?? '').eq(expected)).toBe(true);
  evidence.record('calculate', JSON.stringify(input), result);
  return result.output ?? '';
}

function writeError(request: string, evidence: FinancialEvidence, amount: Big, currency = 'RSD') {
  return monetaryInputError(
    'add_expense',
    { amount: amount.toNumber(), currency, category: 'Synthetic' },
    request,
    evidence.current(),
    currency,
  );
}

test.each([
  ['Запиши аренду 50000 RSD.', '50000 RSD + 50000 RSD', new Big('50000').plus('50000')],
  ['Запиши кофе 350 RSD.', '350 * 350', new Big('350').times('350')],
] as const)('one authored literal does not authorize an unrequested inflated write: %s', async (request, expression, inflated) => {
  const evidence = new FinancialEvidence(request, 'RSD');
  expect(writeError(request, evidence, inflated)).toBeString();
  await calculate(evidence, expression, inflated);
  expect(writeError(request, evidence, inflated)).toBeString();
});

test.each([
  [
    'Запиши сумму 50000 RSD и 50000 RSD.',
    '50000 RSD + 50000 RSD',
    new Big('50000').plus('50000'),
    'RSD',
  ],
  ['Запиши 3 покупки по 40 RSD.', '40 RSD * 3', new Big('40').times('3'), 'RSD'],
  ['Запиши сумму 100+100 RSD.', '100+100 RSD', new Big('100').plus('100'), 'RSD'],
  ['Запиши 10% от 100 EUR.', '100 EUR * 10 / 100', new Big('100').times('10').div('100'), 'EUR'],
] as const)('explicit occurrences, multipliers and conventional percent normalization remain grounded: %s', async (request, expression, expected, currency) => {
  const evidence = new FinancialEvidence(request, currency);
  expect(writeError(request, evidence, expected, currency)).toBeString();
  const output = await calculate(evidence, expression, expected, currency);
  expect(writeError(request, evidence, expected, currency)).toBeNull();
  expect(checkFinancialResponse(output, evidence.current(), request, currency)).toMatchObject({
    approved: true,
    ambiguous: false,
  });
});

test('an authored price can be used in separate requested calculations without a global consumption ledger', async () => {
  const request = 'Цена 40 RSD. Посчитай 2 покупки и 3 покупки.';
  const evidence = new FinancialEvidence(request, 'RSD');
  const first = new Big('40').times('2');
  const second = new Big('40').times('3');
  await calculate(evidence, '40 RSD * 2', first);
  await calculate(evidence, '40 RSD * 3', second);
  expect(evidence.current().filter((item) => item.name === 'calculate')).toHaveLength(2);
  expect(writeError(request, evidence, first)).toBeNull();
  expect(writeError(request, evidence, second)).toBeNull();
});

test('bare arithmetic retains its inherited currency for both final answers and prewrite checks', async () => {
  const request = 'Лимит 3000 RSD, потрачено 1900 RSD. Сколько осталось?';
  const evidence = new FinancialEvidence(request, 'RSD');
  const remaining = new Big('3000').minus('1900');
  // target_currency alone cannot convert a bare expression into EUR.
  const output = await calculate(evidence, '3000 - 1900', remaining, 'EUR');
  expect(output).toBe(remaining.toString());
  expect(writeError(request, evidence, remaining, 'RSD')).toBeNull();
  expect(writeError(request, evidence, remaining, 'EUR')).toBeString();
  expect(checkFinancialResponse(output, evidence.current(), request, 'RSD')).toMatchObject({
    approved: true,
    ambiguous: false,
  });
  expect(
    checkFinancialResponse(
      `Осталось ${remaining.toString()} EUR.`,
      evidence.current(),
      request,
      'RSD',
    ).approved,
  ).toBe(false);
  expect(
    checkFinancialResponse(
      `Осталось ${remaining.toString()} RSD.`,
      evidence.current(),
      request,
      'RSD',
    ),
  ).toMatchObject({ approved: true, financial: true, ambiguous: true });
});

test('a bare result with conflicting source currencies remains unavailable as money', async () => {
  const request = 'Лимит 3000 RSD, потрачено 1900 EUR. Сколько осталось?';
  const evidence = new FinancialEvidence(request, 'RSD');
  const value = new Big('3000').minus('1900');
  await calculate(evidence, '3000 - 1900', value);
  expect(evidence.current()).toEqual([]);
  expect(writeError(request, evidence, value, 'RSD')).toBeString();
  expect(writeError(request, evidence, value, 'EUR')).toBeString();
});

async function aggregateBudgets(categories: readonly string[] = ['Food', 'Transport', 'Leisure']) {
  const month = '2026-02';
  const limits = ['300', '200', '400'];
  const amounts = ['90', '40', '120'];
  mockBudgets.getAllBudgetsForMonth.mockReturnValue(
    categories.map((category, index) => ({
      id: index + 1,
      group_id: 1,
      category,
      month,
      limit_amount: Number(limits[index]),
      currency: 'EUR',
      created_at: '',
      updated_at: '',
    })),
  );
  mockExpenses.findByDateRange.mockReturnValue(
    categories.map((category, index) =>
      makeExpense({
        id: index + 1,
        category,
        amount: Number(amounts[index]),
        eur_amount: Number(amounts[index]),
        currency: 'EUR',
        date: `${month}-05`,
      }),
    ),
  );
  const input = { month };
  const result = await executeTool('get_budgets', input, ctx);
  expect(result.success).toBe(true);
  const evidence = new FinancialEvidence('Покажи бюджеты.', 'EUR');
  evidence.record('get_budgets', JSON.stringify(input), result);
  const limit = limits.reduce((total, value) => total.plus(value), new Big(0));
  const spent = amounts.reduce((total, value) => total.plus(value), new Big(0));
  const percent = spent.div(limit).times(100).round(0, Big.roundHalfUp);
  expect(result.output).toContain(
    `${spent.toFixed(2)} EUR/${limit.toFixed(2)} EUR (${percent.toString()}%)`,
  );
  return { evidence, output: result.output ?? '', limit, percent };
}

test('an aggregate budget row cannot be rendered as an individual category', async () => {
  const source = await aggregateBudgets();
  const row = `${source.limit.toFixed(2)} EUR | ${source.percent.toString()}%`;
  const input = (category: string | null) => ({
    title: 'Бюджеты',
    markdown:
      category === null
        ? `| Лимит | Процент |\n| --- | --- |\n| ${row} |`
        : `| Категория | Лимит | Процент |\n| --- | --- | --- |\n| ${category} | ${row} |`,
  });
  expect(checkFinancialTable(input(null), source.evidence.current())).toBe(true);
  expect(checkFinancialResponse(source.output, source.evidence.current()).approved).toBe(true);
  expect(checkFinancialTable(input('Food'), source.evidence.current())).toBe(false);
});

test('an aggregate amount keeps its full category set instead of any strict subset', async () => {
  const source = await aggregateBudgets();
  const sentence = (scope: string) => `Лимит по ${scope}: ${source.limit.toString()} EUR.`;
  expect(
    checkFinancialResponse(sentence('Food, Transport и Leisure'), source.evidence.current())
      .approved,
  ).toBe(true);
  expect(checkFinancialResponse(sentence('Food'), source.evidence.current()).approved).toBe(false);
  expect(
    checkFinancialResponse(sentence('Food и Transport'), source.evidence.current()).approved,
  ).toBe(false);
});

test('an individual row keeps its own amount, period and category', async () => {
  const source = await aggregateBudgets();
  expect(
    checkFinancialTable(
      {
        title: 'Бюджеты',
        markdown:
          '| Категория | Лимит | Процент |\n| --- | --- | --- |\n| Food | 300.00 EUR | 30% |',
      },
      source.evidence.current(),
    ),
  ).toBe(true);
  expect(
    checkFinancialResponse('За 2026-02 лимит Food: 300 EUR.', source.evidence.current()).approved,
  ).toBe(true);
});

test('every bare number in a financial sentence needs calculator evidence', async () => {
  const request = 'Лимит 3000 RSD, потрачено 1900 RSD. Сколько осталось?';
  const evidence = new FinancialEvidence(request, 'RSD');
  const remaining = new Big('3000').minus('1900');
  await calculate(evidence, '3000 - 1900', remaining);
  expect(
    checkFinancialResponse(`Осталось ${remaining.toString()}.`, evidence.current(), request)
      .approved,
  ).toBe(true);
  expect(
    checkFinancialResponse(
      `Было 4444, осталось ${remaining.toString()}.`,
      evidence.current(),
      request,
    ).approved,
  ).toBe(false);
});

test('a source period year cannot be laundered into a bare remaining amount', async () => {
  const source = await aggregateBudgets();
  expect(checkFinancialResponse(source.output, source.evidence.current()).approved).toBe(true);
  expect(checkFinancialResponse('Осталось 2026.', source.evidence.current()).approved).toBe(false);
});

test('percentage normalization authorizes its denominator, not an invented added principal', async () => {
  const request = 'Запиши 10% от 500 EUR.';
  const valid = new FinancialEvidence(request, 'EUR');
  const expected = new Big('500').times('10').div('100');
  await calculate(valid, '500 EUR * 10 / 100', expected, 'EUR');
  expect(writeError(request, valid, expected, 'EUR')).toBeNull();
  const invalid = new FinancialEvidence(request, 'EUR');
  const inflated = expected.plus('100');
  // Parentheses are outside the calculator grammar; this supported form exercises the same misplaced-scale gate.
  await calculate(invalid, '500 EUR * 10 / 100 + 100', inflated, 'EUR');
  expect(writeError(request, invalid, inflated, 'EUR')).toBeString();
});

test.each([
  ['Food', 'DogFood'],
  ['Кофе', 'Кофе навынос'],
] as const)('overlapping category labels retain the longer individual source: %s / %s', async (short, longer) => {
  const source = await aggregateBudgets([short, longer, 'Other']);
  const percentage = new Big('40').div('200').times(100).round(0, Big.roundHalfUp);
  expect(
    checkFinancialResponse(`Лимит ${longer}: 200 EUR.`, source.evidence.current()).approved,
  ).toBe(true);
  expect(
    checkFinancialTable(
      {
        title: 'Бюджеты',
        markdown: `| Категория | Лимит | Процент |\n| --- | --- | --- |\n| ${longer} | 200.00 EUR | ${percentage.toString()}% |`,
      },
      source.evidence.current(),
    ),
  ).toBe(true);
});

test('a source table title filters categories without changing each individual row scope', async () => {
  const source = await aggregateBudgets();
  mockCategories.findByGroupId.mockReturnValue(
    ['Food', 'Transport'].map((name, index) => ({
      id: index + 1,
      group_id: 1,
      name,
      created_at: '',
    })),
  );
  const categories = await executeTool('get_categories', {}, ctx);
  expect(categories.success).toBe(true);
  expect(categories.output).toBe('Food, Transport');
  source.evidence.record('get_categories', '{}', categories);
  const table = (category: string, amount: string) => ({
    title: categories.output,
    markdown: `| Категория | Лимит |\n| --- | --- |\n| ${category} | ${amount} EUR |`,
  });
  expect(checkFinancialTable(table('Food', '300.00'), source.evidence.current())).toBe(true);
  expect(checkFinancialTable(table('Transport', '200.00'), source.evidence.current())).toBe(true);
  expect(checkFinancialTable(table('Leisure', '400.00'), source.evidence.current())).toBe(false);
});

test('a category-list heading requires exact current metadata and leaves values and captions guarded', async () => {
  const source = await aggregateBudgets();
  const metadata = {
    name: 'get_categories',
    input: '{}',
    output: 'Food, Transport',
    success: true,
  };
  const table = {
    title: metadata.output,
    markdown: '| Category | Limit |\n|---|---|\n| Food | 300.00 EUR |',
  };
  const financial = source.evidence.current();
  expect(checkFinancialTable(table, financial)).toBe(false);
  expect(checkFinancialTable(table, [...financial, { ...metadata, success: false }])).toBe(false);
  expect(checkFinancialTable(table, [...financial, { ...metadata, currentSource: false }])).toBe(
    false,
  );
  const current = [...financial, metadata];
  expect(checkFinancialTable(table, current)).toBe(true);
  expect(checkFinancialTable({ ...table, title: 'Food, Transport, Leisure' }, current)).toBe(false);
  expect(checkFinancialTable({ ...table, caption: 'Everything is fine.' }, current)).toBe(false);
  expect(
    checkFinancialTable(
      { ...table, markdown: '| Category | Limit |\n|---|---|\n| Food | 9999.00 EUR |' },
      current,
    ),
  ).toBe(false);
});

test.each([
  'Осталось 9999 RSD',
  'Бюджет не установлен',
  'Remaining Food',
  'Food because Transport',
])('a recorded category label cannot supply a financial or causal table title: %s', async (label) => {
  const source = await aggregateBudgets([label, 'Transport', 'Leisure']);
  const metadata = {
    name: 'get_categories',
    input: '{}',
    output: label + ', Transport',
    success: true,
  };
  const table = {
    title: metadata.output,
    markdown: '| Category | Limit |\n|---|---|\n| ' + label + ' | 300.00 EUR |',
  };
  const current = [...source.evidence.current(), metadata];
  // The same category cell and amount are valid when the heading makes no unsupported claim.
  expect(checkFinancialTable({ ...table, title: 'Budgets' }, current)).toBe(true);
  expect(checkFinancialTable(table, current)).toBe(false);
});
