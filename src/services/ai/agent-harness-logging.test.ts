/** The agent fixture must observe warnings emitted by its real deferred dependencies. */
import { expect, spyOn, test } from 'bun:test';
import { database, logMock, resetAgentMocks } from './agent-test-harness';

const { flushAiUsageRecording, recordAiUsage } = await import('./usage-recorder');

test('the agent harness captures a dependency storage warning', async () => {
  resetAgentMocks();
  logMock.warn.mockClear();
  logMock.error.mockClear();
  const failure = new Error('synthetic usage storage failure');
  const record = spyOn(database.aiUsageEvents, 'recordMany').mockImplementation(() => {
    throw failure;
  });
  try {
    recordAiUsage([
      {
        at: 1_760_000_000_000,
        provider: 'claude',
        model: 'synthetic-model',
        chain: 'smart',
        purpose: 'agent',
        outcome: 'ok',
        errorClass: null,
        httpStatus: null,
        durationMs: 1,
        promptTokens: null,
        completionTokens: null,
        reasoningTokens: null,
        cachedTokens: null,
        requestId: 'synthetic-usage-warning',
        role: null,
        preset: null,
        costMicroUsd: null,
        firstTokenMs: null,
        generationMs: null,
        promptSize: null,
      },
    ]);
    await flushAiUsageRecording();
    expect(record).toHaveBeenCalledTimes(1);
    expect(logMock.warn).toHaveBeenCalledTimes(1);
    expect(logMock.warn).toHaveBeenCalledWith(
      { err: failure },
      '[AI_USAGE] Failed to store usage events',
    );
    expect(logMock.error).not.toHaveBeenCalled();
  } finally {
    await flushAiUsageRecording();
    record.mockRestore();
    logMock.warn.mockClear();
    logMock.error.mockClear();
  }
});
