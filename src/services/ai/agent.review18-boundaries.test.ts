/** Public agent flow keeps clarified currency and each refused operation occurrence. */
import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import type { Bot } from 'gramio';
import type { ChatMessage } from '../../database/types';
import {
  database,
  ExpenseBotAgent,
  env,
  logMock,
  makeCtx,
  makeMockBot,
  makeTextResult,
  mockAiStreamRound,
  mockExecuteTool,
  mockToolCallRound,
  mockToolCallsRound,
  resetAgentMocks,
} from './agent-test-harness';

const originalMode = env.AI_TOOL_SCHEMA_MODE;
const originalUsers = env.AI_TOOL_SCHEMA_USER_IDS;
beforeEach(() => {
  setSystemTime(new Date('2026-11-15T12:00:00Z'));
  resetAgentMocks();
  mockAiStreamRound.mockReset();
  logMock.error.mockClear();
  logMock.warn.mockClear();
  env.AI_TOOL_SCHEMA_MODE = 'full';
  env.AI_TOOL_SCHEMA_USER_IDS = undefined;
  database.exec("UPDATE groups SET default_currency = 'RSD' WHERE id = 1");
});
afterEach(() => {
  env.AI_TOOL_SCHEMA_MODE = originalMode;
  env.AI_TOOL_SCHEMA_USER_IDS = originalUsers;
  setSystemTime();
  expect(logMock.error).not.toHaveBeenCalled();
});

function answerRounds(response: string) {
  mockAiStreamRound.mockImplementation(async (_options, callbacks) => {
    callbacks.onTextDelta?.(response);
    return makeTextResult(response);
  });
}

const history: ChatMessage[] = [
  {
    id: 1,
    group_id: 1,
    user_id: 10,
    message_thread_id: null,
    created_at: '2026-11-15 11:00:00',
    role: 'user',
    content: 'Participant: Запиши такси в евро',
    user_content: 'Запиши такси в евро',
  },
  {
    id: 2,
    group_id: 1,
    user_id: 10,
    message_thread_id: null,
    created_at: '2026-11-15 11:00:01',
    role: 'assistant',
    content: 'Сколько стоило такси?',
  },
];

test('a bare amount after an amount question reaches the write in the originally authored currency', async () => {
  const receipt = 'Expense added: 20.00 EUR in Taxi on 2026-11-15. ID: 811';
  mockExecuteTool.mockResolvedValue({ success: true, output: receipt });
  mockToolCallRound('add_expense', '{"amount":20,"currency":"EUR","category":"Taxi"}');
  answerRounds(receipt);
  const result = await new ExpenseBotAgent('synthetic-key', makeCtx({ isMention: true })).run(
    'Participant: 20',
    history,
    makeMockBot() as unknown as Bot,
    {
      userMessage: '20',
      history: history.map((message) => ({
        role: message.role,
        content: message.role === 'user' ? (message.user_content ?? '') : message.content,
      })),
    },
  );
  expect(mockExecuteTool).toHaveBeenCalledTimes(1);
  expect(mockExecuteTool.mock.calls[0]?.[1]).toEqual({
    amount: 20,
    currency: 'EUR',
    category: 'Taxi',
    date: '2026-11-15',
  });
  expect(result).toContain(receipt);
  expect(logMock.warn).not.toHaveBeenCalled();
});

test('the group default cannot replace the currency authored before an amount question', async () => {
  const receipt = 'Expense added: 20.00 RSD in Taxi on 2026-11-15. ID: 812';
  mockExecuteTool.mockResolvedValue({ success: true, output: receipt });
  mockToolCallRound('add_expense', '{"amount":20,"currency":"RSD","category":"Taxi"}');
  answerRounds(receipt);
  const result = await new ExpenseBotAgent('synthetic-key', makeCtx({ isMention: true })).run(
    'Participant: 20',
    history,
    makeMockBot() as unknown as Bot,
    {
      userMessage: '20',
      history: history.map((message) => ({
        role: message.role,
        content: message.role === 'user' ? (message.user_content ?? '') : message.content,
      })),
    },
  );
  expect(mockExecuteTool).not.toHaveBeenCalled();
  expect(result).not.toContain(receipt);
  expect(result).toContain('Операция не выполнена');
  expect(logMock.warn).not.toHaveBeenCalled();
});

const expenseInput = '{"amount":100,"currency":"RSD","category":"Coffee"}';
const firstReceipt = 'Expense added: 100.00 RSD in Coffee on 2026-11-15. ID: 821';
const secondReceipt = 'Expense added: 100.00 RSD in Coffee on 2026-11-15. ID: 822';

test('one retry after two identical unexposed calls retains the other requested occurrence', async () => {
  env.AI_TOOL_SCHEMA_MODE = 'lazy';
  mockExecuteTool.mockResolvedValue({ success: true, output: firstReceipt });
  mockToolCallsRound([
    ['add_expense', expenseInput],
    ['add_expense', expenseInput],
  ]);
  mockToolCallRound('add_expense', expenseInput);
  answerRounds(firstReceipt);
  const result = await new ExpenseBotAgent('synthetic-key', makeCtx({ isMention: true })).run(
    'Запиши кофе 100 RSD и ещё кофе 100 RSD.',
    [],
    makeMockBot() as unknown as Bot,
  );
  expect(mockExecuteTool).toHaveBeenCalledTimes(1);
  expect(result).toContain(firstReceipt);
  expect(result).toContain('Операция не выполнена');
  expect(logMock.warn).toHaveBeenCalledTimes(2);
});

test('two corresponding retries complete both separately refused identical calls', async () => {
  env.AI_TOOL_SCHEMA_MODE = 'lazy';
  mockExecuteTool
    .mockResolvedValueOnce({ success: true, output: firstReceipt })
    .mockResolvedValueOnce({ success: true, output: secondReceipt });
  mockToolCallsRound([
    ['add_expense', expenseInput],
    ['add_expense', expenseInput],
  ]);
  mockToolCallsRound([
    ['add_expense', expenseInput],
    ['add_expense', expenseInput],
  ]);
  answerRounds(secondReceipt);
  const result = await new ExpenseBotAgent('synthetic-key', makeCtx({ isMention: true })).run(
    'Запиши кофе 100 RSD и ещё кофе 100 RSD.',
    [],
    makeMockBot() as unknown as Bot,
  );
  expect(mockExecuteTool).toHaveBeenCalledTimes(2);
  expect(result).toContain(firstReceipt);
  expect(result).toContain(secondReceipt);
  expect(result).not.toContain('Операция не выполнена');
  expect(logMock.warn).toHaveBeenCalledTimes(2);
});

test('a known retry of one refused call does not leave a phantom second operation', async () => {
  env.AI_TOOL_SCHEMA_MODE = 'lazy';
  mockExecuteTool.mockResolvedValue({ success: true, output: firstReceipt });
  mockToolCallRound('add_expense', expenseInput);
  mockToolCallRound('add_expense', expenseInput);
  answerRounds(firstReceipt);
  const result = await new ExpenseBotAgent('synthetic-key', makeCtx({ isMention: true })).run(
    'Запиши кофе 100 RSD.',
    [],
    makeMockBot() as unknown as Bot,
  );
  expect(mockExecuteTool).toHaveBeenCalledTimes(1);
  expect(result).toContain(firstReceipt);
  expect(result).not.toContain('Операция не выполнена');
  expect(logMock.warn).toHaveBeenCalledTimes(1);
});

async function runAmountReply(request: string, currency: string | undefined, response: string) {
  const prior = history.map((message, index) =>
    index === 0
      ? { ...message, content: `Participant: ${request}`, user_content: request }
      : message,
  );
  mockExecuteTool.mockResolvedValue({ success: true, output: response });
  mockToolCallRound(
    'add_expense',
    JSON.stringify({
      amount: 20,
      ...(currency === undefined ? {} : { currency }),
      category: 'Taxi',
    }),
  );
  answerRounds(response);
  return new ExpenseBotAgent('synthetic-key', makeCtx({ isMention: true })).run(
    'Participant: 20',
    prior,
    makeMockBot() as unknown as Bot,
    {
      userMessage: '20',
      history: prior.map((message) => ({
        role: message.role,
        content: message.role === 'user' ? (message.user_content ?? '') : message.content,
      })),
    },
  );
}

test('explicit comment punctuation keeps authored EUR through the actual write preflight', async () => {
  const receipt = 'Expense added: 20.00 EUR in Taxi on 2026-11-15. ID: 831';
  const result = await runAmountReply(
    'Запиши такси в евро; комментарий поездка домой',
    'EUR',
    receipt,
  );
  expect(mockExecuteTool).toHaveBeenCalledTimes(1);
  expect(mockExecuteTool.mock.calls[0]?.[1]).toMatchObject({ amount: 20, currency: 'EUR' });
  expect(result).toContain(receipt);
  expect(logMock.warn).not.toHaveBeenCalled();
});

test.each([
  'RSD',
  undefined,
])('comment punctuation cannot authorize a default-unit write: %s', async (currency) => {
  const receipt = 'Expense added: 20.00 RSD in Taxi on 2026-11-15. ID: 832';
  const result = await runAmountReply(
    'Запиши такси в евро; комментарий поездка домой',
    currency,
    receipt,
  );
  expect(mockExecuteTool).not.toHaveBeenCalled();
  expect(result).not.toContain(receipt);
  expect(result).toContain('Операция не выполнена');
  expect(logMock.warn).not.toHaveBeenCalled();
});

test.each([
  'EUR',
  'USD',
  'RSD',
  undefined,
])('ambiguous earlier currencies require an explicit user unit before writing: %s', async (currency) => {
  const receipt = 'Expense added: 20.00 RSD in Taxi on 2026-11-15. ID: 833';
  const result = await runAmountReply('Запиши такси в EUR и кофе в USD', currency, receipt);
  expect(mockExecuteTool).not.toHaveBeenCalled();
  expect(result).not.toContain(receipt);
  expect(result).toContain('explicit currency');
  expect(logMock.warn).not.toHaveBeenCalled();
});
