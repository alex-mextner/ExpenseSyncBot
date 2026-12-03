// Tests for /advice smart streaming — regression coverage for the mid-stream hang bug
// where aiStreamRound was called without an AbortSignal, leaving the user staring at a
// half-written status message indefinitely when a provider stream stalled.

import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { StreamRoundOptions, StreamRoundResult } from '../../services/ai/streaming';
import { buildNeutralSnapshot } from '../../test-utils/fixtures';
import { mockDatabase } from '../../test-utils/mocks/database';
import { createMockLogger } from '../../test-utils/mocks/logger';

// ── Logger ──────────────────────────────────────────────────────────────
const logMock = createMockLogger();
mock.module('../../utils/logger.ts', () => ({
  createLogger: () => logMock,
  logger: logMock,
}));

// ── Database ────────────────────────────────────────────────────────────
const mockGroups = {
  findById: mock<(_id: number) => import('../../database/types').Group | null>(
    () =>
      ({
        id: 1,
        telegram_group_id: -1000,
        default_currency: 'EUR',
        custom_prompt: null,
        active_topic_id: null,
      }) as unknown as import('../../database/types').Group,
  ),
};

const mockAdviceLogs = {
  getRecentTopics: mock(() => [] as string[]),
  hasTopicThisMonth: mock(() => false),
  hasTopicSince: mock(() => false),
  create: mock((_data: Record<string, unknown>) => undefined),
};

// Keep external account/recurring dependencies offline in command-flow tests.
const mockBankAccounts = { findByGroupId: mock(() => []) };
const mockRecurringPatterns = { getActiveByGroupId: mock(() => []) };

const mockDb = mockDatabase({
  groups: mockGroups,
  adviceLogs: mockAdviceLogs,
  bankAccounts: mockBankAccounts,
  recurringPatterns: mockRecurringPatterns,
});

mock.module('../../database', () => ({
  database: mockDb,
  _budgetWriter: () => mockDb['budgets'],
}));

mock.module('../../services/analytics/spending-analytics', () => ({
  spendingAnalytics: {
    getFinancialSnapshot: mock(() => buildNeutralSnapshot()),
  },
}));

// Severity is independent of the command's delivery and retry contract.
mock.module('../../services/analytics/formatters', () => ({
  computeOverallSeverity: mock(() => 'good'),
}));

// ── aiStreamRound ───────────────────────────────────────────────────────
const mockAiStreamRound =
  mock<
    (
      opts: StreamRoundOptions,
      callbacks?: import('../../services/ai/streaming').StreamCallbacks,
    ) => Promise<StreamRoundResult>
  >();

mock.module('../../services/ai/streaming', () => ({
  aiStreamRound: mockAiStreamRound,
  stripThinkingTags: (text: string) => text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim(),
  isRetryableError: mock(() => false),
  getBackoffDelay: mock(() => 0),
  classifyAiError: mock(() => null),
  nextProvider: mock(() => null),
}));

// ── StatusWriter ────────────────────────────────────────────────────────
// Replace StatusWriter with a stub that captures the streamed text and final output.
// The real class is an integration with telegram-sender; here we only care about
// verifying the advice flow wires up the writer and ultimately calls finalize().
const writerCalls = {
  appended: [] as string[],
  finalized: [] as string[],
  finalizedErrors: [] as string[],
  closed: 0,
};

class StubStatusWriter {
  append(delta: string): void {
    writerCalls.appended.push(delta);
  }
  async finalize(finalText: string | (() => string)): Promise<void> {
    writerCalls.finalized.push(typeof finalText === 'function' ? finalText() : finalText);
  }
  async finalizeError(errorSuffix: string): Promise<void> {
    writerCalls.finalizedErrors.push(errorSuffix);
  }
  async close(): Promise<void> {
    writerCalls.closed += 1;
  }
}

mock.module('../../services/receipt/status-writer', () => ({
  StatusWriter: StubStatusWriter,
}));

// Advice validator — preserve its source-selection vocabulary; mock only approval for delivery tests.
const adviceValidation = await import('../../services/ai/advice-validator');
mock.module('../../services/ai/advice-validator', () => ({
  ...adviceValidation,
  validateAdvice: mock(() => ({ approved: true })),
}));

// Advice triggers — mockable per test. checkSmartTriggers is imported statically
// by ask.ts, so we must mock the module BEFORE dynamic-import below.
const checkSmartTriggersMock = mock<
  (
    groupId: number,
    snapshot: unknown,
  ) => import('../../services/analytics/types').TriggerResult | null
>(() => null);
const recordAdviceSentMock = mock<(groupId: number, tier: string) => void>(() => {});
mock.module('../../services/analytics/advice-triggers', () => ({
  checkSmartTriggers: checkSmartTriggersMock,
  recordAdviceSent: recordAdviceSentMock,
  checkDailyAdvice: mock(() => null),
  checkWeeklyAdvice: mock(() => null),
}));

// ── telegram-sender (automatic delivery and manual edit fallback) ───────
const mockSendMessage = mock(async () => ({ message_id: 1 }));
mock.module('../../services/bank/telegram-sender', () => ({
  sendMessage: mockSendMessage,
  // error-reporter.ts (pulled in transitively via the agent) does `import { sendDirect }`, so this
  // module mock must export it or bun fails the test at link time with
  // "Export named 'sendDirect' not found". ask.ts itself never calls sendDirect.
  sendDirect: mock(async () => null),
  editMessageText: mock(async () => undefined),
  deleteMessage: mock(async () => undefined),
  sendChatAction: mock(async () => undefined),
  sendRichMessage: mock(async () => null),
  withChatContext: async (_chatId: number, _threadId: number | null, fn: () => Promise<unknown>) =>
    fn(),
}));

// Import AFTER all mocks are registered
const { handleAdviceCommand } = await import('./ask');

// ── Test helpers ────────────────────────────────────────────────────────
function successfulStream(chunks: string[] = ['hello advice']): void {
  mockAiStreamRound.mockImplementationOnce(async (_opts, callbacks) => {
    for (const chunk of chunks) {
      callbacks?.onTextDelta?.(chunk);
    }
    const text = chunks.join('');
    return {
      text,
      toolCalls: [],
      finishReason: 'stop',
      assistantMessage: { role: 'assistant', content: text },
      providerUsed: 'mock-smart',
    };
  });
}

function fakeGroup() {
  return {
    id: 1,
    telegram_group_id: -1000,
    default_currency: 'EUR',
    custom_prompt: null,
    active_topic_id: null,
  } as unknown as import('../../database/types').Group;
}

function fakeCtx() {
  // handleAdviceCommand voids ctx — a minimal stub is enough.
  return {} as unknown as import('../types').Ctx['Command'];
}

// ── Tests ───────────────────────────────────────────────────────────────
describe('handleAdviceCommand — stream abort safety', () => {
  beforeEach(() => {
    mockAiStreamRound.mockClear();
    mockSendMessage.mockClear();
    mockAdviceLogs.create.mockClear();
    writerCalls.appended.length = 0;
    writerCalls.finalized.length = 0;
    writerCalls.finalizedErrors.length = 0;
    writerCalls.closed = 0;
  });

  test('passes an AbortSignal to aiStreamRound so hung provider streams cannot run forever', async () => {
    successfulStream(['Финансовый обзор', ' за месяц']);

    await handleAdviceCommand(fakeCtx(), fakeGroup());

    expect(logMock.error).not.toHaveBeenCalled();
    expect(mockAiStreamRound).toHaveBeenCalledTimes(1);
    const [opts] = mockAiStreamRound.mock.calls[0] as unknown as [StreamRoundOptions];
    expect(opts.signal).toBeDefined();
    expect(opts.signal).toBeInstanceOf(AbortSignal);
    // AbortSignal.timeout() returns a signal that has not yet fired
    expect(opts.signal?.aborted).toBe(false);
  });

  test('uses the smart chain and deep-tier budget + temperature from TIER_CONFIGS', async () => {
    successfulStream(['ok']);

    await handleAdviceCommand(fakeCtx(), fakeGroup());

    const [opts] = mockAiStreamRound.mock.calls[0] as unknown as [StreamRoundOptions];
    expect(opts.chain).toBe('smart');
    expect(opts.maxTokens).toBe(3000); // deep tier budget
    // Deep tier uses a higher temperature (0.6) for more exploratory analysis —
    // previously this was silently dropped and defaulted to 0.3 in streaming.ts.
    expect(opts.temperature).toBe(0.6);
  });

  test('holds text deltas until validation and finalizes the cleaned advice', async () => {
    successfulStream(['Ситуация', ' нормальная']);

    await handleAdviceCommand(fakeCtx(), fakeGroup());

    expect(writerCalls.appended).toEqual([]);
    expect(writerCalls.finalized).toHaveLength(1);
    expect(writerCalls.finalized[0]).toContain('Финансовый обзор');
    expect(writerCalls.finalized[0]).toContain('Ситуация нормальная');
  });

  test('retries once on failure and succeeds on second attempt', async () => {
    // First attempt fails
    mockAiStreamRound.mockImplementationOnce(async () => {
      throw new Error('provider timeout');
    });
    // Second attempt succeeds
    successfulStream(['Всё хорошо']);

    await handleAdviceCommand(fakeCtx(), fakeGroup());

    expect(mockAiStreamRound).toHaveBeenCalledTimes(2);
    // First writer was closed (message deleted), second was finalized with the result
    expect(writerCalls.closed).toBe(1);
    expect(writerCalls.finalized).toHaveLength(1);
    expect(writerCalls.finalized[0]).toContain('Всё хорошо');
    expect(writerCalls.finalizedErrors).toHaveLength(0);
    expect(logMock.warn).toHaveBeenCalled();
  });

  test('retains source data after both generation attempts fail', async () => {
    // Both attempts fail
    mockAiStreamRound.mockImplementationOnce(async (_opts, callbacks) => {
      callbacks?.onTextDelta?.('Critical situati');
      throw new Error('stream aborted mid-flight');
    });
    mockAiStreamRound.mockImplementationOnce(async () => {
      throw new Error('second attempt also failed');
    });

    await handleAdviceCommand(fakeCtx(), fakeGroup());

    expect(mockAiStreamRound).toHaveBeenCalledTimes(2);
    // Retry stays bounded; the final message contains the known source, never a partial draft.
    expect(writerCalls.closed).toBe(1);
    expect(writerCalls.appended).toEqual([]);
    expect(writerCalls.finalized).toHaveLength(1);
    expect(writerCalls.finalized[0]).toContain('Все расходы за текущий месяц: 0.00 EUR.');
    expect(writerCalls.finalized[0]).not.toContain('Critical situati');
    expect(writerCalls.finalizedErrors).toHaveLength(0);
    expect(mockAdviceLogs.create).toHaveBeenCalledTimes(1);
    expect(logMock.error).toHaveBeenCalled();
  });
});

// Load the validator module handle so we can swap the stub per-test.
const validatorModule = await import('../../services/ai/advice-validator');

describe('handleAdviceCommand — validation and logging', () => {
  beforeEach(() => {
    mockAiStreamRound.mockReset();
    mockSendMessage.mockClear();
    mockAdviceLogs.create.mockClear();
    writerCalls.appended.length = 0;
    writerCalls.finalized.length = 0;
    writerCalls.finalizedErrors.length = 0;
    writerCalls.closed = 0;
    logMock.error.mockReset();
    logMock.warn.mockReset();
    logMock.info.mockReset();
    // Default: validator approves
    (validatorModule.validateAdvice as ReturnType<typeof mock>).mockImplementation(() => ({
      approved: true,
    }));
  });

  test('records advice to adviceLogs on success', async () => {
    successfulStream(['Совет: не трать больше']);

    await handleAdviceCommand(fakeCtx(), fakeGroup());

    expect(mockAdviceLogs.create).toHaveBeenCalledTimes(1);
    const logArg = mockAdviceLogs.create.mock.calls[0]?.[0] as {
      group_id: number;
      tier: string;
      advice_text: string;
    };
    expect(logArg.group_id).toBe(1);
    expect(logArg.tier).toBe('deep');
    expect(logArg.advice_text).toContain('Совет');
  });

  test('records only the delivered source fallback when validator rejects', async () => {
    successfulStream(['hallucinated text']);
    (validatorModule.validateAdvice as ReturnType<typeof mock>).mockImplementation(() => ({
      approved: false,
      reason: 'generic filler',
    }));

    await handleAdviceCommand(fakeCtx(), fakeGroup());

    expect(mockAdviceLogs.create).toHaveBeenCalledTimes(1);
    const saved = mockAdviceLogs.create.mock.calls[0]?.[0];
    expect(saved?.['advice_text']).toContain('Все расходы за текущий месяц: 0.00 EUR.');
    expect(saved?.['advice_text']).not.toContain('hallucinated text');
    expect(writerCalls.appended).toEqual([]);
    expect(writerCalls.finalized).toHaveLength(1);
    expect(writerCalls.finalized[0]).toContain('Все расходы за текущий месяц: 0.00 EUR.');
    expect(writerCalls.finalized[0]).not.toContain('hallucinated text');
    expect(writerCalls.closed).toBe(0);
    expect(logMock.warn).toHaveBeenCalled();
  });

  test('empty advice text produces a recorded source fallback', async () => {
    successfulStream(['', '']); // empty stream

    await handleAdviceCommand(fakeCtx(), fakeGroup());

    expect(writerCalls.finalized).toHaveLength(1);
    expect(writerCalls.finalized[0]).toContain('Все расходы за текущий месяц: 0.00 EUR.');
    expect(mockAdviceLogs.create).toHaveBeenCalledTimes(1);
  });

  test('strips <think>...</think> blocks from the final message', async () => {
    successfulStream(['<think>internal reasoning here</think>\n\nFinal advice: ', 'do better']);

    await handleAdviceCommand(fakeCtx(), fakeGroup());

    expect(writerCalls.finalized).toHaveLength(1);
    const final = writerCalls.finalized[0] ?? '';
    expect(final).not.toContain('internal reasoning here');
    expect(final).not.toContain('<think>');
    expect(final).toContain('Final advice');
  });

  test('deep tier header contains "Финансовый обзор"', async () => {
    // Advice body must be ≥10 chars or ask.ts short-circuits before finalize
    successfulStream(['Вот финансовая сводка по группе.']);

    await handleAdviceCommand(fakeCtx(), fakeGroup());

    const final = writerCalls.finalized[0] ?? '';
    expect(final).toContain('Финансовый обзор');
    expect(final).toContain('📊');
  });

  test('custom_prompt appended to base prompt', async () => {
    successfulStream(['ok']);
    const groupWithPrompt = {
      id: 1,
      telegram_group_id: -1000,
      default_currency: 'EUR',
      custom_prompt: 'Speak like a pirate',
      active_topic_id: null,
    } as unknown as import('../../database/types').Group;
    mockGroups.findById.mockReturnValueOnce(groupWithPrompt);

    await handleAdviceCommand(fakeCtx(), groupWithPrompt);

    const [opts] = mockAiStreamRound.mock.calls[0] as unknown as [StreamRoundOptions];
    const userMsg = opts.messages[0]?.content;
    const content = typeof userMsg === 'string' ? userMsg : '';
    expect(content).toContain('КАСТОМНЫЕ ИНСТРУКЦИИ ГРУППЫ');
    expect(content).toContain('Speak like a pirate');
  });

  test('no custom_prompt block when group.custom_prompt is null', async () => {
    successfulStream(['ok']);

    await handleAdviceCommand(fakeCtx(), fakeGroup());

    const [opts] = mockAiStreamRound.mock.calls[0] as unknown as [StreamRoundOptions];
    const content = typeof opts.messages[0]?.content === 'string' ? opts.messages[0].content : '';
    expect(content).not.toContain('КАСТОМНЫЕ ИНСТРУКЦИИ ГРУППЫ');
  });

  // (Removed placeholder test: "falls back to plain sendMessage when finalize throws" —
  // couldn't be implemented cleanly because ask.ts captures StatusWriter at module-init,
  // so a per-test re-mock of './status-writer' has no effect. The fallback branch is
  // reachable in practice when StubStatusWriter.finalize rejects — left for a future
  // refactor that injects StatusWriter as a dependency.)

  test('fetches a snapshot for generation and rechecks freshness before delivery', async () => {
    successfulStream(['ok']);
    const spa = await import('../../services/analytics/spending-analytics');
    (spa.spendingAnalytics.getFinancialSnapshot as ReturnType<typeof mock>)
      .mockClear()
      .mockImplementationOnce(() => buildNeutralSnapshot())
      .mockImplementationOnce(() => {
        expect(mockAiStreamRound).toHaveBeenCalledTimes(1);
        expect(writerCalls.finalized).toHaveLength(0);
        return buildNeutralSnapshot();
      });

    await handleAdviceCommand(fakeCtx(), fakeGroup());

    expect(spa.spendingAnalytics.getFinancialSnapshot).toHaveBeenCalledTimes(2);
    expect(spa.spendingAnalytics.getFinancialSnapshot).toHaveBeenCalledWith(1);
    expect(writerCalls.finalized).toHaveLength(1);
  });

  test('logs "[ADVICE] Generating deep advice" on start', async () => {
    successfulStream(['ok']);

    await handleAdviceCommand(fakeCtx(), fakeGroup());

    const infoCalls = logMock.info.mock.calls.map((c) => JSON.stringify(c));
    expect(infoCalls.some((c) => c.includes('Generating deep advice'))).toBe(true);
  });

  test('logs "Sent deep advice" on success', async () => {
    successfulStream(['Вот финансовая сводка по группе с деталями.']);

    await handleAdviceCommand(fakeCtx(), fakeGroup());

    const infoCalls = logMock.info.mock.calls.map((c) => JSON.stringify(c));
    expect(infoCalls.some((c) => c.includes('Sent deep advice'))).toBe(true);
  });
});

// ── maybeSmartAdvice ────────────────────────────────────────────────────

const { maybeSmartAdvice } = await import('./ask');

describe('maybeSmartAdvice', () => {
  beforeEach(() => {
    mockSendMessage.mockClear();
    mockAdviceLogs.create.mockClear();
    mockAiStreamRound.mockReset();
    recordAdviceSentMock.mockClear();
    checkSmartTriggersMock.mockReset().mockReturnValue(null);
    logMock.error.mockReset();
    logMock.info.mockReset();
    logMock.warn.mockReset();
    writerCalls.appended.length = 0;
    writerCalls.finalized.length = 0;
    writerCalls.finalizedErrors.length = 0;
    writerCalls.closed = 0;
  });

  const velocityTrigger = {
    type: 'velocity_spike' as const,
    tier: 'quick' as const,
    topic: 'velocity_spike',
    data: { acceleration: 80, recent_avg: 60, earlier_avg: 30 },
  };

  test('does nothing when checkSmartTriggers returns null', async () => {
    await maybeSmartAdvice(1);

    expect(mockSendMessage).not.toHaveBeenCalled();
    expect(mockAdviceLogs.create).not.toHaveBeenCalled();
    expect(mockAiStreamRound).not.toHaveBeenCalled();
    expect(logMock.error).not.toHaveBeenCalled();
  });

  test('other trigger + AUTO_ADVICE_ENABLED=true: calls AI via sendSmartAdvice', async () => {
    const envModule = await import('../../config/env');
    (envModule.env as unknown as Record<string, unknown>)['AUTO_ADVICE_ENABLED'] = true;

    checkSmartTriggersMock.mockReturnValueOnce(velocityTrigger);
    mockAiStreamRound.mockImplementationOnce(
      async (_opts: unknown, callbacks?: { onTextDelta?: (t: string) => void }) => {
        callbacks?.onTextDelta?.('траты растут');
        return {
          text: 'траты растут',
          toolCalls: [],
          finishReason: 'stop',
          assistantMessage: { role: 'assistant', content: 'траты растут' },
          providerUsed: 'mock',
        };
      },
    );

    await maybeSmartAdvice(1);

    expect(mockAiStreamRound).toHaveBeenCalledTimes(1);
    expect(logMock.error).not.toHaveBeenCalled();

    (envModule.env as unknown as Record<string, unknown>)['AUTO_ADVICE_ENABLED'] = false;
  });

  test('other trigger + AUTO_ADVICE_ENABLED=false: logs shadow outcome without delivery cooldown', async () => {
    const { env } = await import('../../config/env');
    env.AUTO_ADVICE_ENABLED = false;
    checkSmartTriggersMock.mockReturnValueOnce(velocityTrigger);

    await maybeSmartAdvice(1);

    expect(mockSendMessage).not.toHaveBeenCalled();
    expect(mockAiStreamRound).not.toHaveBeenCalled();
    // A shadow outcome does not consume the allowance or cooldown for actual delivery.
    expect(recordAdviceSentMock).not.toHaveBeenCalled();
    // A suppressed context is durable without claiming delivery of the original topic.
    expect(mockAdviceLogs.create).toHaveBeenCalledTimes(2);
    const entries = mockAdviceLogs.create.mock.calls.map(([entry]) => entry);
    expect(entries.some((entry) => String(entry['topic']).startsWith('attempted:quick:'))).toBe(
      true,
    );
    const outcome = entries.find(
      (entry) => entry['advice_text'] === '[auto-advice suppressed: disabled]',
    );
    expect(outcome?.['topic']).toStartWith('suppressed:velocity_spike:');
    expect(outcome?.['trigger_data']).toBe(
      JSON.stringify({ status: 'suppressed', reason: 'disabled' }),
    );
    const suppressedLog = logMock.info.mock.calls.find((c) =>
      JSON.stringify(c).includes('Automatic advice suppressed'),
    );
    expect(suppressedLog).toBeDefined();
    expect(logMock.error).not.toHaveBeenCalled();
  });

  test('swallows errors without propagating', async () => {
    const spa = await import('../../services/analytics/spending-analytics');
    (spa.spendingAnalytics.getFinancialSnapshot as ReturnType<typeof mock>).mockImplementationOnce(
      () => {
        throw new Error('DB down');
      },
    );

    await expect(maybeSmartAdvice(1)).resolves.toBeUndefined();
    expect(logMock.error).toHaveBeenCalled();
  });
});
