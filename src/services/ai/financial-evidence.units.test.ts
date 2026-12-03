/** Calculator provenance keeps authored occurrences and nonmonetary units through later results. */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { makeExpense } from '../../test-utils/fixtures';
import { createMockLogger } from '../../test-utils/mocks/logger';

const log = createMockLogger();
mock.module('../../utils/logger.ts', () => ({ createLogger: () => log, logger: log }));
const { FinancialEvidence, monetaryInputError } = await import('./financial-evidence');
const { ctx, executeTool, mockBudgets, mockExpenses, resetAllMocks } = await import(
  './tool-executor.test-support'
);

beforeEach(() => {
  resetAllMocks();
  log.error.mockClear();
  log.warn.mockClear();
});
afterEach(() => {
  expect(log.error).not.toHaveBeenCalled();
  expect(log.warn).not.toHaveBeenCalled();
});

function writeError(
  request: string,
  ledger: InstanceType<typeof FinancialEvidence>,
  amount: number,
  currency = 'EUR',
) {
  return monetaryInputError(
    'add_expense',
    { amount, currency, category: 'Food' },
    request,
    ledger.current(),
    'EUR',
  );
}

async function calculate(
  ledger: InstanceType<typeof FinancialEvidence>,
  expression: string,
  expected: string,
  currency = 'EUR',
) {
  const input = { expression, target_currency: currency };
  const result = await executeTool('calculate', input, ctx);
  expect(result).toMatchObject({ success: true, output: expected });
  ledger.record('calculate', JSON.stringify(input), result);
}

async function budgetSource(request: string, secondCategory?: string) {
  const month = '2026-02';
  mockBudgets.getAllBudgetsForMonth.mockReturnValue([
    {
      id: 1,
      group_id: 1,
      category: 'Food',
      month,
      limit_amount: 200,
      currency: 'EUR',
      created_at: '',
      updated_at: '',
    },
    ...(secondCategory
      ? [
          {
            id: 2,
            group_id: 1,
            category: secondCategory,
            month,
            limit_amount: 200,
            currency: 'EUR' as const,
            created_at: '',
            updated_at: '',
          },
        ]
      : []),
  ]);
  mockExpenses.findByDateRange.mockReturnValue([
    makeExpense({
      category: 'Food',
      amount: 60,
      eur_amount: 60,
      currency: 'EUR',
      date: '2026-02-05',
    }),
    ...(secondCategory
      ? [
          makeExpense({
            id: 2,
            category: secondCategory,
            amount: 60,
            eur_amount: 60,
            currency: 'EUR',
            date: '2026-02-05',
          }),
        ]
      : []),
  ]);
  const result = await executeTool('get_budgets', { month }, ctx);
  expect(result.success).toBe(true);
  expect(result.financialFacts?.some((fact) => fact.value === '30' && fact.currency === '%')).toBe(
    true,
  );
  const ledger = new FinancialEvidence(request, 'EUR');
  ledger.record('get_budgets', JSON.stringify({ month }), result);
  return ledger;
}

test('a percentage from a real budget report remains nonmonetary after bare calculation', async () => {
  const request = 'Умножь процент использования бюджета Food на 2.';
  const ledger = await budgetSource(request);
  expect(writeError(request, ledger, 60)).toBeString();
  await calculate(ledger, '30 * 2', '60');
  expect(writeError(request, ledger, 60)).toBeString();
});

test.each([
  ['Сложи 4 операции и 2 операции.', '4 + 2', '6', 6],
  ['Сложи срок 5 дней и 2 дня.', '5 + 2', '7', 7],
] as const)('an explicit count or duration cannot become money: %s', async (request, expression, output, amount) => {
  const ledger = new FinancialEvidence(request, 'EUR');
  await calculate(ledger, expression, output);
  expect(writeError(request, ledger, amount)).toBeString();
});

test('a percent denominator in another arithmetic term does not normalize a monetary product', async () => {
  const request = 'Сумма 200 EUR; ставка 15%; контрольные числа 10 и 100.';
  const ledger = new FinancialEvidence(request, 'EUR');
  await calculate(ledger, '200 EUR * 15 + 10 / 100', '3000.1 EUR');
  expect(writeError(request, ledger, 3000.1)).toBeString();
});

test.each([
  ['Посчитай 10% от 100 EUR.', '100 EUR * 10 / 100', '10 EUR', 10],
  ['Увеличь 100 EUR на 10%.', '100 EUR + 10%', '110 EUR', 110],
] as const)('a supported monetary percentage calculation stays grounded: %s', async (request, expression, output, amount) => {
  const ledger = new FinancialEvidence(request, 'EUR');
  await calculate(ledger, expression, output);
  expect(writeError(request, ledger, amount)).toBeNull();
});

test('a monetary total divided by an explicit operation count retains its currency', async () => {
  const request = 'Раздели 120 EUR на 3 операции.';
  const ledger = new FinancialEvidence(request, 'EUR');
  await calculate(ledger, '120 EUR / 3', '40 EUR');
  expect(writeError(request, ledger, 40)).toBeNull();
});

test.each([
  'add_expense',
  'set_budget',
])('prewrite currency spelling matches the executor and confirmed clarification for %s', (name) => {
  expect(
    monetaryInputError(
      name,
      { amount: 20, currency: ' usd ', category: 'Food' },
      '20 USD Food',
      [],
      'EUR',
      'USD',
    ),
  ).toBeNull();
});

test('authored occurrence limits survive a calculated intermediate without global consumption', async () => {
  const request = 'Сложи 20 EUR и 5 EUR. Проверь тот же расчёт ещё раз.';
  const ledger = new FinancialEvidence(request, 'EUR');
  await calculate(ledger, '20 EUR + 5 EUR', '25 EUR');
  expect(writeError(request, ledger, 25)).toBeNull();
  await calculate(ledger, '20 EUR + 5 EUR', '25 EUR');
  expect(writeError(request, ledger, 25)).toBeNull();
  await calculate(ledger, '25 EUR + 25 EUR', '50 EUR');
  expect(writeError(request, ledger, 50)).toBeString();
});

test('an authored scale pair remains one occurrence through a calculated intermediate', async () => {
  const request = 'Переведи 4к RSD в обычную запись.';
  const ledger = new FinancialEvidence(request, 'RSD');
  await calculate(ledger, '4 * 1000', '4000', 'RSD');
  expect(
    ledger.current().some((source) => source.name === 'calculate' && source.output === '4000'),
  ).toBe(true);
  expect(writeError(request, ledger, 4000, 'RSD')).toBeNull();
  await calculate(ledger, '4000 + 4000', '8000', 'RSD');
  expect(writeError(request, ledger, 8000, 'RSD')).toBeString();
});

test('inherited currency preserves a single-use intermediate and its transitive authored limits', async () => {
  const request = 'Сложи 20 RSD и 5 RSD, затем прибавь 3 RSD.';
  const ledger = new FinancialEvidence(request, 'RSD');
  await calculate(ledger, '20 + 5', '25', 'RSD');
  expect(writeError(request, ledger, 25, 'RSD')).toBeNull();
  await calculate(ledger, '25 + 3', '28', 'RSD');
  expect(writeError(request, ledger, 28, 'RSD')).toBeNull();
  await calculate(ledger, '28 + 28', '56', 'RSD');
  expect(writeError(request, ledger, 56, 'RSD')).toBeString();
});

test('intermediates from actual read facts retain reusable trusted provenance', async () => {
  const request = 'Удвой лимит бюджета Food, затем удвой полученный результат.';
  const ledger = await budgetSource(request);
  await calculate(ledger, '200 EUR + 200 EUR', '400 EUR');
  await calculate(ledger, '400 EUR + 400 EUR', '800 EUR');
  expect(writeError(request, ledger, 800)).toBeNull();
});

test('one explicit doubling cannot be reused through its calculated result', async () => {
  const request = 'Удвой лимит бюджета Food.';
  const ledger = await budgetSource(request);
  await calculate(ledger, '200 EUR + 200 EUR', '400 EUR');
  expect(writeError(request, ledger, 400)).toBeNull();
  await calculate(ledger, '400 EUR + 400 EUR', '800 EUR');
  expect(writeError(request, ledger, 800)).toBeString();
});

test('an explicit doubling does not authorize a third copy of the source', async () => {
  const request = 'Удвой лимит бюджета Food.';
  const ledger = await budgetSource(request);
  await calculate(ledger, '200 EUR + 200 EUR + 200 EUR', '600 EUR');
  expect(writeError(request, ledger, 600)).toBeString();
});

test.each([
  'Не удвой лимит бюджета Food.',
  'Скопируй лимит из отчёта бюджета Food; комментарий: удвой.',
])('a negated or incidental doubling verb grants no repeated source: %s', async (request) => {
  const ledger = await budgetSource(request);
  await calculate(ledger, '200 EUR + 200 EUR', '400 EUR');
  expect(writeError(request, ledger, 400)).toBeString();
});

test('retrying the same successful doubling does not consume the next authored step', async () => {
  const request = 'Удвой лимит бюджета Food, затем удвой полученный результат.';
  const ledger = await budgetSource(request);
  await calculate(ledger, '200 EUR + 200 EUR', '400 EUR');
  await calculate(ledger, '200 EUR + 200 EUR', '400 EUR');
  expect(writeError(request, ledger, 400)).toBeNull();
  await calculate(ledger, '400 EUR + 400 EUR', '800 EUR');
  expect(writeError(request, ledger, 800)).toBeNull();
});

test('a coincident authored amount cannot leave the first doubling intent unused', async () => {
  const request = 'Удвой лимит бюджета Food 200 EUR.';
  const ledger = await budgetSource(request);
  await calculate(ledger, '200 EUR + 200 EUR', '400 EUR');
  expect(writeError(request, ledger, 400)).toBeNull();
  await calculate(ledger, '400 EUR + 400 EUR', '800 EUR');
  expect(writeError(request, ledger, 800)).toBeString();
});

test('equal limits from distinct budgets remain independent calculator operands', async () => {
  const request = 'Скопируй сумму лимитов из отчёта бюджетов и добавь 10 EUR.';
  const ledger = await budgetSource(request, 'Taxi');
  // The report total is 400, so only the actual grounded calculation can authorize 410.
  expect(writeError(request, ledger, 410)).toBeString();
  await calculate(ledger, '200 EUR + 200 EUR + 10 EUR', '410 EUR');
  expect(writeError(request, ledger, 410)).toBeNull();
});

// Authored operands retain their unit even when another current source has the same digits.
test.each([
  ['Умножь 10 на 3.', true],
  ['Умножь 10 EUR на 3.', true],
  ['Умножь 10% на 3.', false],
] as const)('an unrelated matching report value cannot choose an authored unit: %s', async (request, monetary) => {
  const ledger = new FinancialEvidence(request, 'EUR');
  ledger.record('get_budgets', '{}', {
    success: true,
    output: 'Other limit: 10 RSD',
    financialFacts: [
      { value: '10', currency: 'RSD', role: 'limit', categories: ['Other'], periods: [] },
    ],
  });
  await calculate(ledger, '10 * 3', '30');
  expect(writeError(request, ledger, 30, 'RSD')).toBeString();
  if (monetary) expect(writeError(request, ledger, 30, 'EUR')).toBeNull();
  else expect(writeError(request, ledger, 30, 'EUR')).toBeString();
});

test('prewrite default rules retain strict budgets and legacy expense defaults', () => {
  const input = { amount: 20, category: 'Food' };
  const request = '20 EUR Food';
  expect(monetaryInputError('set_budget', input, request, [], 'EUR')).toBeNull();
  for (const currency of [null, '']) {
    expect(
      monetaryInputError('set_budget', { ...input, currency }, request, [], 'EUR'),
    ).toBeString();
    expect(
      monetaryInputError('add_expense', { ...input, currency }, request, [], 'EUR'),
    ).toBeNull();
  }
});
