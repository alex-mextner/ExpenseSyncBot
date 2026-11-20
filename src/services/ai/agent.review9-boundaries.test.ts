/** Actual agent boundaries from completed review9 reports; managed execution only. */
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import type { Bot } from 'gramio';
import {
  database,
  ExpenseBotAgent,
  logMock,
  makeCtx,
  makeMockBot,
  makeTextResult,
  mockAiStreamRound,
  mockClassifyAiError,
  mockExecuteTool,
  mockGetBackoffDelay,
  mockIsRetryableError,
  mockStreamReturn,
  mockToolCallRound,
  resetAgentMocks,
} from './agent-test-harness';
import { FinancialExecutionTrace } from './financial-execution-trace';
import { FINAL_ROUND_RESERVE_MS, RUN_DEADLINE_MS } from './stall-guard';
import { NO_ANSWER_MESSAGE } from './telegram-stream';

mock.module('./financial-response-classifier', () => ({
  classifyFinancialResponse: async () => ({
    status: 'unavailable',
    reason: 'synthetic unavailable',
  }),
}));

beforeEach(() => {
  resetAgentMocks();
  mockAiStreamRound.mockReset();
  mockExecuteTool.mockReset();
  logMock.error.mockClear();
  logMock.warn.mockClear();
  database.exec("UPDATE groups SET default_currency = 'EUR' WHERE id = 1");
});
afterEach(() => mock.restore());

const report = 'Period: 2026-11-01 to 2026-11-30\nTotal for all 1 expenses: 100.00 EUR';

test.each([
  'RSD',
  'USD',
  'EUR',
])('answer checking retains the actual %s group currency for authored unitless operands', async (currency) => {
  database.exec(`UPDATE groups SET default_currency = '${currency}' WHERE id = 1`);
  const calculated = `150.00 ${currency}`;
  mockExecuteTool.mockResolvedValueOnce({ success: true, output: calculated });
  mockToolCallRound(
    'calculate',
    JSON.stringify({ expression: `300 ${currency} / 2`, target_currency: currency }),
  );
  mockStreamReturn([calculated]);
  const agent = new ExpenseBotAgent('synthetic-key', makeCtx({ isMention: true }));

  const response = await agent.run('Раздели 300 на 2.', [], makeMockBot() as unknown as Bot);

  expect(response).toBe(calculated);
  expect(mockExecuteTool).toHaveBeenCalledTimes(1);
  expect(mockAiStreamRound).toHaveBeenCalledTimes(2);
  expect(agent.getRunOutcome()).toBe('answered');
  expect(logMock.error).not.toHaveBeenCalled();
});

test('a rejected late final answer uses current source facts without starting an under-budget repair', async () => {
  let now = 1_000_000;
  const agent = new ExpenseBotAgent('synthetic-key', makeCtx({ isMention: true }));
  spyOn(agent as unknown as { now: () => number }, 'now').mockImplementation(() => now);
  mockExecuteTool.mockResolvedValueOnce({ success: true, output: report });
  mockToolCallRound('get_expenses', '{"period":"this_month","summary_only":true}');
  mockAiStreamRound.mockImplementationOnce(async (_opts, callbacks) => {
    now += RUN_DEADLINE_MS - FINAL_ROUND_RESERVE_MS + 1;
    const text = 'Вы потратили 999 EUR.';
    callbacks.onTextDelta?.(text);
    return makeTextResult(text);
  });
  mockAiStreamRound.mockImplementationOnce(async () => {
    throw Object.assign(new Error('Synthetic repair timeout'), { name: 'AbortError' });
  });
  mockClassifyAiError.mockReturnValue({ kind: 'timeout', userMessage: 'Synthetic timeout' });

  const response = await agent.run(
    'Сколько потратили за месяц?',
    [],
    makeMockBot() as unknown as Bot,
  );

  expect(response).toContain(report);
  expect(response).not.toContain('999 EUR');
  expect(mockAiStreamRound).toHaveBeenCalledTimes(2);
  expect(mockExecuteTool).toHaveBeenCalledTimes(1);
  expect(agent.getRunOutcome()).toBe('answered');
  expect(logMock.error).not.toHaveBeenCalled();
});

test('a repair that starts with sufficient time still reports a real provider failure', async () => {
  const agent = new ExpenseBotAgent('synthetic-key', makeCtx({ isMention: true }));
  mockExecuteTool.mockResolvedValueOnce({ success: true, output: report });
  mockToolCallRound('get_expenses', '{"period":"this_month","summary_only":true}');
  mockStreamReturn(['Вы потратили 999 EUR.']);
  mockAiStreamRound.mockImplementationOnce(async () => {
    throw Object.assign(new Error('Synthetic repair timeout'), { name: 'AbortError' });
  });
  mockClassifyAiError.mockReturnValue({ kind: 'timeout', userMessage: 'Synthetic timeout' });

  await expect(
    agent.run('Сколько потратили за месяц?', [], makeMockBot() as unknown as Bot),
  ).rejects.toThrow();

  expect(mockAiStreamRound).toHaveBeenCalledTimes(3);
  expect(mockExecuteTool).toHaveBeenCalledTimes(1);
  expect(agent.getRunOutcome()).toBe('error');
  expect(logMock.warn).toHaveBeenCalledWith(
    expect.objectContaining({ kind: 'timeout' }),
    '[AGENT] AI run failed — surfacing classified error to user',
  );
  expect(logMock.error).not.toHaveBeenCalled();
});

test('an oversized batch after provider recovery remains a visible known-not-run failure', async () => {
  const agent = new ExpenseBotAgent('synthetic-key', makeCtx({ isMention: true }));
  const trace = spyOn(FinancialExecutionTrace.prototype, 'record');
  mockIsRetryableError.mockReturnValue(true);
  mockGetBackoffDelay.mockReturnValue(0);
  mockAiStreamRound.mockImplementationOnce(async () => {
    throw Object.assign(new Error('Synthetic provider failure'), { status: 503 });
  });
  const items = Array.from({ length: 21 }, (_, index) => ({
    amount: 100,
    currency: 'EUR',
    category: `Item ${index + 1}`,
  }));
  mockToolCallRound('add_expense', JSON.stringify({ items }));
  mockStreamReturn([NO_ANSWER_MESSAGE]);

  const response = await agent.run(
    'Запиши 21 покупку по 100 EUR.',
    [],
    makeMockBot() as unknown as Bot,
  );

  expect(mockExecuteTool).not.toHaveBeenCalled();
  expect(response).toContain('Batch too large: 21 items');
  expect(response).toContain('Операция не выполнена');
  expect(response).toContain('Item 1');
  expect(response).toContain('Item 21');
  expect(response).not.toBe(NO_ANSWER_MESSAGE);
  expect(trace).toHaveBeenCalledWith(
    'add_expense',
    expect.any(String),
    expect.objectContaining({ success: false, operationNotRun: true }),
    'blocked',
  );
});
