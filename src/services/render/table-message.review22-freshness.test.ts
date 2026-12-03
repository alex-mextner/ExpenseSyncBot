/** Real GramIO limiter and 429 retries must withhold stale rich and preformatted tables. */
import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from 'bun:test';
import { setTimeout as setTimeoutPromise } from 'node:timers/promises';
import { Bot, TelegramError } from 'gramio';
import type { BotInstance } from '../../bot/types';
import { createMockLogger } from '../../test-utils/mocks/logger';

const logMock = createMockLogger();
const rateLimitLogMock = createMockLogger();
// Expected limiter diagnostics stay separate from table and sender failures.
mock.module('../../utils/logger.ts', () => ({
  createLogger: (name: string) => (name === 'rate-limit' ? rateLimitLogMock : logMock),
  logger: logMock,
}));
const { initSender, withChatContext } = await import('../bank/telegram-sender');
const { sendTableMessage } = await import('./table-message');
const { rateLimitOnResponseError, rateLimitPreRequest, resetRateLimitState } = await import(
  '../../bot/rate-limit.hook'
);
const API_ORIGIN = 'https://telegram.table-review22.invalid';
const TABLE = { title: 'Expenses', markdown: '| ID | Amount EUR |\n|---|---|\n| 42 | 10.00 |' };
const realSetTimeout = globalThis.setTimeout;
type Mode = 'rich' | 'pre';
type Timing = 'limiter' | 'retry';
interface WireParams {
  chat_id?: number;
  text?: string;
}
let restoreFetch = () => {};
let restoreTimer = () => {};
let armed = false;
let current = true;
let change = false;
let waits = 0;
beforeEach(() => {
  resetRateLimitState();
  setSystemTime(new Date('2026-11-15T10:00:00Z'));
  logMock.error.mockClear();
  logMock.warn.mockClear();
  rateLimitLogMock.error.mockClear();
  rateLimitLogMock.warn.mockClear();
  armed = false;
  current = true;
  change = false;
  waits = 0;
  const timer = spyOn(globalThis, 'setTimeout').mockImplementation(
    Object.assign(
      (...parameters: Parameters<typeof globalThis.setTimeout>) => {
        const [callback, delay, ...args] = parameters;
        if (!armed || delay !== 1000) return realSetTimeout(callback, delay, ...args);
        armed = false;
        return realSetTimeout(() => {
          waits++;
          if (change) current = false;
          setSystemTime(new Date('2026-11-15T10:00:01Z'));
          callback(...args);
        }, 0);
      },
      { __promisify__: setTimeoutPromise },
    ),
  );
  restoreTimer = () => timer.mockRestore();
});
afterEach(() => {
  restoreFetch();
  restoreTimer();
  resetRateLimitState();
  setSystemTime();
});

function rateLimited(): Response {
  return Response.json({
    ok: false,
    error_code: 429,
    description: 'Synthetic definite rate limit',
    parameters: { retry_after: 1 },
  });
}
function fixture(mode: Mode, timing: Timing) {
  const target = mode === 'rich' ? 'sendRichMessage' : 'sendMessage';
  let rejected = false;
  let seeded = false;
  let nextId = 1;
  const attempts: { method: string; acknowledged: boolean; afterWait: boolean }[] = [];
  const transport = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(
      async (...[input, init]: Parameters<typeof globalThis.fetch>) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.origin !== API_ORIGIN || typeof init?.body !== 'string')
          throw new Error('Unexpected external request in table fixture');
        const method = url.pathname.split('/').at(-1);
        if (method === 'getMe') return rateLimited();
        const params: WireParams = JSON.parse(init.body);
        if (
          !method ||
          params.chat_id !== 123 ||
          !['sendRichMessage', 'sendMessage'].includes(method)
        )
          throw new Error('Unexpected Telegram method in table fixture');
        if (mode === 'pre' && method === 'sendRichMessage')
          return Response.json({
            ok: false,
            error_code: 400,
            description: 'Synthetic definite rich rejection',
          });
        const refuse = timing === 'retry' && !rejected && method === target;
        attempts.push({ method, acknowledged: !refuse, afterWait: waits > 0 });
        if (refuse) {
          rejected = true;
          armed = true;
          return rateLimited();
        }
        return Response.json({
          ok: true,
          result: {
            message_id: nextId++,
            date: 0,
            chat: { id: 123, type: 'supergroup', title: 'Synthetic table group' },
            text: params.text || '',
          },
        });
      },
      {
        preconnect() {
          throw new Error('Unexpected preconnect in table fixture');
        },
      },
    ),
  );
  restoreFetch = () => transport.mockRestore();
  const bot = new Bot('123456789:synthetic-table-review22-token', {
    api: { baseURL: API_ORIGIN + '/bot' },
  });
  bot.preRequest(async (context) => {
    if (context.method === target && timing === 'limiter' && !seeded) {
      seeded = true;
      try {
        await bot.api.getMe();
        throw new Error('Expected a definite synthetic 429');
      } catch (error) {
        if (!(error instanceof TelegramError && error.code === 429)) throw error;
      }
      armed = true;
    }
    return context;
  });
  bot.preRequest(rateLimitPreRequest);
  bot.onResponseError(rateLimitOnResponseError);
  initSender(bot as unknown as BotInstance);
  return { target, attempts };
}

for (const mode of ['rich', 'pre'] as const) {
  for (const timing of ['limiter', 'retry'] as const) {
    for (const changed of [true, false]) {
      test(mode + ' after ' + timing + ': changed=' + changed, async () => {
        change = changed;
        const f = fixture(mode, timing);
        const result = await withChatContext(123, null, () =>
          sendTableMessage(TABLE, () => current),
        );
        expect(waits).toBe(1);
        const acknowledged = f.attempts.filter(
          (attempt) => attempt.method === f.target && attempt.acknowledged,
        );
        expect(acknowledged).toHaveLength(changed ? 0 : 1);
        if (changed) expect(result).toBe(false);
        else {
          expect(result).toBe(true);
          expect(acknowledged[0]?.afterWait).toBe(true);
        }
        expect(logMock.error).not.toHaveBeenCalled();
        expect(logMock.warn).toHaveBeenCalledTimes(mode === 'pre' ? 2 : 0);
        expect(rateLimitLogMock.error).toHaveBeenCalledTimes(1);
        expect(rateLimitLogMock.error).toHaveBeenCalledWith(
          { method: timing === 'limiter' ? 'getMe' : f.target, retryAfter: 1 },
          '[RATE-LIMIT] 429 rate limited, backing off',
        );
        expect(rateLimitLogMock.warn).toHaveBeenCalledTimes(1);
        expect(rateLimitLogMock.warn).toHaveBeenCalledWith(
          { remaining: 1000, method: f.target },
          '[RATE-LIMIT] Backoff active, waiting before call',
        );
      });
    }
  }
}
