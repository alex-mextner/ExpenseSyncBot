/** Operation acknowledgments require the matching current-run action, including short replies. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { Bot } from 'gramio';
import {
  database,
  ExpenseBotAgent,
  logMock,
  makeCtx,
  makeMockBot,
  makeTextResult,
  mockAiStreamRound,
  mockExecuteTool,
  mockToolCallRound,
  resetAgentMocks,
} from './agent-test-harness';
import { checkFinancialResponse, type FinancialToolEvidence } from './financial-evidence';
import type { ToolResult } from './types';

const receipts: { name: string; input: string; request: string; output: string }[] = [
  {
    name: 'delete_expense',
    input: '{"expense_id":801}',
    request: 'Удали расход ID 801.',
    output: 'Expense 801 deleted.',
  },
  {
    name: 'delete_budget',
    input: '{"category":"Food","month":"2026-11"}',
    request: 'Удали бюджет Food за 2026-11.',
    output: 'Budget deleted for Food in 2026-11',
  },
  {
    name: 'set_budget',
    input: '{"category":"Food","amount":100,"currency":"RSD"}',
    request: 'Установи бюджет Food 100 RSD.',
    output: 'Budget set: Food - 100 RSD/month.',
  },
  {
    name: 'update_group_setting',
    input: '{"setting":"bank_cards_enabled","value":"off"}',
    request: 'Измени настройки группы.',
    output: 'Настройки обновлены.',
  },
];

beforeEach(() => {
  resetAgentMocks();
  mockAiStreamRound.mockReset();
  logMock.error.mockClear();
  logMock.warn.mockClear();
  database.exec("UPDATE groups SET default_currency = 'RSD' WHERE id = 1");
  mockExecuteTool.mockImplementation(async (name): Promise<ToolResult> => {
    const receipt = receipts.find((item) => item.name === name);
    if (!receipt) throw new Error('Unexpected operation-completion fixture tool.');
    if (name === 'delete_budget')
      return {
        success: true,
        output: receipt.output,
        deletedBudget: { category: 'Food', month: '2026-11' },
      };
    return { success: true, output: receipt.output };
  });
});
afterEach(() => {
  expect(logMock.error).not.toHaveBeenCalled();
  for (const call of logMock.warn.mock.calls) {
    expect(call.at(-1)).toBe('[FINANCIAL] Answer withheld before delivery');
  }
});

async function answer(request: string, candidate: string) {
  mockAiStreamRound.mockImplementation(async (_options, callbacks) => {
    callbacks.onTextDelta?.(candidate);
    return makeTextResult(candidate);
  });
  const bot = makeMockBot();
  const result = await new ExpenseBotAgent('synthetic-key', makeCtx({ isMention: true })).run(
    request,
    [],
    bot as unknown as Bot,
  );
  const messages = [...bot.api.sendMessage.mock.calls, ...bot.api.editMessageText.mock.calls].map(
    (call) => (call as unknown as [{ text: string }])[0].text,
  );
  return { result, messages };
}

test.each([
  'Расход удалён.',
  'Бюджет удалён.',
  'Бюджет установлен.',
  'Бюджет обновлён.',
  'Настройки обновлены.',
  'Recorded expense.',
  'Recorded spending.',
])('a short confirmation cannot supply a missing operation: %s', async (candidate) => {
  const response = await answer('Да.', candidate);
  expect(mockExecuteTool).not.toHaveBeenCalled();
  expect(response.result).not.toContain(candidate);
  expect(response.messages.some((message) => message.includes(candidate))).toBe(false);
  expect(logMock.warn).toHaveBeenCalled();
});

test.each([
  ['Да.', 'Бюджет установлен?'],
  ['Да.', 'Бюджет не установлен.'],
  ['Как удалить расход?', 'Открой меню.'],
] as const)('questions, negations and ordinary help are not positive completion claims: %s / %s', async (request, candidate) => {
  const response = await answer(request, candidate);
  expect(mockExecuteTool).not.toHaveBeenCalled();
  expect(response.result).toBe(candidate);
  expect(response.messages.some((message) => message.includes(candidate))).toBe(true);
  expect(logMock.warn).not.toHaveBeenCalled();
});

test.each(receipts)('a matching successful $name receipt remains deliverable', async (receipt) => {
  mockToolCallRound(receipt.name, receipt.input);
  const response = await answer(receipt.request, receipt.output);
  expect(mockExecuteTool.mock.calls.map(([name]) => name)).toEqual([receipt.name]);
  expect(response.result).toContain(receipt.output);
  expect(response.messages.some((message) => message.includes(receipt.output))).toBe(true);
  expect(logMock.warn).not.toHaveBeenCalled();
});

const expenseAdded: FinancialToolEvidence = {
  name: 'add_expense',
  input: '{"amount":100,"currency":"RSD","category":"Food"}',
  output: 'Expense added: 100 RSD in Food. ID: 801',
  success: true,
};
const expenseDeleted: FinancialToolEvidence = {
  name: 'delete_expense',
  input: '{"expense_id":801}',
  output: 'Expense ID: 801 deleted.',
  success: true,
};
const budgetRead: FinancialToolEvidence = {
  name: 'get_budgets',
  input: '{"category":"Food"}',
  output: 'Food limit: 100 RSD',
  success: true,
  facts: [{ value: '100', currency: 'RSD', role: 'limit', categories: ['Food'], periods: [] }],
};

test('an expense creation receipt does not prove a deletion of that same record', () => {
  expect(
    checkFinancialResponse('Удалил расход ID 801.', [expenseAdded], 'Да.', 'RSD').approved,
  ).toBe(false);
});

test('every asserted action in an ordinary combined completion needs its own successful family', () => {
  const text = 'Удалил расход ID 801 и установил бюджет Food 100 RSD.';
  const budgetSet = {
    ...budgetRead,
    name: 'set_budget',
    output: 'Budget set: Food - 100 RSD.',
  };
  const missingBudget = checkFinancialResponse(text, [expenseDeleted, budgetRead], 'Да.', 'RSD');
  const missingDeletion = checkFinancialResponse(text, [expenseAdded, budgetSet], 'Да.', 'RSD');
  expect([missingBudget.approved, missingDeletion.approved]).toEqual([false, false]);
  expect(checkFinancialResponse(text, [expenseDeleted, budgetSet], 'Да.', 'RSD')).toMatchObject({
    approved: true,
    financial: true,
    ambiguous: true,
  });
});

test('the actual disabled-budget report label remains a truthful source quote', () => {
  const output = 'Recorded spending in disabled budget categories: 20 EUR';
  expect(
    checkFinancialResponse(
      output,
      [
        {
          name: 'get_budgets',
          input: '{}',
          output,
          success: true,
          facts: [
            { value: '20', currency: 'EUR', role: 'spent', categories: ['Food'], periods: [] },
          ],
        },
      ],
      'Покажи бюджеты.',
      'EUR',
    ),
  ).toMatchObject({ approved: true, ambiguous: false });
});

test.each([
  'Food: 20 EUR/100 EUR (20%) [OK] | remaining: 80 EUR | forecast unavailable: future-dated recorded spending',
  'No budgets set.',
  'No budgets set for 2026-02.',
])('finite budget report metadata is not a completed operation: %s', (output) => {
  expect(
    checkFinancialResponse(
      output,
      [{ name: 'get_budgets', input: '{}', output, success: true }],
      'Покажи бюджеты.',
      'EUR',
    ),
  ).toMatchObject({ approved: true, ambiguous: false });
});
