/** Main-agent financial text must remain current after Telegram waits and before HTTP.
 * Provider/tool adapters, HTTP and one armed timer are synthetic; agent, writer, GramIO,
 * rate-limit hooks and SQLite revision triggers are real. No external request is permitted. */
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { setTimeout as setTimeoutPromise } from 'node:timers/promises';
import type { TelegramMessage } from '@gramio/types';
import { Bot, TelegramError } from 'gramio';
import type { CreateExpenseData } from '../../database/types';
import { AgentError } from '../../errors';
import {
  database,
  ExpenseBotAgent,
  makeCtx,
  makeTextResult,
  mockAiStreamRound,
  mockClassifyAiError,
  mockExecuteTool,
  mockReportAiFailureToAdmin,
  mockToolCallsRound,
  resetAgentMocks,
  trajectories,
} from './agent-test-harness';
import { FinancialEvidence } from './financial-evidence';
import type { ToolResult } from './types';

const { getBackoffUntil, rateLimitOnResponseError, rateLimitPreRequest, resetRateLimitState } =
  await import('../../bot/rate-limit.hook');
const { sanitizeOutgoingMessages } = await import('../../bot/sanitize-outgoing.hook');

type Timing = 'after limiter' | 'definite retry' | 'later chunk';
type TextMethod = 'sendMessage' | 'editMessageText';
interface WireParams {
  chat_id?: number;
  message_id?: number;
  text?: string;
}
interface Attempt {
  method: TextMethod;
  text: string;
  acknowledged: boolean;
  afterMutation: boolean;
}
const API_ORIGIN = 'https://telegram.main-agent-review20.invalid';
const REQUEST = 'Запиши расход 20 RSD, категория Taxi. Покажи расходы Coffee за 2026-11.';
const WRITE_INPUT = { amount: 20, currency: 'RSD', category: 'Taxi' } satisfies Pick<
  CreateExpenseData,
  'amount' | 'currency' | 'category'
>;
const READ_INPUT = { category: 'Coffee', period: '2026-11' };
const OLD_FACT = 'Total for Coffee in 2026-11: 100.00 RSD';
const realSetTimeout = globalThis.setTimeout;
const visible = new Map<number, string>();
const attempts: Attempt[] = [];

let bot: Bot;
let timing: Timing = 'after limiter';
let change = false;
let coffeeId = 0;
let savedId = 0;
let savedReceipt = '';
let source = '';
let writeResult: ToolResult;
let readResult: ToolResult;
let nextMessageId = 1;
let seededBackoff = false;
let backoffArmed = false;
let backoffSleeps = 0;
let observedBackoff = 0;
let mutated = false;
let rejectedCandidate = false;
let candidateHookEntries = 0;
let editAttempts = 0;
let editsBeforeWait = 0;
let acknowledgedBeforeWait = new Map<number, string>();
let outcomeBeforeWait: string | null = null;
let trajectoriesBeforeWait: string[] = [];
let activeAgent: ExpenseBotAgent | null = null;
let backoffObserved = Promise.resolve();
let markBackoffObserved = () => {};
let restoreTimers = () => {};
let restoreTransport = () => {};

function rateLimited(): Response {
  return Response.json({
    ok: false,
    error_code: 429,
    description: 'Synthetic definite rate limit',
    parameters: { retry_after: 1 },
  });
}

function textResponse(method: TextMethod, params: WireParams): Response {
  if (params.chat_id !== 123 || typeof params.text !== 'string') {
    throw new Error('Synthetic message lost its group or text');
  }
  if (method === 'editMessageText') editAttempts++;
  const reject =
    timing === 'definite retry' && !rejectedCandidate && params.text.includes(OLD_FACT);
  attempts.push({
    method,
    text: params.text,
    acknowledged: !reject,
    afterMutation: mutated,
  });
  if (reject) {
    rejectedCandidate = true;
    backoffArmed = true;
    return rateLimited();
  }
  const id = method === 'editMessageText' ? params.message_id : nextMessageId++;
  if (id === undefined) throw new Error('Synthetic edit omitted its message ID');
  visible.set(id, params.text);
  const result: TelegramMessage = {
    message_id: id,
    date: 0,
    chat: { id: params.chat_id, type: 'supergroup', title: 'Synthetic agent group' },
    text: params.text,
  };
  return Response.json({ ok: true, result });
}

function installSyntheticTransport(): void {
  const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(
      async (...[input, init]: Parameters<typeof globalThis.fetch>) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.origin !== API_ORIGIN || typeof init?.body !== 'string') {
          throw new Error('Unexpected external request in main-agent delivery fixture');
        }
        const method = url.pathname.split('/').at(-1);
        const params: WireParams = JSON.parse(init.body);
        if (method === 'getMe') return rateLimited();
        if (method === 'sendChatAction') return Response.json({ ok: true, result: true });
        if (method === 'deleteMessage') {
          if (params.message_id === undefined) throw new Error('Missing deletion message ID');
          visible.delete(params.message_id);
          return Response.json({ ok: true, result: true });
        }
        if (method !== 'sendMessage' && method !== 'editMessageText') {
          throw new Error('Unexpected Telegram method in main-agent delivery fixture');
        }
        return textResponse(method, params);
      },
      {
        preconnect() {
          throw new Error('Unexpected preconnect in main-agent delivery fixture');
        },
      },
    ),
  );
  restoreTransport = () => fetchSpy.mockRestore();
}

function installArmedTimer(): void {
  const timerSpy = spyOn(globalThis, 'setTimeout').mockImplementation(
    Object.assign(
      (...parameters: Parameters<typeof globalThis.setTimeout>) => {
        const [callback, delay, ...callbackArguments] = parameters;
        if (!backoffArmed || delay !== 1000) {
          return realSetTimeout(callback, delay, ...callbackArguments);
        }
        backoffArmed = false;
        backoffSleeps++;
        // The production wait is already pending. Let response hooks finish before mutation.
        return realSetTimeout(() => {
          observedBackoff = getBackoffUntil() - Date.now();
          acknowledgedBeforeWait = new Map(visible);
          editsBeforeWait = editAttempts;
          outcomeBeforeWait = activeAgent?.getRunOutcome() ?? null;
          trajectoriesBeforeWait = trajectories().map((row) => row.outcome);
          if (change) {
            database.exec('UPDATE expenses SET amount = 200 WHERE id = ?', coffeeId);
            mutated = true;
          }
          setSystemTime(new Date('2026-11-15T10:00:01Z'));
          callback(...callbackArguments);
        }, 0);
      },
      { __promisify__: setTimeoutPromise },
    ),
  );
  restoreTimers = () => timerSpy.mockRestore();
}

function makeRealBot(): Bot {
  const realBot = new Bot('123456789:synthetic-main-agent-review20-token', {
    api: { baseURL: API_ORIGIN + '/bot' },
  });
  // Enter the race only once the final candidate reaches its actual API invocation.
  // No database mutation happens in this hook or in the provider/tool mocks.
  realBot.preRequest(async (context) => {
    const params: unknown = context.params;
    const text = params && typeof params === 'object' && 'text' in params ? params.text : undefined;
    if (
      (context.method !== 'sendMessage' && context.method !== 'editMessageText') ||
      typeof text !== 'string' ||
      !text.includes(OLD_FACT)
    ) {
      return context;
    }
    candidateHookEntries++;
    if (!seededBackoff && timing !== 'definite retry') {
      seededBackoff = true;
      try {
        await realBot.api.getMe();
        throw new Error('Synthetic preceding request must receive definite 429');
      } catch (error) {
        if (!(error instanceof TelegramError && error.code === 429)) throw error;
      }
      await backoffObserved;
      backoffArmed = true;
    }
    return context;
  });
  realBot.preRequest(rateLimitPreRequest);
  realBot.onResponseError(rateLimitOnResponseError);
  realBot.onResponseError((error) => {
    if (error.code === 429) markBackoffObserved();
  });
  realBot.preRequest(sanitizeOutgoingMessages);
  return realBot;
}

beforeEach(() => {
  setSystemTime(new Date('2026-11-15T10:00:00Z'));
  resetRateLimitState();
  resetAgentMocks();
  mockAiStreamRound.mockReset();
  mockAiStreamRound.mockImplementation(async () => {
    throw new Error('Unexpected additional provider generation in delivery fixture');
  });
  mockClassifyAiError.mockReturnValue(null);
  database.exec('DELETE FROM expenses WHERE group_id = 1');
  database.exec('INSERT OR IGNORE INTO users (id, telegram_id, group_id) VALUES (10, 99110, 1)');
  coffeeId = database.expenses.create({
    amount: 100,
    currency: 'RSD',
    category: 'Coffee',
    date: '2026-11-15',
    group_id: 1,
    user_id: 10,
    comment: 'Synthetic source read',
    eur_amount: 0.85,
  }).id;
  savedId = 0;
  savedReceipt = '';
  source = '';
  visible.clear();
  attempts.length = 0;
  nextMessageId = 1;
  seededBackoff = false;
  backoffArmed = false;
  backoffSleeps = 0;
  observedBackoff = 0;
  mutated = false;
  rejectedCandidate = false;
  candidateHookEntries = 0;
  editAttempts = 0;
  editsBeforeWait = 0;
  acknowledgedBeforeWait = new Map();
  outcomeBeforeWait = null;
  trajectoriesBeforeWait = [];
  activeAgent = null;
  backoffObserved = new Promise<void>((resolve) => {
    markBackoffObserved = resolve;
  });
  installSyntheticTransport();
  installArmedTimer();
  bot = makeRealBot();
});

afterEach(() => {
  restoreTimers();
  restoreTransport();
  resetRateLimitState();
  setSystemTime();
});

function prepareToolAndProviderResults(): void {
  mockExecuteTool.mockImplementation(async (name, input) => {
    if (name === 'add_expense') {
      expect(input).toEqual({ ...WRITE_INPUT, date: '2026-11-15' });
      const saved = database.expenses.create({
        ...WRITE_INPUT,
        group_id: 1,
        user_id: 10,
        date: '2026-11-15',
        comment: 'Synthetic saved receipt',
        eur_amount: 0.17,
      });
      savedId = saved.id;
      savedReceipt = 'Expense added: 20.00 RSD in Taxi on 2026-11-15. ID: ' + savedId;
      writeResult = { success: true, output: savedReceipt };
      return writeResult;
    }
    if (name !== 'get_expenses') throw new Error('Unexpected tool ' + name);
    expect(input).toEqual(READ_INPUT);
    expect(
      database.queryOne<{ amount: number }>('SELECT amount FROM expenses WHERE id = ?', coffeeId)
        ?.amount,
    ).toBe(100);
    const description =
      timing === 'later chunk'
        ? 'Описание категории приведено в исходном отчёте. '.repeat(96) + '\n\n'
        : '';
    source = description + OLD_FACT;
    readResult = {
      success: true,
      output: source,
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
    };
    return readResult;
  });
  mockToolCallsRound([
    ['add_expense', JSON.stringify(WRITE_INPUT)],
    ['get_expenses', JSON.stringify(READ_INPUT)],
  ]);
  mockAiStreamRound.mockImplementationOnce(async (_options, callbacks) => {
    const candidate = savedReceipt + '\n\n' + source;
    const evidence = new FinancialEvidence(REQUEST, 'RSD');
    evidence.record('add_expense', JSON.stringify(WRITE_INPUT), writeResult);
    evidence.record('get_expenses', JSON.stringify(READ_INPUT), readResult);
    expect(evidence.checkResponse(candidate).approved).toBe(true);
    if (timing === 'later chunk') {
      expect(candidate.indexOf(OLD_FACT)).toBeGreaterThan(4096);
      expect(source.length).toBeLessThan(5800);
    }
    callbacks.onTextDelta?.(candidate);
    return makeTextResult(candidate);
  });
}

async function runBoundary(when: Timing, changeFacts: boolean) {
  timing = when;
  change = changeFacts;
  prepareToolAndProviderResults();
  activeAgent = new ExpenseBotAgent('synthetic-key', makeCtx({ isMention: true }));
  const result = await activeAgent.run(REQUEST, [], bot).then(
    (response) => ({ response, error: null }),
    (error: unknown) => ({ response: null, error }),
  );
  // Fixture controls must pass before any stale-publication assertion can count as RED.
  expect(backoffSleeps).toBe(1);
  expect(observedBackoff).toBe(1000);
  expect(outcomeBeforeWait).toBeNull();
  expect(trajectoriesBeforeWait).toEqual([]);
  expect(candidateHookEntries).toBe(timing === 'definite retry' ? 2 : 1);
  expect(attempts.filter((attempt) => !attempt.acknowledged)).toHaveLength(
    timing === 'definite retry' ? 1 : 0,
  );
  expect(mockExecuteTool.mock.calls.map((call) => call[0])).toEqual([
    'add_expense',
    'get_expenses',
  ]);
  expect(mockAiStreamRound).toHaveBeenCalledTimes(2);
  expect(mockReportAiFailureToAdmin).not.toHaveBeenCalled();
  expect(
    database.queryOne<{ amount: number; currency: string; category: string }>(
      'SELECT amount, currency, category FROM expenses WHERE id = ?',
      savedId,
    ),
  ).toEqual({ amount: 20, currency: 'RSD', category: 'Taxi' });
  expect(
    database.queryOne<{ count: number }>(
      "SELECT count(*) AS count FROM expenses WHERE group_id = 1 AND category = 'Taxi'",
    )?.count,
  ).toBe(1);
  expect(
    database.queryOne<{ amount: number }>('SELECT amount FROM expenses WHERE id = ?', coffeeId)
      ?.amount,
  ).toBe(change ? 200 : 100);
  expect(
    [...acknowledgedBeforeWait.values()].filter((text) => text.includes(savedReceipt)),
  ).toHaveLength(timing === 'later chunk' ? 1 : 0);
  expect([...acknowledgedBeforeWait.values()].some((text) => text.includes(OLD_FACT))).toBe(false);
  if (timing === 'later chunk') {
    for (const [id, text] of acknowledgedBeforeWait) expect(visible.get(id)).toBe(text);
    expect(editAttempts).toBe(editsBeforeWait);
  }
  return result;
}

describe('main-agent final text at the Telegram HTTP boundary', () => {
  for (const when of ['after limiter', 'definite retry', 'later chunk'] as const) {
    test(when +
      ': changed facts cancel stale publication without replaying the saved write', async () => {
      const result = await runBoundary(when, true);
      expect(
        attempts.filter((attempt) => attempt.afterMutation && attempt.text.includes(OLD_FACT)),
      ).toEqual([]);
      expect(activeAgent?.getRunOutcome()).toBe('error');
      expect(trajectories().map((row) => row.outcome)).toEqual(['error']);
      expect([...visible.values()].filter((text) => text.includes(savedReceipt))).toHaveLength(1);
      if (when === 'later chunk') {
        expect(result.error).toBeInstanceOf(AgentError);
        expect(result.response).toBeNull();
        expect([...visible.values()].some((text) => text.includes('Часть ответа доставлена'))).toBe(
          true,
        );
      } else {
        expect(result.error).toBeNull();
        expect(result.response).toContain(savedReceipt);
        expect(result.response).toContain('Ответ не завершён');
        expect([...visible.values()].some((text) => text.includes('Ответ не завершён'))).toBe(true);
      }
    }, 15_000);

    test(when + ': unchanged facts still publish once after the same wait', async () => {
      const result = await runBoundary(when, false);
      expect(result.error).toBeNull();
      expect(result.response).toContain(savedReceipt);
      expect(result.response).toContain(source);
      expect(activeAgent?.getRunOutcome()).toBe('answered');
      expect(trajectories().map((row) => row.outcome)).toEqual(['answered']);
      expect(
        attempts.filter((attempt) => attempt.acknowledged && attempt.text.includes(OLD_FACT)),
      ).toHaveLength(1);
      expect([...visible.values()].filter((text) => text.includes(savedReceipt))).toHaveLength(1);
      expect([...visible.values()].some((text) => text.includes('Ответ не завершён'))).toBe(false);
      expect([...visible.values()].some((text) => text.includes('Часть ответа доставлена'))).toBe(
        false,
      );
    }, 15_000);
  }
});
