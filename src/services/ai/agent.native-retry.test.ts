// Preserve native Claude cache and signed assistant replay across public agent retries.
import { beforeEach, describe, expect, it } from 'bun:test';
import type { Bot } from 'gramio';
import type OpenAI from 'openai';
import {
  ExpenseBotAgent,
  logMock,
  makeCtx,
  makeMockBot,
  makeTextResult,
  makeToolCallResult,
  mockAiStreamRound,
  mockExecuteTool,
  mockGetBackoffDelay,
  mockIsRetryableError,
  mockReportAiFailureToAdmin,
  resetAgentMocks,
} from './agent-test-harness';
import { systemCachePrefix, systemHistoryCaching } from './claude-cache-prefix';
import {
  type NativeAssistantBlock,
  nativeMessageReplay,
  rememberNativeAssistant,
} from './claude-native-content';
import { prepareNativeRequest } from './claude-native-request';
import type { StreamRoundOptions } from './streaming';
import { buildStaticSystemPrompt } from './system-prompt';

function requestFor(opts: StreamRoundOptions) {
  return prepareNativeRequest({
    model: 'claude-synthetic',
    max_tokens: 128,
    stream: true,
    messages: opts.messages,
    ...(opts.tools ? { tools: opts.tools } : {}),
  });
}
function retryFailure() {
  const failure = Object.assign(new Error('Synthetic provider interruption'), { status: 503 });
  mockIsRetryableError.mockImplementation((error) => error === failure);
  mockGetBackoffDelay.mockReturnValue(0);
  return failure;
}
function assertHandledRetry() {
  expect(logMock.warn).toHaveBeenCalledWith(expect.stringContaining('[AGENT] Attempt 1/'));
  expect(logMock.error).not.toHaveBeenCalled();
  expect(mockReportAiFailureToAdmin).not.toHaveBeenCalled();
}
type ObservedRetry = {
  original: OpenAI.ChatCompletionMessageParam | undefined;
  retried: OpenAI.ChatCompletionMessageParam | undefined;
  native: ReturnType<typeof requestFor> | undefined;
};

describe('native transcript recovery', () => {
  beforeEach(() => {
    resetAgentMocks();
    mockAiStreamRound.mockReset();
    logMock.error.mockClear();
    logMock.warn.mockClear();
  });
  it('preserves system prefix and history caching after a first-round provider retry', async () => {
    const failure = retryFailure();
    const seen: ObservedRetry = { original: undefined, retried: undefined, native: undefined };
    mockAiStreamRound.mockImplementationOnce(async (opts) => {
      seen.original = opts.messages.find((message) => message.role === 'system');
      throw failure;
    });
    mockAiStreamRound.mockImplementationOnce(async (opts, callbacks) => {
      seen.retried = opts.messages.find((message) => message.role === 'system');
      seen.native = requestFor(opts);
      callbacks.onTextDelta?.('Hello.');
      return makeTextResult('Hello.');
    });
    const agent = new ExpenseBotAgent('synthetic-key', makeCtx());
    const answer = await agent.run('Please greet me.', [], makeMockBot() as unknown as Bot);
    expect(answer).toBe('Hello.');
    expect(mockAiStreamRound).toHaveBeenCalledTimes(2);
    expect(mockExecuteTool).not.toHaveBeenCalled();
    if (!seen.original || !seen.retried || !seen.native)
      throw new Error('Expected both native request observations');
    expect(systemCachePrefix(seen.original)).toBe(buildStaticSystemPrompt());
    expect(systemCachePrefix(seen.retried)).toBe(buildStaticSystemPrompt());
    expect(systemHistoryCaching(seen.retried)).toBe(true);
    expect(seen.retried).toBe(seen.original);
    expect(seen.native.request.cache_control).toEqual({ type: 'ephemeral' });
    expect(seen.native.request.system?.[0]?.text).toBe(buildStaticSystemPrompt());
    expect(seen.native.request.system?.[0]?.cache_control).toEqual({ type: 'ephemeral' });
    assertHandledRetry();
  });
  it('preserves signed native assistant blocks after a completed tool round and provider retry', async () => {
    const failure = retryFailure();
    const report = 'Categories:\n- Food';
    const blocks: NativeAssistantBlock[] = [
      { type: 'thinking', thinking: '', signature: 'synthetic-signature' },
      { type: 'redacted_thinking', data: 'synthetic-redacted-content' },
      { type: 'tool_use', id: 'call_1', name: 'get_categories', input: {} },
    ];
    const seen: ObservedRetry = { original: undefined, retried: undefined, native: undefined };
    mockExecuteTool.mockResolvedValueOnce({ success: true, output: report, financialFacts: [] });
    mockAiStreamRound.mockImplementationOnce(async (opts, callbacks) => {
      const prepared = requestFor(opts);
      const result = makeToolCallResult('get_categories');
      result.assistantMessage = rememberNativeAssistant(result.assistantMessage, {
        ...prepared,
        content: blocks,
      });
      seen.original = result.assistantMessage;
      callbacks.onToolCallStart?.('get_categories');
      return result;
    });
    mockAiStreamRound.mockRejectedValueOnce(failure);
    mockAiStreamRound.mockImplementationOnce(async (opts, callbacks) => {
      seen.retried = opts.messages.find((message) => message.role === 'assistant');
      seen.native = requestFor(opts);
      callbacks.onTextDelta?.(report);
      return makeTextResult(report);
    });
    const agent = new ExpenseBotAgent('synthetic-key', makeCtx());
    const answer = await agent.run('Show categories.', [], makeMockBot() as unknown as Bot);
    expect(answer).toBe(report);
    expect(mockAiStreamRound).toHaveBeenCalledTimes(3);
    expect(mockExecuteTool).toHaveBeenCalledTimes(1);
    if (!seen.original || !seen.retried || !seen.native)
      throw new Error('Expected the completed native turn and its retry');
    expect(nativeMessageReplay(seen.original)?.content).toEqual(blocks);
    expect(nativeMessageReplay(seen.retried)?.content).toEqual(blocks);
    expect(seen.retried).toBe(seen.original);
    const assistant = seen.native.request.messages.find((message) => message.role === 'assistant');
    expect(assistant?.content).toEqual(blocks);
    expect(seen.native.request.cache_control).toEqual({ type: 'ephemeral' });
    expect(seen.native.request.system?.[0]?.cache_control).toEqual({ type: 'ephemeral' });
    assertHandledRetry();
  });
});
