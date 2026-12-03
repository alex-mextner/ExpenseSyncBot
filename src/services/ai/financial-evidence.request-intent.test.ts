/** Financial request intent, clarification and aggregate scope stay bound to real tool evidence. */
import { afterEach, beforeEach, expect, mock, setSystemTime, test } from 'bun:test';
import { makeExpense } from '../../test-utils/fixtures';
import { createMockLogger } from '../../test-utils/mocks/logger';

const log = createMockLogger();
mock.module('../../utils/logger.ts', () => ({ createLogger: () => log, logger: log }));
const { checkFinancialResponse, FinancialEvidence, monetaryInputError, monetaryRequestContext } =
  await import('./financial-evidence');
const { guardFinancialAnswer } = await import('./financial-response-guard');
const { ctx, executeTool, mockExpenses, resetAllMocks } = await import(
  './tool-executor.test-support'
);

beforeEach(() => {
  resetAllMocks();
  log.error.mockClear();
  log.warn.mockClear();
});
afterEach(() => {
  setSystemTime();
  expect(log.error).not.toHaveBeenCalled();
  expect(log.warn).not.toHaveBeenCalled();
});

const auxiliary = [{ name: 'get_categories', input: '{}', output: 'Кофе, Еда', success: true }];
const receipt = 'Expense added: 100.00 RSD in Coffee on 2026-11-15. ID: 901';

test.each([
  'Ок.',
  'Хорошо.',
  'Готово ✅',
  'Внёс в Еду.',
  'Учтено.',
  'Принято.',
  'Сделано!',
])('an implicit amount cannot receive an unsupported completion: %s', (response) => {
  expect(checkFinancialResponse(response, auxiliary, 'Кофе 350').approved).toBe(false);
});

test.each([
  ['Запиши такси', 'Сколько стоило такси?', '1900'],
  ['Поставь бюджет на Еду', 'Какой лимит поставить?', '300'],
])('an amount clarification cannot claim an unexecuted operation: %s', (request, question, amount) => {
  const context = monetaryRequestContext(amount, [
    { role: 'user', content: request },
    { role: 'assistant', content: question },
  ]);
  expect(checkFinancialResponse('Ок.', auxiliary, context.text).approved).toBe(false);
  expect(checkFinancialResponse('Внёс.', auxiliary, context.text).approved).toBe(false);
});

test('creating a category or rendering a table cannot confirm the requested implicit expense', () => {
  const evidence = new FinancialEvidence('Кофе 350, покажи таблицу');
  evidence.record('manage_category', '{"name":"Кофе","action":"add"}', {
    success: true,
    output: 'Category created: Кофе',
  });
  evidence.record('render_table', '{}', { success: true, output: 'Table will be sent.' });
  expect(evidence.checkResponse('Готово.').approved).toBe(false);
});

test('a receipt for one requested purchase cannot imply that both were saved', () => {
  const evidence = new FinancialEvidence('Запиши кофе 100 RSD и такси 200 RSD', 'RSD');
  evidence.record('add_expense', '{"amount":100,"currency":"RSD","category":"Coffee"}', {
    success: true,
    output: receipt,
  });
  expect(evidence.checkResponse('Готово.').approved).toBe(false);
  expect(evidence.checkResponse(receipt)).toMatchObject({ approved: true, ambiguous: false });
  expect(evidence.fallback()).toContain('ID: 901');
  expect(evidence.fallback()).not.toContain('Готово');
});

test('one deleted id cannot confirm a request for two deletions', () => {
  const evidence = new FinancialEvidence('Удали расход ID 702 и 703');
  evidence.record('delete_expense', '{"expense_id":702}', {
    success: true,
    output: 'Expense deleted. ID: 702',
  });
  expect(evidence.checkResponse('Готово.').approved).toBe(false);
});

test('a plain display acknowledgment and a truthful missing receipt remain available', () => {
  const evidence = new FinancialEvidence('Покажи таблицу');
  evidence.record('render_table', '{}', { success: true, output: 'Table will be sent.' });
  expect(evidence.checkResponse('Готово.').approved).toBe(true);
  expect(checkFinancialResponse('Не записал.', auxiliary, 'Кофе 350').approved).toBe(true);
  expect(checkFinancialResponse('Спасибо!', auxiliary, 'Кофе 350').approved).toBe(true);
});

function writeError(
  request: string,
  evidence: InstanceType<typeof FinancialEvidence>,
  amount: number,
  currency = 'RSD',
) {
  return monetaryInputError(
    'add_expense',
    { amount, currency, category: 'Taxi' },
    request,
    evidence.current(),
    currency,
  );
}

async function priorExpense(request: string) {
  mockExpenses.findByDateRange.mockReturnValue([
    makeExpense({
      id: 41,
      category: 'Taxi',
      amount: 450,
      eur_amount: 3.82,
      currency: 'RSD',
      date: '2026-11-15',
    }),
  ]);
  const input = { period: '2026-11' };
  const result = await executeTool('get_expenses', input, ctx);
  expect(result.success).toBe(true);
  expect(result.output).toContain('450.00 RSD');
  const evidence = new FinancialEvidence(request, 'RSD');
  evidence.record('get_expenses', JSON.stringify(input), result);
  return evidence;
}

async function calculate(
  evidence: InstanceType<typeof FinancialEvidence>,
  expression: string,
  expected: string,
  target_currency = 'RSD',
) {
  const input = { expression, target_currency };
  const result = await executeTool('calculate', input, ctx);
  expect(result).toMatchObject({ success: true, output: expected });
  evidence.record('calculate', JSON.stringify(input), result);
}

test('a previous expense is not the missing amount for a new purchase', async () => {
  const request = 'Запиши такси';
  const evidence = await priorExpense(request);
  expect(writeError(request, evidence, 450)).toBeString();
  await calculate(evidence, '450 RSD', '450 RSD');
  expect(writeError(request, evidence, 450)).toBeString();
});

test('an explicit request to repeat a source amount keeps its existing copy authority', async () => {
  const request = 'Повтори сумму из записи о такси.';
  const evidence = await priorExpense(request);
  expect(writeError(request, evidence, 450)).toBeNull();
});

test('a budget limit is not an unstated price for a new purchase', () => {
  const request = 'Запиши такси';
  const evidence = new FinancialEvidence(request, 'RSD');
  evidence.record('get_budgets', '{}', {
    success: true,
    dataChanged: false,
    output: 'Taxi: 0.00 RSD/450.00 RSD',
    financialFacts: [
      {
        value: '450.00',
        currency: 'RSD',
        role: 'limit',
        categories: ['Taxi'],
        periods: ['2026-11'],
      },
    ],
  });
  expect(writeError(request, evidence, 450)).toBeString();
  expect(writeError('Скопируй лимит бюджета Taxi.', evidence, 450)).toBeNull();
});

test('a clarified currency applies only to the amount without an authored currency', () => {
  const context = monetaryRequestContext('RSD', [
    { role: 'user', content: 'Запиши кофе 350 и такси 20 EUR' },
    { role: 'assistant', content: 'Уточни валюту: 350 RSD или EUR?' },
  ]);
  const error = (amount: number, currency: string) =>
    monetaryInputError(
      'add_expense',
      { amount, currency, category: 'Test' },
      context.text,
      [],
      'EUR',
      context.currency,
    );
  expect(error(350, 'RSD')).toBeNull();
  expect(error(20, 'EUR')).toBeNull();
  expect(error(350, 'EUR')).toBeString();
  expect(error(20, 'RSD')).toBeString();
});

test.each([
  ['Запиши 3 покупки по 40', '3 * 40'],
  ['Запиши три покупки по 40', '40 * 3'],
])('an implicit per-purchase price needs and then accepts real calculator evidence: %s', async (request, expression) => {
  const evidence = new FinancialEvidence(request, 'RSD');
  expect(writeError(request, evidence, 120)).toBeString();
  await calculate(evidence, expression, '120');
  expect(writeError(request, evidence, 120)).toBeNull();
});

test.each([
  'Умножь 3 операции на 40',
  'Умножь 3 дня на 40',
  'Запиши 3 покупки по 40 операций',
])('a count or duration without a monetary unit price cannot become money: %s', async (request) => {
  const evidence = new FinancialEvidence(request, 'RSD');
  await calculate(evidence, '3 * 40', '120');
  expect(writeError(request, evidence, 120)).toBeString();
});

test.each([
  'usd',
  ' usd ',
])('a normalized currency keeps an unrelated rejection visible: %s', (currency) => {
  const evidence = new FinancialEvidence();
  evidence.recordFailure(
    'add_expense',
    JSON.stringify({ amount: 20, currency, category: 'Food' }),
    'TOOL_SCHEMA_NOT_EXPOSED: discover first.',
  );
  evidence.record('add_expense', '{"amount":20,"currency":"EUR","category":"Food"}', {
    success: true,
    output: 'Expense added: 20.00 EUR in Food on 2026-11-15. ID: 902',
  });
  expect(evidence.hasFailures()).toBe(true);
  expect(evidence.fallback()).toContain('Операция не выполнена');
  expect(evidence.fallback()).toContain('ID: 902');
});

test('normalizing the same currency still resolves its earlier known rejection', () => {
  const evidence = new FinancialEvidence();
  evidence.recordFailure(
    'add_expense',
    '{"amount":20,"currency":" usd ","category":"Food"}',
    'TOOL_SCHEMA_NOT_EXPOSED: discover first.',
  );
  evidence.record('add_expense', '{"amount":20,"currency":"USD","category":"Food"}', {
    success: true,
    output: 'Expense added: 20.00 USD in Food on 2026-11-15. ID: 903',
  });
  expect(evidence.hasFailures()).toBe(false);
});

const clarification = 'Уточни валюту: 350 RSD или EUR?';
function rejectedPurchase() {
  const evidence = new FinancialEvidence('Запиши кофе 350', 'RSD');
  evidence.recordFailure(
    'add_expense',
    '{"amount":350,"currency":"EUR","category":"Coffee"}',
    'Not run: the monetary amount must be copied from the user.',
  );
  return evidence;
}

test('one confirmed preflight refusal can ask for clarification without losing the next-turn context', async () => {
  const evidence = rejectedPurchase();
  const response = await guardFinancialAnswer({
    response: clarification,
    evidence,
    userMessage: 'Запиши кофе 350',
    repair: async () => '',
    classifier: { apiKey: '' },
  });
  expect(response).toBe(clarification);
  expect(evidence.hasFailures()).toBe(true);
  const resumed = monetaryRequestContext('EUR', [
    { role: 'user', content: 'Запиши кофе 350' },
    { role: 'assistant', content: response },
  ]);
  expect(
    monetaryInputError(
      'add_expense',
      { amount: 350, currency: 'EUR', category: 'Coffee' },
      resumed.text,
      [],
      'RSD',
      resumed.currency,
    ),
  ).toBeNull();
});

test.each([
  'failed',
  'unknown',
] as const)('a clarification cannot hide a sibling with %s outcome', async (phase) => {
  const evidence = rejectedPurchase();
  evidence.recordFailure(
    'add_expense',
    '{"amount":200,"currency":"RSD","category":"Taxi"}',
    'Not confirmed.',
    phase,
  );
  const response = await guardFinancialAnswer({
    response: clarification,
    evidence,
    repair: async () => '',
    classifier: { apiKey: '' },
  });
  expect(response).toBe(evidence.fallback());
  expect(response).toContain('Taxi');
});

test('a clarification cannot replace a completed sibling receipt', async () => {
  const evidence = rejectedPurchase();
  evidence.record('add_expense', '{"amount":100,"currency":"RSD","category":"Food"}', {
    success: true,
    output: receipt,
  });
  const response = await guardFinancialAnswer({
    response: clarification,
    evidence,
    repair: async () => '',
    classifier: { apiKey: '' },
  });
  expect(response).toBe(evidence.fallback());
  expect(response).toContain('ID: 901');
  expect(response).toContain('Coffee');
});

test.each([
  true,
  false,
])('a real multi-month total keeps every month and cannot become one month with summary_only=%s', async (summary_only) => {
  setSystemTime(new Date('2026-11-15T12:00:00Z'));
  const rows = [
    makeExpense({ id: 801, date: '2026-09-15', category: 'Food', amount: 100, eur_amount: 100 }),
    makeExpense({ id: 802, date: '2026-10-15', category: 'Food', amount: 200, eur_amount: 200 }),
    makeExpense({ id: 803, date: '2026-11-15', category: 'Food', amount: 300, eur_amount: 300 }),
  ];
  mockExpenses.findByDateRange.mockImplementation((group, start, end) => {
    expect(group).toBe(ctx.groupId);
    return rows.filter((row) => row.date >= start && row.date <= end);
  });
  const input = { period: 'last_3_months', summary_only };
  const result = await executeTool('get_expenses', input, ctx);
  expect(result.success).toBe(true);
  expect(result.output).toContain('Period: 2026-09-01 to 2026-11-30');
  expect(result.output).toContain('600.00 EUR');
  expect(result.financialFacts?.find((fact) => fact.role === 'total')?.periods).toEqual([
    '2026-09',
    '2026-10',
    '2026-11',
  ]);
  const evidence = new FinancialEvidence('Покажи расходы.');
  evidence.record('get_expenses', JSON.stringify(input), result);
  expect(evidence.checkResponse('Всего за сентябрь, октябрь и ноябрь: 600.00 EUR.').approved).toBe(
    true,
  );
  expect(evidence.checkResponse('Всего за 2026-09, 2026-10 и 2026-11: 600.00 EUR.').approved).toBe(
    true,
  );
  expect(evidence.checkResponse('Всего за сентябрь: 600.00 EUR.').approved).toBe(false);
  expect(evidence.checkResponse('Всего за 2026-09: 600.00 EUR.').approved).toBe(false);
  expect(evidence.checkResponse('Всего: 600.00 EUR.').approved).toBe(true);
  expect(evidence.checkResponse(result.output ?? '')).toMatchObject({
    approved: true,
    ambiguous: false,
  });
});

test('a source amount as an identity calculation still cannot supply an unstated purchase price', async () => {
  const request = 'Запиши такси';
  const evidence = await priorExpense(request);
  await calculate(evidence, '450 RSD', '450 RSD');
  expect(writeError(request, evidence, 450)).toBeString();
});

test('a multi-month aggregate may not be relabeled as spending for its first month', async () => {
  setSystemTime(new Date('2026-11-15T12:00:00Z'));
  mockExpenses.findByDateRange.mockReturnValue([
    makeExpense({ id: 801, date: '2026-09-15', amount: 100, eur_amount: 100 }),
    makeExpense({ id: 802, date: '2026-10-15', amount: 200, eur_amount: 200 }),
    makeExpense({ id: 803, date: '2026-11-15', amount: 300, eur_amount: 300 }),
  ]);
  const input = { period: 'last_3_months', summary_only: true };
  const result = await executeTool('get_expenses', input, ctx);
  expect(result.success).toBe(true);
  expect(result.output).toContain('600.00 EUR');
  const evidence = new FinancialEvidence('Покажи расходы.');
  evidence.record('get_expenses', JSON.stringify(input), result);
  expect(evidence.checkResponse('Всего за 2026-09: 600.00 EUR.').approved).toBe(false);
});

test('a real bare calculation cannot override the clarified currency with the group default', async () => {
  const context = monetaryRequestContext('RSD', [
    { role: 'user', content: 'Запиши кофе 300 и 50 и такси 20 EUR' },
    { role: 'assistant', content: 'Уточни валюту: 300 RSD или EUR?' },
  ]);
  const evidence = new FinancialEvidence(context.text, 'EUR');
  await calculate(evidence, '300 + 50', '350', 'EUR');
  const error = (amount: number, currency: string) =>
    monetaryInputError(
      'add_expense',
      { amount, currency, category: 'Test' },
      context.text,
      evidence.current(),
      'EUR',
      context.currency,
    );
  expect(error(350, 'EUR')).toBeString();
  expect(error(350, 'RSD')).toBeNull();
  expect(error(20, 'EUR')).toBeNull();
});

test('a derived amount is grounded in the clarified currency during monetary preflight', async () => {
  const context = monetaryRequestContext('RSD', [
    { role: 'user', content: 'Запиши кофе 100 и 50' },
    { role: 'assistant', content: 'Уточни валюту: 100 RSD или EUR?' },
  ]);
  const evidence = new FinancialEvidence(context.text, 'RSD');
  await calculate(evidence, '100 RSD + 50 RSD', '150 RSD');
  expect(
    monetaryInputError(
      'add_expense',
      { amount: 150, currency: 'RSD', category: 'Coffee' },
      context.text,
      evidence.current(),
      'EUR',
      context.currency,
    ),
  ).toBeNull();
});

test.each([
  [
    'Создай категорию Coffee, такси 350',
    'manage_category',
    '{"action":"create","name":"Coffee"}',
    'Category "Coffee" created.',
  ],
  [
    'Установи валюту группы RSD и кофе 350',
    'update_group_setting',
    '{"setting":"default_currency","value":"RSD"}',
    'Default currency updated.',
  ],
  ['Покажи таблицу расходов и кофе 350', 'render_table', '{}', 'Table will be sent.'],
])('a completed nonmonetary action cannot hide an implicit sibling expense: %s', (request, name, input, output) => {
  const evidence = new FinancialEvidence(request, 'RSD');
  evidence.record(name, input, { success: true, output });
  expect(evidence.checkResponse('Готово.').approved).toBe(false);
  expect(evidence.checkResponse('Ок.').approved).toBe(false);
});

test('a financial read cannot acknowledge a requested table that was not rendered', () => {
  const evidence = new FinancialEvidence('Покажи бюджеты таблицей.');
  evidence.record('get_budgets', '{}', {
    success: true,
    output: 'Food: 10.00 EUR/100.00 EUR',
  });
  expect(evidence.checkResponse('Готово.').approved).toBe(false);
  expect(evidence.checkResponse('Ок.').approved).toBe(false);
});
