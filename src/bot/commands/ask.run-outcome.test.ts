/** Public ask keeps saved receipts without treating a failed provider run as advice eligibility. */
import { afterEach, beforeEach, describe, expect, mock, setSystemTime, test } from 'bun:test';
import type { Bot } from 'gramio';
import {
  database,
  env,
  makeTextResult,
  mockAiStreamRound,
  mockClassifyAiError,
  mockExecuteTool,
  mockIsRetryableError,
  mockToolCallRound,
  resetAgentMocks,
  trajectories,
} from '../../services/ai/agent-test-harness';
import type { TriggerResult } from '../../services/analytics/types';
import { buildNeutralSnapshot } from '../../test-utils/fixtures';
import type { Ctx } from '../types';

const checkSmartTriggers = mock(
  (): TriggerResult => ({
    type: 'weekly_check',
    tier: 'quick',
    topic: 'weekly_check:synthetic',
    data: {},
  }),
);
const recordAdviceSent = mock((..._args: unknown[]) => undefined);
mock.module('../../services/analytics/spending-analytics', () => ({
  spendingAnalytics: { getFinancialSnapshot: () => buildNeutralSnapshot() },
}));
mock.module('../../services/analytics/advice-triggers', () => ({
  checkSmartTriggers,
  recordAdviceSent,
}));
const adviceSend = mock(async (_text: string) => ({ message_id: 50 }));
mock.module('../../services/bank/telegram-sender', () => ({
  sendMessage: adviceSend,
  sendDirect: async () => null,
  editMessageText: async () => undefined,
  deleteMessage: async () => undefined,
  sendChatAction: async () => undefined,
  withChatContext: async <T>(_chatId: number, _threadId: number | null, fn: () => Promise<T>) =>
    fn(),
}));

const { handleAskQuestion } = await import('./ask');
const originalApiKey = env.ANTHROPIC_API_KEY;
const originalAutoAdvice = env.AUTO_ADVICE_ENABLED;
const receipt = 'Expense added: 200.00 RSD in Coffee on 2026-03-15. ID: 901';
const sourceAdvice = 'Все расходы за текущий месяц: 0.00 EUR.';
const visibleMessages = new Map<number, string>();

beforeEach(() => {
  resetAgentMocks();
  mockAiStreamRound.mockReset();
  checkSmartTriggers.mockClear();
  recordAdviceSent.mockClear();
  adviceSend.mockClear();
  visibleMessages.clear();
  setSystemTime(new Date('2026-03-15T10:00:00Z'));
  env.ANTHROPIC_API_KEY = 'synthetic-key';
  env.AUTO_ADVICE_ENABLED = true;
  database.exec('DELETE FROM chat_messages');
  database.exec('DELETE FROM advice_log');
  database.exec('DELETE FROM expenses');
  database.exec("UPDATE groups SET default_currency = 'RSD', active_topic_id = NULL WHERE id = 1");
  database.exec('INSERT OR IGNORE INTO users (id, telegram_id, group_id) VALUES (10, 99, 1)');
  mockExecuteTool.mockResolvedValue({ success: true, output: receipt, dataChanged: true });
});
afterEach(() => {
  setSystemTime();
  env.ANTHROPIC_API_KEY = originalApiKey;
  env.AUTO_ADVICE_ENABLED = originalAutoAdvice;
});

function makeVisibleBot() {
  let nextId = 0;
  return {
    api: {
      sendMessage: mock(async (input: { text: string }) => {
        const messageId = ++nextId;
        visibleMessages.set(messageId, input.text);
        return { message_id: messageId, chat: { id: 123 }, date: 0, text: input.text };
      }),
      editMessageText: mock(async (input: { message_id: number; text: string }) => {
        visibleMessages.set(input.message_id, input.text);
        return { message_id: input.message_id, chat: { id: 123 }, date: 0, text: input.text };
      }),
      deleteMessage: mock(async (input: { message_id: number }) => {
        visibleMessages.delete(input.message_id);
        return true;
      }),
      sendChatAction: mock(async () => true),
    },
  };
}

async function ask(): Promise<void> {
  const ctx = {
    chat: { id: 123, type: 'supergroup', isForum: false },
    from: { id: 99, firstName: 'CaseUser' },
    update: { message: {} },
  } as unknown as Ctx['Message'];
  await handleAskQuestion(ctx, 'Запиши Coffee 200 RSD', makeVisibleBot() as unknown as Bot, true);
}

function queueSavedExpense(): void {
  mockToolCallRound(
    'add_expense',
    JSON.stringify({
      amount: 200,
      currency: 'RSD',
      category: 'Coffee',
      date: '2026-03-15',
      comment: 'synthetic coffee',
    }),
  );
}

function adviceProviderCalls() {
  return mockAiStreamRound.mock.calls.filter(([options]) => options.purpose === 'advice');
}

function expectSavedReceipt(): void {
  expect(mockExecuteTool).toHaveBeenCalledTimes(1);
  expect([...visibleMessages.values()].join('\n')).toContain('ID: 901');
  const replies = database.queryAll<{ content: string }>(
    "SELECT content FROM chat_messages WHERE group_id = 1 AND role = 'assistant' ORDER BY id",
  );
  expect(replies).toHaveLength(1);
  expect(replies[0]?.content).toContain('ID: 901');
}

describe('public ask advice eligibility follows the terminal run outcome', () => {
  test.each([
    'rate_limit',
    'timeout',
  ] as const)('%s after a saved expense preserves its receipt without starting automatic advice', async (kind) => {
    const failure =
      kind === 'rate_limit'
        ? Object.assign(new Error('Synthetic provider rate limit'), { status: 429 })
        : Object.assign(new Error('Synthetic provider timeout'), { name: 'TimeoutError' });
    mockIsRetryableError.mockReturnValue(true);
    mockClassifyAiError.mockReturnValue({ kind, userMessage: 'Синтетический отказ AI.' });
    mockAiStreamRound.mockImplementation(async (options, callbacks) => {
      if (options.purpose !== 'advice') throw failure;
      callbacks.onTextDelta?.(sourceAdvice);
      return makeTextResult(sourceAdvice);
    });
    queueSavedExpense();

    await ask();

    expectSavedReceipt();
    expect(trajectories().at(-1)?.outcome).toBe('error');
    expect(trajectories().at(-1)?.error_kind).toBe(kind);
    expect(adviceProviderCalls()).toHaveLength(0);
    expect(checkSmartTriggers).not.toHaveBeenCalled();
    expect(recordAdviceSent).not.toHaveBeenCalled();
    expect(adviceSend).not.toHaveBeenCalled();
  });

  test('a genuine answered run remains eligible for confirmed automatic advice', async () => {
    mockAiStreamRound.mockImplementation(async (options, callbacks) => {
      const text = options.purpose === 'advice' ? sourceAdvice : receipt;
      callbacks.onTextDelta?.(text);
      return makeTextResult(text);
    });
    queueSavedExpense();

    await ask();

    expectSavedReceipt();
    expect(trajectories().at(-1)?.outcome).toBe('answered');
    expect(checkSmartTriggers).toHaveBeenCalledTimes(1);
    expect(adviceProviderCalls()).toHaveLength(1);
    expect(recordAdviceSent).toHaveBeenCalledTimes(1);
    expect(adviceSend).toHaveBeenCalledTimes(1);
    expect(adviceSend.mock.calls[0]?.[0]).toContain(sourceAdvice);
  });
});
