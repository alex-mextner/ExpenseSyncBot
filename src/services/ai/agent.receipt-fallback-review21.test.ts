/** Provider-failure receipts cross the real GramIO limiter/429 boundary without mutable reads. */
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from 'bun:test';
import { setTimeout as setTimeoutPromise } from 'node:timers/promises';
import type { TelegramMessage } from '@gramio/types';
import { Bot, TelegramError } from 'gramio';
import {
  database,
  ExpenseBotAgent,
  env,
  logMock,
  makeCtx,
  mockAiStreamRound,
  mockClassifyAiError,
  mockExecuteTool,
  mockReportAiFailureToAdmin,
  mockToolCallsRound,
  resetAgentMocks,
  trajectories,
} from './agent-test-harness';
import * as financialRevision from './financial-revision';
import type { ToolResult } from './types';

const { getBackoffUntil, rateLimitOnResponseError, rateLimitPreRequest, resetRateLimitState } =
  await import('../../bot/rate-limit.hook');
const { sanitizeOutgoingMessages } = await import('../../bot/sanitize-outgoing.hook');
const API_ORIGIN = 'https://telegram.receipt-review21.invalid';
const OLD_FACT = 'Total for Coffee in 2026-11: 100.00 RSD';
const NOTICE = 'Ответ не завершён';
const realSetTimeout = globalThis.setTimeout;
const realRevisionReader = financialRevision.financialRevisionReader;
const originalMode = env.AI_TOOL_SCHEMA_MODE;
type Timing = 'after limiter' | 'definite retry';
type Change = 'changed' | 'unavailable' | 'unchanged';
interface WireParams {
  chat_id?: number;
  message_id?: number;
  text?: string;
}
const visible = new Map<number, string>();
const attempts: { text: string; acknowledged: boolean; afterWait: boolean }[] = [];
let bot: Bot;
let timing: Timing;
let change: Change;
let coffeeId = 0;
let savedId = 0;
let savedReceipt = '';
let nextMessageId = 1;
let seeded = false;
let armed = false;
let afterWait = false;
let readerUnavailable = false;
let rejected = false;
let waits = 0;
let observedBackoff = 0;
let candidateEntries = 0;
let waitObserved = Promise.resolve();
let markWaitObserved = () => {};
let restoreTransport = () => {};
let restoreTimers = () => {};
let restoreReader = () => {};

function rateLimited(): Response {
  return Response.json({
    ok: false,
    error_code: 429,
    description: 'Synthetic definite rate limit',
    parameters: { retry_after: 1 },
  });
}

function installTransport(): void {
  const transport = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(
      async (...[input, init]: Parameters<typeof globalThis.fetch>) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.origin !== API_ORIGIN || typeof init?.body !== 'string')
          throw new Error('Unexpected external request in receipt fixture');
        const method = url.pathname.split('/').at(-1);
        const params: WireParams = JSON.parse(init.body);
        if (method === 'getMe') return rateLimited();
        if (method === 'sendChatAction') return Response.json({ ok: true, result: true });
        if (method === 'deleteMessage') {
          if (params.message_id === undefined) throw new Error('Missing deletion ID');
          visible.delete(params.message_id);
          return Response.json({ ok: true, result: true });
        }
        if (
          (method !== 'sendMessage' && method !== 'editMessageText') ||
          params.chat_id !== 123 ||
          typeof params.text !== 'string'
        )
          throw new Error('Unexpected Telegram message in receipt fixture');
        const refuse = timing === 'definite retry' && !rejected && params.text.includes(NOTICE);
        attempts.push({ text: params.text, acknowledged: !refuse, afterWait });
        if (refuse) {
          rejected = true;
          armed = true;
          return rateLimited();
        }
        const id = method === 'editMessageText' ? params.message_id : nextMessageId++;
        if (id === undefined) throw new Error('Missing edit ID');
        visible.set(id, params.text);
        const result: TelegramMessage = {
          message_id: id,
          date: 0,
          chat: { id: 123, type: 'supergroup', title: 'Synthetic receipt group' },
          text: params.text,
        };
        return Response.json({ ok: true, result });
      },
      {
        preconnect() {
          throw new Error('Unexpected preconnect in receipt fixture');
        },
      },
    ),
  );
  restoreTransport = () => transport.mockRestore();
}

function installWait(): void {
  const timer = spyOn(globalThis, 'setTimeout').mockImplementation(
    Object.assign(
      (...parameters: Parameters<typeof globalThis.setTimeout>) => {
        const [callback, delay, ...args] = parameters;
        if (!armed || delay !== 1000) return realSetTimeout(callback, delay, ...args);
        armed = false;
        waits++;
        // Mutation happens only inside the production limiter/retry's pending wait.
        return realSetTimeout(() => {
          observedBackoff = getBackoffUntil() - Date.now();
          if (change === 'changed')
            database.exec('UPDATE expenses SET amount = 200 WHERE id = ?', coffeeId);
          if (change === 'unavailable') readerUnavailable = true;
          afterWait = true;
          setSystemTime(new Date('2026-11-15T10:00:01Z'));
          callback(...args);
        }, 0);
      },
      { __promisify__: setTimeoutPromise },
    ),
  );
  restoreTimers = () => timer.mockRestore();
}

function makeBot(): Bot {
  const result = new Bot('123456789:synthetic-receipt-review21-token', {
    api: { baseURL: API_ORIGIN + '/bot' },
  });
  result.preRequest(async (context) => {
    const params: unknown = context.params;
    const text = params && typeof params === 'object' && 'text' in params ? params.text : undefined;
    if (
      (context.method !== 'sendMessage' && context.method !== 'editMessageText') ||
      typeof text !== 'string' ||
      !text.includes(NOTICE)
    )
      return context;
    candidateEntries++;
    if (!seeded && timing === 'after limiter') {
      seeded = true;
      try {
        await result.api.getMe();
        throw new Error('Synthetic preceding request must receive definite 429');
      } catch (error) {
        if (!(error instanceof TelegramError && error.code === 429)) throw error;
      }
      await waitObserved;
      armed = true;
    }
    return context;
  });
  result.preRequest(rateLimitPreRequest);
  result.onResponseError(rateLimitOnResponseError);
  result.onResponseError((error) => {
    if (error.code === 429) markWaitObserved();
  });
  result.preRequest(sanitizeOutgoingMessages);
  return result;
}

beforeEach(() => {
  setSystemTime(new Date('2026-11-15T10:00:00Z'));
  resetRateLimitState();
  resetAgentMocks();
  mockAiStreamRound.mockReset();
  logMock.error.mockClear();
  logMock.warn.mockClear();
  env.AI_TOOL_SCHEMA_MODE = 'full';
  mockClassifyAiError.mockReturnValue({
    kind: 'timeout',
    userMessage: 'Synthetic provider timeout',
  });
  mockAiStreamRound.mockImplementation(async () => {
    throw new Error('Synthetic provider timeout');
  });
  database.exec('DELETE FROM expenses WHERE group_id = 1');
  database.exec('INSERT OR IGNORE INTO users (id, telegram_id, group_id) VALUES (10, 99110, 1)');
  database.exec("UPDATE groups SET default_currency = 'RSD' WHERE id = 1");
  coffeeId = database.expenses.create({
    group_id: 1,
    user_id: 10,
    date: '2026-11-15',
    category: 'Coffee',
    amount: 100,
    currency: 'RSD',
    eur_amount: 1,
    comment: 'Mutable source',
  }).id;
  savedId = 0;
  savedReceipt = '';
  nextMessageId = 1;
  seeded = false;
  armed = false;
  afterWait = false;
  readerUnavailable = false;
  rejected = false;
  waits = 0;
  observedBackoff = 0;
  candidateEntries = 0;
  visible.clear();
  attempts.length = 0;
  waitObserved = new Promise<void>((resolve) => {
    markWaitObserved = resolve;
  });
  const reader = spyOn(financialRevision, 'financialRevisionReader').mockImplementation(
    (...args) => {
      const read = realRevisionReader(...args);
      return () => {
        if (readerUnavailable) throw new Error('Synthetic revision storage unavailable');
        return read();
      };
    },
  );
  restoreReader = () => reader.mockRestore();
  installTransport();
  installWait();
  bot = makeBot();
});
afterEach(() => {
  restoreTimers();
  restoreTransport();
  restoreReader();
  resetRateLimitState();
  env.AI_TOOL_SCHEMA_MODE = originalMode;
  setSystemTime();
});

function prepareOperations(): void {
  mockExecuteTool.mockImplementation(async (name) => {
    if (name === 'add_expense') {
      savedId = database.expenses.create({
        group_id: 1,
        user_id: 10,
        date: '2026-11-15',
        category: 'Taxi',
        amount: 20,
        currency: 'RSD',
        eur_amount: 1,
        comment: 'Confirmed write',
      }).id;
      savedReceipt = `Expense added: 20.00 RSD in Taxi on 2026-11-15. ID: ${savedId}`;
      return { success: true, output: savedReceipt };
    }
    if (name !== 'get_expenses') throw new Error('Unexpected receipt fixture tool');
    return {
      success: true,
      output: OLD_FACT,
      dataChanged: false,
      financialFacts: [
        {
          value: '100',
          currency: 'RSD',
          role: 'total',
          categories: ['Coffee'],
          periods: ['2026-11'],
          row: OLD_FACT,
        },
      ],
    } satisfies ToolResult;
  });
  mockToolCallsRound([
    ['add_expense', '{"amount":20,"currency":"RSD","category":"Taxi"}'],
    ['get_expenses', '{"category":"Coffee","period":"2026-11"}'],
  ]);
}

test.each([
  ['after limiter', 'changed'],
  ['definite retry', 'changed'],
  ['after limiter', 'unavailable'],
  ['after limiter', 'unchanged'],
  ['definite retry', 'unchanged'],
] as const)(
  'saved receipt survives %s with revision %s',
  async (when, mutation) => {
    timing = when;
    change = mutation;
    prepareOperations();
    const agent = new ExpenseBotAgent('synthetic-key', makeCtx({ isMention: true }));
    const result = await agent
      .run('Запиши Taxi 20 RSD и покажи расходы Coffee за 2026-11.', [], bot)
      .then(
        (response) => ({ response, error: null }),
        (error: unknown) => ({ response: null, error }),
      );
    // The real awaited boundary and actual committed write must be exercised even in RED.
    expect(waits).toBe(1);
    expect(observedBackoff).toBe(1000);
    expect(candidateEntries).toBe(when === 'definite retry' ? 2 : 1);
    expect(attempts.filter((attempt) => !attempt.acknowledged)).toHaveLength(
      when === 'definite retry' ? 1 : 0,
    );
    expect(mockExecuteTool.mock.calls.map((call) => call[0])).toEqual([
      'add_expense',
      'get_expenses',
    ]);
    expect(mockAiStreamRound).toHaveBeenCalledTimes(2);
    expect(mockReportAiFailureToAdmin).not.toHaveBeenCalled();
    expect(logMock.warn).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'timeout', err: expect.any(Error) }),
      '[AGENT] AI run failed — surfacing classified error to user',
    );
    const expectedErrors = ['[RATE-LIMIT] 429 rate limited, backing off'];
    if (when === 'definite retry')
      expectedErrors.push('[STREAM] Rate limited, retrying after delay');
    expect(logMock.error.mock.calls.map((call) => call[1])).toEqual(expectedErrors);
    if (when === 'after limiter') {
      expect(logMock.warn).toHaveBeenCalledWith(
        expect.objectContaining({ remaining: 1000 }),
        '[RATE-LIMIT] Backoff active, waiting before call',
      );
    }
    expect(
      database.queryOne<{ amount: number }>('SELECT amount FROM expenses WHERE id = ?', coffeeId)
        ?.amount,
    ).toBe(mutation === 'changed' ? 200 : 100);
    expect(
      database.queryAll<{ id: number }>(
        "SELECT id FROM expenses WHERE group_id = 1 AND category = 'Taxi'",
      ),
    ).toEqual([{ id: savedId }]);
    expect(result.error).toBeNull();
    expect(result.response).toContain(savedReceipt);
    expect(result.response).toContain(NOTICE);
    expect(agent.getRunOutcome()).toBe('error');
    expect(trajectories().map((row) => row.outcome)).toEqual(['error']);
    expect([...visible.values()].filter((text) => text.includes(savedReceipt))).toHaveLength(1);
    expect(
      attempts.filter((attempt) => attempt.acknowledged && attempt.text.includes(NOTICE)),
    ).toHaveLength(1);
    if (mutation !== 'unchanged') {
      expect(result.response).not.toContain(OLD_FACT);
      expect(
        attempts.filter(
          (attempt) => attempt.acknowledged && attempt.afterWait && attempt.text.includes(OLD_FACT),
        ),
      ).toEqual([]);
    }
  },
  15_000,
);
