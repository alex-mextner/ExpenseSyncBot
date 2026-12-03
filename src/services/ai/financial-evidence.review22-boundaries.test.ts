/** Native22 source selection, cancellation and signed operands retain monetary authority. */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type { CurrencyCode } from '../../config/constants';
import { createMockLogger } from '../../test-utils/mocks/logger';
import { currencyAmountTokens } from '../currency/tokens';
import { canonicalJson } from './agent-helpers';
import { clarificationReply } from './financial-conversation';
import {
  checkFinancialResponse,
  checkFinancialTable,
  FinancialEvidence,
  type FinancialToolEvidence,
  monetaryInputError,
  monetaryRequestContext,
} from './financial-evidence';
import { claims } from './financial-evidence-facts';
import { normalizeUserNumberText } from './financial-user-numbers';
import type { FinancialSourceFact } from './types';

const log = createMockLogger();
mock.module('../../utils/logger', () => ({ createLogger: () => log, logger: log }));
const {
  BANK_ACCOUNTS_FIXTURE,
  ctx,
  executeTool,
  mockBankAccounts,
  mockBankTransactions,
  resetAllMocks,
} = await import('./tool-executor.test-support');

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
  amount: number,
  evidence: readonly FinancialToolEvidence[] = [],
  currency = 'RSD',
) {
  return monetaryInputError(
    'add_expense',
    { amount, currency, category: 'Destination' },
    request,
    evidence,
    currency,
  );
}
async function calculate(ledger: FinancialEvidence, expression: string, currency: CurrencyCode) {
  const input = { expression, target_currency: currency };
  const result = await executeTool('calculate', input, ctx);
  expect(result.success).toBe(true);
  ledger.record('calculate', canonicalJson(input), result);
  return result;
}

const categoryHistory = [
  { role: 'user', content: 'Запиши расход 40 RSD' },
  { role: 'assistant', content: 'В какую категорию?' },
];

test.each([
  'Не сохраняй',
  'Не добавляй',
  'Не   сохраняй',
  'Не   добавляй',
  'stop',
  'STOP',
  'do not save',
])('a cancellation cannot restore an earlier expense amount: %s', (reply) => {
  const context = monetaryRequestContext(reply, categoryHistory);
  expect(context).toEqual({ text: reply, currency: null });
  expect(clarificationReply(reply, 'category')).toBeNull();
  expect(writeError(context.text, 40)).toBeString();
});

test.each([
  'Нетфликс',
  'Notion',
  'Кафе & бары',
])('ordinary category names still continue the adjacent request: %s', (reply) => {
  const context = monetaryRequestContext(reply, categoryHistory);
  expect(writeError(context.text, 40)).toBeNull();
  expect(clarificationReply(reply, 'category')).toBe(reply);
});

test.each([
  'В евро',
  'в EUR',
  'in EUR',
  'Да, в евро',
])('a prepositional currency reply retains its authored amount: %s', (reply) => {
  const context = monetaryRequestContext(reply, [
    { role: 'user', content: 'Запиши расход 40' },
    { role: 'assistant', content: 'В какой валюте записать?' },
  ]);
  expect(context).toEqual({ text: 'Запиши расход 40\nEUR', currency: 'EUR' });
  expect(
    monetaryInputError(
      'add_expense',
      { amount: 40, currency: 'EUR', category: 'Taxi' },
      context.text,
      [],
      'RSD',
      context.currency,
    ),
  ).toBeNull();
  expect(
    monetaryInputError(
      'add_expense',
      { amount: 40, currency: 'USD', category: 'Taxi' },
      context.text,
      [],
      'RSD',
      context.currency,
    ),
  ).toBeString();
});

test.each([
  'за ноябрь',
  'в ноябре',
  '15 ноября',
  '15 ноября 2026',
])('a period clarification keeps the price while its date remains metadata: %s', (reply) => {
  const context = monetaryRequestContext(reply, [
    { role: 'user', content: 'Запиши кофе 40 RSD' },
    { role: 'assistant', content: 'Какую дату записать?' },
  ]);
  expect(writeError(context.text, 40)).toBeNull();
  expect(writeError(context.text, 15)).toBeString();
  expect(writeError(context.text, 2026)).toBeString();
});

function expenseFact(id: number, value: string, category = 'Taxi'): FinancialSourceFact {
  return {
    value,
    currency: 'RSD',
    role: 'record',
    categories: [category],
    periods: ['2026-11'],
    recordId: id,
    recordDate: '2026-11-15',
    row: '[id:' + id + '] 2026-11-15 | ' + category + ' | ' + value + ' RSD',
  };
}
function expenseReport(facts: FinancialSourceFact[]): FinancialToolEvidence {
  return {
    name: 'get_expenses',
    input: '{"period":"2026-11"}',
    success: true,
    output: facts.map((fact) => fact.row).join('\n'),
    facts,
  };
}
const taxi = expenseReport([expenseFact(702, '450')]);

test.each([
  'Copy the amount from the saved Medicine expense.',
  'Copy the amount from the Medicine expense.',
  'Copy the amount from the saved Medicine expense; Taxi is the destination.',
])('an unresolved named expense cannot borrow another category: %s', (request) => {
  expect(writeError(request, 450, [taxi])).toBeString();
});
test('a known named expense selects one actual source record', () => {
  const request = 'Copy the amount from the saved Taxi expense.';
  expect(writeError(request, 450, [taxi])).toBeNull();
  expect(
    writeError(request, 450, [expenseReport([expenseFact(702, '450'), expenseFact(703, '500')])]),
  ).toBeString();
});

test.each([
  '№ 702',
  'No 702',
  'No. 702',
  'ID 702',
  '# 702',
])('a record marker supplies identity, never the monetary amount: %s', (marker) => {
  const request = 'Скопируй сумму из записи ' + marker + ' в новый расход.';
  const source = expenseReport([expenseFact(702, '40'), expenseFact(703, '50')]);
  expect(writeError(request, 702)).toBeString();
  expect(writeError(request, 702, [source])).toBeString();
  expect(writeError(request, 40, [source])).toBeNull();
  expect(writeError(request, 50, [source])).toBeString();
});

test.each([
  { expression: 'EUR 100 - EUR 50', currency: 'EUR', output: '50 EUR', amount: 50 },
  { expression: '€100 - €40', currency: 'EUR', output: '60 EUR', amount: 60 },
  { expression: '£100 - £40', currency: 'GBP', output: '60 GBP', amount: 60 },
] satisfies {
  expression: string;
  currency: CurrencyCode;
  output: string;
  amount: number;
}[])('currency-prefixed binary subtraction retains real calculator authority: %j', async ({
  expression,
  currency,
  output,
  amount,
}) => {
  const request = 'Посчитай ' + expression + '.';
  const ledger = new FinancialEvidence(request, currency);
  expect(writeError(request, amount, ledger.current(), currency)).toBeString();
  const result = await calculate(ledger, expression, currency);
  expect(result.output).toBe(output);
  expect(ledger.current().map((entry) => entry.name)).toEqual(['calculate']);
  expect(writeError(request, amount, ledger.current(), currency)).toBeNull();
});

test.each([
  ['-€40', 'EUR'],
  ['-£40', 'GBP'],
] as const)('a genuine unary currency-prefix sign remains an authored refund: %s', (amount, currency) => {
  const request = 'Возврат ' + amount;
  expect(normalizeUserNumberText(request, 'copied')).toBe('-40 ' + currency);
  expect(writeError(request, -40, [], currency)).toBeNull();
  expect(writeError(request, 40, [], currency)).toBeString();
});

test.each([
  ['-100 лари', 'GEL'],
  ['-£100', 'GBP'],
  ['-€100', 'EUR'],
  ['- 100 лари', 'GEL'],
] as const)('signed currency claims cannot match a positive source fact: %s', (amount, currency) => {
  const source: FinancialToolEvidence = {
    name: 'get_expenses',
    input: '{}',
    success: true,
    output: 'Recorded spending: 100 ' + currency,
    facts: [{ value: '100', currency, role: 'spent', categories: [], periods: [] }],
  };
  expect(currencyAmountTokens(amount)).toEqual([
    { amount: '-100', currency, start: 0, end: amount.length },
  ]);
  expect(claims(amount).map(({ value, unit }) => ({ value, unit }))).toEqual([
    { value: '-100', unit: currency },
  ]);
  expect(
    checkFinancialResponse('Потрачено ' + amount + '.', [source], 'Покажи траты.').approved,
  ).toBe(false);
});

function limitFact(value: string): FinancialSourceFact {
  return {
    value,
    currency: 'EUR',
    role: 'limit',
    categories: ['Food'],
    periods: ['2026-11'],
    row: 'Food: 0.00 EUR/' + value + ' EUR',
  };
}
function saveLimit(ledger: FinancialEvidence) {
  const output = 'Budget set: Food = 100.00 EUR for 2026-11';
  ledger.record(
    'set_budget',
    '{"category":"Food","amount":100,"currency":"EUR","month":"2026-11"}',
    {
      success: true,
      output,
      financialFacts: [limitFact('100')],
    },
  );
  return output;
}
function refreshLimit(ledger: FinancialEvidence) {
  ledger.record('get_budgets', '{"month":"2026-11"}', {
    success: true,
    output: 'Food: 0.00 EUR/200.00 EUR',
    financialFacts: [limitFact('200')],
    dataChanged: true,
  });
}

test('an old budget receipt remains visible without authorizing a current-value write', () => {
  const request = 'Скопируй текущий лимит бюджета Food в новый расход.';
  const ledger = new FinancialEvidence(request, 'EUR');
  const receipt = saveLimit(ledger);
  expect(writeError(request, 100, ledger.current(), 'EUR')).toBeNull();
  refreshLimit(ledger);
  expect(ledger.fallback()).toContain(receipt);
  expect(ledger.current().some((entry) => entry.name === 'set_budget')).toBe(true);
  expect(writeError(request, 100, ledger.current(), 'EUR')).toBeString();
  expect(writeError(request, 200, ledger.current(), 'EUR')).toBeNull();
  expect(ledger.checkResponse('Текущий лимит Food: 100 EUR.').approved).toBe(false);
  expect(ledger.checkResponse('Текущий лимит Food: 200 EUR.').approved).toBe(true);
  expect(ledger.checkResponse(receipt, 'Покажи сохранённые операции.').approved).toBe(true);
  const table = (amount: string) => ({
    title: 'Budgets',
    markdown: '| Category | Limit (EUR) |\n| --- | --- |\n| Food | ' + amount + ' |',
  });
  expect(checkFinancialTable(table('100'), ledger.current())).toBe(false);
  expect(checkFinancialTable(table('200'), ledger.current())).toBe(true);
});

test('a superseded budget receipt cannot remain a stable calculator root', async () => {
  const request = 'Скопируй текущий лимит бюджета Food, умноженный на 2, в новый расход.';
  const ledger = new FinancialEvidence(request, 'EUR');
  const receipt = saveLimit(ledger);
  await calculate(ledger, '100 EUR * 2', 'EUR');
  expect(writeError(request, 200, ledger.current(), 'EUR')).toBeNull();
  ledger.invalidateMutableReads();
  expect(ledger.fallback()).toContain(receipt);
  expect(ledger.current().some((entry) => entry.name === 'calculate')).toBe(false);
  expect(writeError(request, 200, ledger.current(), 'EUR')).toBeString();
  refreshLimit(ledger);
  await calculate(ledger, '200 EUR * 2', 'EUR');
  expect(writeError(request, 400, ledger.current(), 'EUR')).toBeNull();
});

test('two real bank-account results supply distinct calculator operands', async () => {
  const account = BANK_ACCOUNTS_FIXTURE[0];
  if (!account) throw new Error('Missing account fixture');
  mockBankAccounts.findByGroupId.mockReturnValue([
    { ...account, id: 31, title: 'First', balance: 100, currency: 'EUR' },
    { ...account, id: 32, title: 'Second', balance: 200, currency: 'EUR' },
  ]);
  const request = 'Скопируй сумму балансов из банковского отчёта.';
  const ledger = new FinancialEvidence(request, 'EUR');
  const input = { bank_name: 'all' };
  const result = await executeTool('get_bank_balances', input, ctx);
  expect(result.success).toBe(true);
  ledger.record('get_bank_balances', canonicalJson(input), result);
  expect(writeError(request, 100, ledger.current(), 'EUR')).toBeString();
  await calculate(ledger, '100 EUR + 200 EUR', 'EUR');
  expect(writeError(request, 300, ledger.current(), 'EUR')).toBeNull();
  ledger.record('get_bank_balances', '{"show_hidden":true}', result);
  await calculate(ledger, '100 EUR + 100 EUR', 'EUR');
  expect(ledger.current().some((entry) => entry.input.includes('100 EUR + 100 EUR'))).toBe(false);
});

test('real bank transaction rows retain distinct IDs and dates for copying and arithmetic', async () => {
  mockBankTransactions.findByGroupId.mockReturnValue([
    {
      id: 701,
      date: '2026-11-15',
      amount: 100,
      currency: 'RSD',
      merchant: 'First',
      merchant_normalized: 'First',
      status: 'confirmed',
      sign_type: 'debit',
      connection_id: 1,
    },
    {
      id: 702,
      date: '2026-11-16',
      amount: 200,
      currency: 'RSD',
      merchant: 'Second',
      merchant_normalized: 'Second',
      status: 'confirmed',
      sign_type: 'debit',
      connection_id: 1,
    },
  ]);
  const request = 'Скопируй сумму из банковского отчёта.';
  const ledger = new FinancialEvidence(request, 'RSD');
  const result = await executeTool('get_bank_transactions', { period: '2026-11' }, ctx);
  expect(result.success).toBe(true);
  ledger.record('get_bank_transactions', '{"period":"2026-11"}', result);
  await calculate(ledger, '100 RSD + 200 RSD', 'RSD');
  expect(writeError(request, 300, ledger.current())).toBeNull();
  expect(writeError('Скопируй сумму из записи ID 701.', 100, ledger.current())).toBeNull();
  expect(writeError('Скопируй сумму из записи ID 701.', 200, ledger.current())).toBeString();
  expect(writeError('Скопируй сумму из записи за 2026-11-16.', 200, ledger.current())).toBeNull();
  expect(writeError('Скопируй сумму из записи за 2026-11-16.', 100, ledger.current())).toBeString();
});
