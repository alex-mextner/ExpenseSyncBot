/** Advice facts must remain current after the real Telegram throttle and before HTTP publication.
 * Only provider output, HTTP transport and one backoff timer are synthetic; SQLite and delivery stay real. */
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from 'bun:test';
import { setTimeout as setTimeoutPromise } from 'node:timers/promises';
import type { TelegramMessage } from '@gramio/types';
import { Bot, TelegramError } from 'gramio';
import { AdviceLogRepository } from '../../database/repositories/advice-log.repository';
import { BudgetRepository } from '../../database/repositories/budget.repository';
import { ExpenseRepository } from '../../database/repositories/expense.repository';
import { GroupRepository } from '../../database/repositories/group.repository';
import type { Group } from '../../database/types';
import { createTestDb } from '../../test-utils/db';
import { seedGroupAndUser } from '../../test-utils/fixtures';
import { mockDatabase } from '../../test-utils/mocks/database';
import { createMockLogger } from '../../test-utils/mocks/logger';
import type { Ctx } from '../types';

const logger = createMockLogger();
mock.module('../../utils/logger.ts', () => ({ createLogger: () => logger, logger }));

const db = createTestDb();
const expenses = new ExpenseRepository(db);
const budgets = new BudgetRepository(db);
const groups = new GroupRepository(db);
const adviceLogs = new AdviceLogRepository(db);
const insertAdvice = adviceLogs.create.bind(adviceLogs);
adviceLogs.create = (data) => {
  const row = insertAdvice(data);
  db.run('UPDATE advice_log SET created_at = datetime(?) WHERE id = ?', [
    new Date().toISOString(),
    row.id,
  ]);
  const saved = adviceLogs.findById(row.id);
  if (!saved) throw new Error('Advice fixture was not persisted');
  return saved;
};
const databaseMocks = mockDatabase({
  bankAccounts: { findByGroupId: mock(() => []) },
  bankTransactions: {
    findByGroupId: mock(() => []),
    findPendingByConnectionId: mock(() => []),
  },
  bankConnections: { findActiveByGroupId: mock(() => []) },
  recurringPatterns: {
    getActiveByGroupId: mock(() => []),
    findOverdue: mock(() => []),
  },
});
mock.module('../../database', () => ({
  database: { ...databaseMocks, db, expenses, budgets, groups, adviceLogs },
  _budgetWriter: () => budgets,
}));

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

type Timing = 'automatic send' | 'automatic retry' | 'manual edit';
interface WireParams {
  chat_id?: number;
  message_id?: number;
  text?: string;
}
interface MessageAttempt {
  method: 'sendMessage' | 'editMessageText';
  text: string;
  acknowledged: boolean;
}

const OLD_FACT = 'За текущий месяц, «Food»: потрачено 2700.00 EUR; бюджет 3000.00 EUR.';
const CURRENT_FACT = 'За текущий месяц, «Food»: потрачено 3700.00 EUR; бюджет 3000.00 EUR.';
const API_ORIGIN = 'https://telegram.review20.invalid';
const realSetTimeout = globalThis.setTimeout;
const commandContext = {} as Ctx['Command']; // /advice does not read command-context fields.
let bot: Bot;
let group: Group;
let userId: number;
let timing: Timing = 'automatic send';
let changeDuringBackoff = false;
let backoffArmed = false;
let backoffSleeps = 0;
let acceptedBeforeBackoff = -1;
let nextMessageId = 1;
let rejectedFirstAdvice = false;
let placeholderDelivered = deferred();
let backoffObserved = deferred();
let restoreTimers = () => {};
let restoreTransport = () => {};
const attempts: MessageAttempt[] = [];
const visible = new Map<number, string>();

const generation = mock(async () => {
  // The manual placeholder is acknowledged before we induce the final edit's wait.
  if (timing === 'manual edit') await placeholderDelivered.promise;
  if (timing !== 'automatic retry') {
    // A synthetic prior API response establishes the real hook's global backoff.
    try {
      await bot.api.getMe();
      throw new Error('Synthetic preceding request must be rate limited');
    } catch (error) {
      if (!(error instanceof TelegramError && error.code === 429)) throw error;
    }
    await backoffObserved.promise;
  }
  return {
    text: OLD_FACT,
    toolCalls: [],
    finishReason: 'stop' as const,
    assistantMessage: { role: 'assistant' as const, content: OLD_FACT },
    providerUsed: 'synthetic-provider',
  };
});
mock.module('../../services/ai/streaming', () => ({
  aiStreamRound: generation,
  stripThinkingTags: (text: string) => text,
  isRetryableError: () => false,
  getBackoffDelay: () => 0,
  classifyAiError: () => null,
  nextProvider: () => null,
}));

const { rateLimitOnResponseError, rateLimitPreRequest, resetRateLimitState } = await import(
  '../rate-limit.hook'
);
const { sanitizeOutgoingMessages } = await import('../sanitize-outgoing.hook');
const { initSender, withChatContext } = await import('../../services/bank/telegram-sender');
const { handleAdviceCommand, maybeSmartAdvice } = await import('./ask');
const { env } = await import('../../config/env');
const originalAutomaticAdvice = env.AUTO_ADVICE_ENABLED;

function expense(amount: number): void {
  db.run(
    'INSERT INTO expenses (group_id, user_id, date, category, comment, amount, currency, eur_amount) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [group.id, userId, '2026-03-15', 'Food', 'Synthetic delivery boundary', amount, 'EUR', amount],
  );
}

function limitedResponse(): Response {
  return Response.json({
    ok: false,
    error_code: 429,
    description: 'Synthetic rate limit',
    parameters: { retry_after: 1 },
  });
}

function messageResponse(method: MessageAttempt['method'], params: WireParams): Response {
  if (params.chat_id !== group.telegram_group_id || typeof params.text !== 'string') {
    throw new Error('Advice request lost its chat or text');
  }
  const reject =
    timing === 'automatic retry' &&
    !rejectedFirstAdvice &&
    method === 'sendMessage' &&
    params.text.includes(OLD_FACT);
  attempts.push({ method, text: params.text, acknowledged: !reject });
  if (reject) {
    rejectedFirstAdvice = true;
    return limitedResponse();
  }
  const id = method === 'editMessageText' ? params.message_id : nextMessageId++;
  if (id === undefined) throw new Error('Missing final edit message ID');
  visible.set(id, params.text);
  if (method === 'sendMessage' && !params.text.includes('EUR')) {
    placeholderDelivered.resolve();
  }
  const result: TelegramMessage = {
    message_id: id,
    date: 0,
    chat: { id: params.chat_id, type: 'supergroup', title: 'Synthetic advice group' },
    text: params.text,
  };
  return Response.json({ ok: true, result });
}

beforeEach(() => {
  setSystemTime(new Date('2026-03-15T10:00:00Z'));
  resetRateLimitState();
  const ids = seedGroupAndUser(db);
  const found = groups.findById(ids.groupId);
  if (!found) throw new Error('Group fixture was not persisted');
  group = found;
  userId = ids.userId;
  db.run(
    'INSERT INTO budgets (group_id, category, month, limit_amount, currency) VALUES (?, ?, ?, ?, ?)',
    [group.id, 'Food', '2026-03', 3000, 'EUR'],
  );
  expense(2700);
  generation.mockClear();
  logger.error.mockClear();
  logger.warn.mockClear();
  env.AUTO_ADVICE_ENABLED = true;
  attempts.length = 0;
  visible.clear();
  backoffArmed = true;
  backoffSleeps = 0;
  acceptedBeforeBackoff = -1;
  nextMessageId = 1;
  rejectedFirstAdvice = false;
  placeholderDelivered = deferred();
  backoffObserved = deferred();

  const timerSpy = spyOn(globalThis, 'setTimeout').mockImplementation(
    Object.assign(
      (...parameters: Parameters<typeof globalThis.setTimeout>) => {
        const [callback, delay, ...argumentsForCallback] = parameters;
        if (backoffArmed && delay === 1000) {
          backoffArmed = false;
          backoffSleeps++;
          acceptedBeforeBackoff = attempts.filter(
            (attempt) => attempt.acknowledged && attempt.text.includes('EUR'),
          ).length;
          // The production limiter has started its awaited sleep. Mutate before its timer fires.
          if (changeDuringBackoff) expense(1000);
          setSystemTime(new Date('2026-03-15T10:00:01Z'));
          return realSetTimeout(callback, 0, ...argumentsForCallback);
        }
        return realSetTimeout(callback, delay, ...argumentsForCallback);
      },
      { __promisify__: setTimeoutPromise },
    ),
  );
  restoreTimers = () => timerSpy.mockRestore();

  const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(
      async (...[input, init]: Parameters<typeof globalThis.fetch>) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.origin !== API_ORIGIN || typeof init?.body !== 'string') {
          throw new Error('Unexpected external transport in advice fixture');
        }
        const method = url.pathname.split('/').at(-1);
        const params: WireParams = JSON.parse(init.body);
        if (method === 'getMe') return limitedResponse();
        if (method === 'sendChatAction') return Response.json({ ok: true, result: true });
        if (method === 'deleteMessage') {
          if (params.message_id === undefined) throw new Error('Missing deletion message ID');
          visible.delete(params.message_id);
          return Response.json({ ok: true, result: true });
        }
        if (method !== 'sendMessage' && method !== 'editMessageText') {
          throw new Error('Unexpected Telegram method in advice fixture');
        }
        return messageResponse(method, params);
      },
      {
        preconnect() {
          throw new Error('Unexpected preconnect in advice fixture');
        },
      },
    ),
  );
  restoreTransport = () => fetchSpy.mockRestore();

  bot = new Bot('123456789:synthetic-advice-review20-token', {
    api: { baseURL: `${API_ORIGIN}/bot` },
  });
  bot.preRequest(rateLimitPreRequest);
  bot.onResponseError(rateLimitOnResponseError);
  bot.onResponseError((error) => {
    if (error.code === 429) backoffObserved.resolve();
  });
  bot.preRequest(sanitizeOutgoingMessages);
  initSender(bot);
});

afterEach(() => {
  try {
    expect(logger.error.mock.calls.map((call) => call.at(-1))).toEqual([
      '[RATE-LIMIT] 429 rate limited, backing off',
    ]);
    const warnings = logger.warn.mock.calls.map((call) => call.at(-1));
    expect(warnings).toContain('[RATE-LIMIT] Backoff active, waiting before call');
    expect(
      warnings.every(
        (message) =>
          message === '[RATE-LIMIT] Backoff active, waiting before call' ||
          message === '[ADVICE] Source selection rejected',
      ),
    ).toBe(true);
  } finally {
    restoreTimers();
    restoreTransport();
    resetRateLimitState();
    env.AUTO_ADVICE_ENABLED = originalAutomaticAdvice;
    setSystemTime();
  }
});
afterAll(() => db.close());

async function runAdvice(nextTiming: Timing, change: boolean): Promise<void> {
  timing = nextTiming;
  changeDuringBackoff = change;
  await withChatContext(group.telegram_group_id, null, () =>
    timing === 'manual edit'
      ? handleAdviceCommand(commandContext, group)
      : maybeSmartAdvice(group.id),
  );
  expect(backoffSleeps).toBe(1);
  expect(acceptedBeforeBackoff).toBe(0);
  expect(generation).toHaveBeenCalledTimes(1);
  if (timing === 'automatic retry') {
    expect(attempts.filter((attempt) => !attempt.acknowledged)).toEqual([
      { method: 'sendMessage', text: expect.stringContaining(OLD_FACT), acknowledged: false },
    ]);
  }
}

describe('advice facts at the final Telegram request boundary', () => {
  for (const when of ['automatic send', 'automatic retry'] as const) {
    test(`${when}: changed facts suppress publication and delivered quota after backoff`, async () => {
      await runAdvice(when, true);
      expect(visible.size).toBe(0);
      expect(attempts.filter((attempt) => attempt.acknowledged)).toEqual([]);
      expect(adviceLogs.countToday(group.id, '2026-03-15')).toBe(0);
      expect(
        adviceLogs.getRecent(group.id, 10).filter((row) => row.topic?.startsWith('attempted:')),
      ).toHaveLength(1);
    });

    test(`${when}: unchanged facts still publish and record one acknowledged advice`, async () => {
      await runAdvice(when, false);
      expect([...visible.values()]).toEqual([expect.stringContaining(OLD_FACT)]);
      expect(attempts.filter((attempt) => attempt.acknowledged)).toHaveLength(1);
      expect(adviceLogs.countToday(group.id, '2026-03-15')).toBe(1);
      expect(adviceLogs.getRecent(group.id, 10)[0]?.advice_text).toBe(OLD_FACT);
    });
  }

  test('manual final edit refreshes changed facts after its own backoff', async () => {
    await runAdvice('manual edit', true);
    expect([...visible.values()]).toEqual([expect.stringContaining(CURRENT_FACT)]);
    expect([...visible.values()].join('\n')).not.toContain(OLD_FACT);
    expect(adviceLogs.countToday(group.id, '2026-03-15')).toBe(1);
    expect(adviceLogs.getRecent(group.id, 10)[0]?.advice_text).toContain(CURRENT_FACT);
    expect(adviceLogs.getRecent(group.id, 10)[0]?.advice_text).not.toContain(OLD_FACT);
  });

  test('manual final edit preserves unchanged confirmed facts after its own backoff', async () => {
    await runAdvice('manual edit', false);
    expect([...visible.values()]).toEqual([expect.stringContaining(OLD_FACT)]);
    expect(adviceLogs.countToday(group.id, '2026-03-15')).toBe(1);
    expect(adviceLogs.getRecent(group.id, 10)[0]?.advice_text).toBe(OLD_FACT);
  });
});
