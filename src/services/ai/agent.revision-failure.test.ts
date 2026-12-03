/** Revision I/O failures cannot change whether the executor actually ran. */
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import type { Bot } from 'gramio';
import { FinancialExecutionTrace } from './financial-execution-trace';
import type { ToolResult } from './types';

const revisionError = new Error('Synthetic revision storage unavailable');
let safeReads = Number.POSITIVE_INFINITY;
let persistent = true;
const readRevision = mock(() => {
  if (safeReads === 0) {
    if (!persistent) safeReads = Number.POSITIVE_INFINITY;
    throw revisionError;
  }
  safeReads--;
  return '0:0';
});
mock.module('./financial-revision', () => ({ financialRevisionReader: () => readRevision }));
const {
  createMockBotHooks,
  ExpenseBotAgent,
  makeCtx,
  makeToolCallResult,
  mockAiStreamRound,
  mockClassifyAiError,
  mockExecuteTool,
  mockToolCallsRound,
  resetAgentMocks,
} = await import('./agent-test-harness');

const args = '{"amount":1900,"currency":"RSD","category":"Food"}';
const receipt = 'Expense added: 1900.00 RSD in Food. ID: 902';
const staleRead = 'Total: 777.00 EUR';
let trace = spyOn(FinancialExecutionTrace.prototype, 'record');
beforeEach(() => {
  resetAgentMocks();
  mockAiStreamRound.mockReset();
  mockClassifyAiError.mockReturnValue(null);
  safeReads = Number.POSITIVE_INFINITY;
  persistent = true;
  readRevision.mockClear();
  trace = spyOn(FinancialExecutionTrace.prototype, 'record');
});
afterEach(() => trace.mockRestore());

function delivery() {
  const visible: string[] = [];
  const message = { message_id: 1, chat: { id: 123 }, date: 0, text: '' };
  const hooks = createMockBotHooks();
  const bot = {
    preRequest: hooks.preRequest,
    api: {
      sendMessage: mock(async (input: { chat_id: number; text: string }) => {
        await hooks.apply({ method: 'sendMessage', params: input });
        visible.push(input.text);
        return message;
      }),
      editMessageText: mock(async (input: { chat_id: number; text: string }) => {
        await hooks.apply({ method: 'editMessageText', params: input });
        visible.push(input.text);
        return message;
      }),
      sendChatAction: mock(async () => true),
      deleteMessage: mock(async () => true),
    },
  };
  return { visible, bot: bot as unknown as Bot };
}

test('a persistent revision failure before execution remains known not run', async () => {
  const round = makeToolCallResult('add_expense');
  const call = round.toolCalls[0];
  if (!call) throw new Error('Expected one requested expense');
  call.arguments = args;
  mockAiStreamRound.mockImplementationOnce(async () => {
    // The three outer preflight freshness checks succeed; the check immediately before
    // executeTool fails. No provider retry or executor call is involved in this boundary.
    safeReads = 3;
    return round;
  });
  const { bot, visible } = delivery();
  const agent = new ExpenseBotAgent('synthetic-key', makeCtx({ isMention: true }));
  const answer = await agent.run('Запиши Food 1900 RSD.', [], bot);
  expect(mockExecuteTool).not.toHaveBeenCalled();
  expect(mockAiStreamRound).toHaveBeenCalledTimes(1);
  expect(agent.getRunOutcome()).toBe('error');
  expect(answer).toContain('Операция не выполнена');
  expect(answer).not.toContain('Исход операции не подтверждён');
  expect(answer).not.toContain('Expense added:');
  expect(visible.at(-1)).toContain('Операция не выполнена');
  const attempts = trace.mock.calls.filter(([name]) => name === 'add_expense');
  expect(attempts).toHaveLength(1);
  expect(attempts[0]?.[2]).toMatchObject({
    success: false,
    operationNotRun: true,
    dataChanged: false,
  });
  expect(attempts[0]?.[3]).toBe('blocked');
});

test.each([
  false,
  true,
])('a returned receipt survives revision failure persistent=%s', async (staysBroken) => {
  persistent = staysBroken;
  mockExecuteTool.mockImplementation(async (name): Promise<ToolResult> => {
    if (name === 'get_expenses')
      return {
        success: true,
        output: staleRead,
        financialFacts: [
          {
            value: '777.00',
            currency: 'EUR',
            role: 'total',
            row: staleRead,
            categories: [],
            periods: ['2026-11'],
          },
        ],
      };
    safeReads = 0;
    return { success: true, output: receipt };
  });
  mockToolCallsRound([
    ['get_expenses', '{"period":"2026-11"}'],
    ['add_expense', args],
  ]);
  const { bot, visible } = delivery();
  const agent = new ExpenseBotAgent('synthetic-key', makeCtx({ isMention: true }));
  const answer = await agent.run('Покажи расходы и запиши Food 1900 RSD.', [], bot);
  expect(mockExecuteTool.mock.calls.map(([name]) => name)).toEqual(['get_expenses', 'add_expense']);
  expect(mockAiStreamRound).toHaveBeenCalledTimes(1);
  expect(agent.getRunOutcome()).toBe('error');
  expect(answer).toContain(receipt);
  expect(answer).toContain('Ответ не завершён из-за ошибки');
  expect(answer).not.toContain(staleRead);
  expect(answer).not.toContain('Исход операции не подтверждён');
  expect(visible.at(-1)).toContain('ID: 902');
  expect(visible.at(-1)).not.toContain(staleRead);
  const writes = trace.mock.calls.filter(([name]) => name === 'add_expense');
  expect(writes).toHaveLength(1);
  expect(writes[0]?.[2]).toMatchObject({ success: true, output: receipt });
  expect(writes[0]?.[3]).toBe('executed');
});
