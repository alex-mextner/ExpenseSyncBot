// AI operations report structured progress while detailed conversation data stays in private traces.
import { beforeEach, expect, test } from 'bun:test';
import type { Bot } from 'gramio';
import {
  ExpenseBotAgent,
  logMock,
  makeCtx,
  makeMockBot,
  mockExecuteTool,
  mockStreamReturn,
  mockToolCallRound,
  resetAgentMocks,
} from './agent-test-harness';

beforeEach(() => {
  resetAgentMocks();
  logMock.info.mockClear();
  logMock.warn.mockClear();
  logMock.error.mockClear();
});

test('question, tool arguments, tool output and response do not enter operational records', async () => {
  const privateQuestion = 'PRIVATE_AI_QUESTION_SENTINEL';
  const privateInput = 'PRIVATE_TOOL_ARGUMENT_SENTINEL';
  const privateOutput = 'PRIVATE_TOOL_OUTPUT_SENTINEL';
  const privateAnswer = 'PRIVATE_AI_ANSWER_SENTINEL';
  mockToolCallRound('get_expenses', JSON.stringify({ period: privateInput }));
  mockStreamReturn([privateAnswer]);
  mockExecuteTool.mockResolvedValueOnce({ success: true, output: privateOutput });
  const agent = new ExpenseBotAgent('test-api-key', makeCtx());
  const result = await agent.run(privateQuestion, [], makeMockBot() as unknown as Bot);
  expect(result).toBe(privateAnswer);
  const output = JSON.stringify([
    logMock.info.mock.calls,
    logMock.warn.mock.calls,
    logMock.error.mock.calls,
  ]);
  for (const text of [privateQuestion, privateInput, privateOutput, privateAnswer])
    expect(output).not.toContain(text);
  expect(logMock.info).toHaveBeenCalledWith(
    expect.objectContaining({
      event: 'ai.tool_result',
      tool: 'get_expenses',
      success: true,
      outputLength: privateOutput.length,
    }),
    expect.any(String),
  );
  expect(logMock.info).toHaveBeenCalledWith(
    expect.objectContaining({
      event: 'ai.response_completed',
      responseLength: privateAnswer.length,
    }),
    expect.any(String),
  );
});
