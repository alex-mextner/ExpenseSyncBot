/** Continuation recovery stays bounded, preserves earlier parts and rechecks publication evidence. */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { setTimeout as setTimeoutPromise } from 'node:timers/promises';
import type { Bot, Hooks } from 'gramio';
import { TextDeliveryCancelledError } from '../../bot/telegram-text-boundary';
import { logMock, makeTelegramError, TelegramStreamWriter } from './telegram-stream.test-helpers';

type Params = { chat_id: number; text: string; parse_mode?: 'HTML' };
const candidate =
  'FIRST ' + 'А'.repeat(3500) + '\n\nSECOND ' + 'Б'.repeat(3500) + '\n\nTHIRD ' + 'В'.repeat(3000);
const realSetTimeout = globalThis.setTimeout;
let onRetry = () => {};
let restoreTimer = () => {};
const writers: TelegramStreamWriter[] = [];
beforeEach(() => {
  logMock.error.mockClear();
  logMock.warn.mockClear();
  onRetry = () => {};
  const timer = spyOn(globalThis, 'setTimeout').mockImplementation(
    Object.assign(
      (...parameters: Parameters<typeof globalThis.setTimeout>) => {
        const [callback, delay, ...args] = parameters;
        return realSetTimeout(() => {
          if (delay === 1000) onRetry();
          callback(...args);
        }, 0);
      },
      { __promisify__: setTimeoutPromise },
    ),
  );
  restoreTimer = () => timer.mockRestore();
});
afterEach(async () => {
  for (const writer of writers.splice(0)) await writer.deleteSentMessage();
  restoreTimer();
});

function fixture(kind: 'rate' | 'parse', exhaust = false) {
  const hooks: Hooks.PreRequest[] = [];
  const apply = async (context: Parameters<Hooks.PreRequest>[0]) => {
    let current = context;
    for (const hook of hooks) current = await hook(current);
  };
  const visible = new Map<number, Params>();
  const sends: Params[] = [];
  const edits: { message_id: number; text: string }[] = [];
  let nextId = 1;
  let failures = 0;
  let current = true;
  const bot = {
    preRequest: (hook: Hooks.PreRequest) => {
      hooks.push(hook);
    },
    api: {
      sendMessage: async (params: Params) => {
        await apply({ method: 'sendMessage', params });
        sends.push({ ...params });
        if (params.text.startsWith('SECOND') && (failures === 0 || exhaust)) {
          failures++;
          throw kind === 'rate'
            ? makeTelegramError('Too Many Requests', 429, { retry_after: 1 })
            : makeTelegramError("Bad Request: can't parse entities", 400);
        }
        const message_id = nextId++;
        visible.set(message_id, { ...params });
        return { message_id };
      },
      editMessageText: async (params: Params & { message_id: number }) => {
        await apply({ method: 'editMessageText', params });
        edits.push({ message_id: params.message_id, text: params.text });
        visible.set(params.message_id, { ...params });
        return true;
      },
      deleteMessage: async ({ message_id }: { message_id: number }) => {
        visible.delete(message_id);
        return true;
      },
      sendChatAction: async () => true,
    },
  };
  const writer = new TelegramStreamWriter(bot as unknown as Bot, 123, true);
  writers.push(writer);
  writer.appendText(candidate);
  return {
    writer,
    visible,
    sends,
    edits,
    isCurrent: () => current,
    invalidate: () => {
      current = false;
    },
  };
}

test.each([
  'rate',
  'parse',
] as const)('recovers one %s continuation failure without changing the first part', async (kind) => {
  const f = fixture(kind);
  await f.writer.publish(f.isCurrent);
  const first = [...f.visible.entries()];
  const editsBefore = f.edits.length;
  await f.writer.sendRemainingChunks();
  for (const [id, value] of first) expect(f.visible.get(id)).toEqual(value);
  expect(f.edits).toHaveLength(editsBefore);
  const continuation = f.sends.filter((entry) => entry.text.startsWith('SECOND'));
  expect(continuation).toHaveLength(2);
  expect(continuation[1]?.parse_mode).toBe(kind === 'parse' ? undefined : 'HTML');
  expect([...f.visible.values()].filter((entry) => entry.text.startsWith('SECOND'))).toHaveLength(
    1,
  );
  expect([...f.visible.values()].filter((entry) => entry.text.startsWith('THIRD'))).toHaveLength(1);
  expect(logMock.warn).toHaveBeenCalled();
  expect(logMock.error).not.toHaveBeenCalled();
});

test('cancels a stale continuation after retry delay without sending later parts', async () => {
  const f = fixture('rate');
  await f.writer.publish(f.isCurrent);
  const first = [...f.visible.entries()];
  onRetry = f.invalidate;
  await expect(f.writer.sendRemainingChunks()).rejects.toBeInstanceOf(TextDeliveryCancelledError);
  expect(f.sends.filter((entry) => entry.text.startsWith('SECOND'))).toHaveLength(1);
  expect(f.sends.some((entry) => entry.text.startsWith('THIRD'))).toBe(false);
  for (const [id, value] of first) expect(f.visible.get(id)).toEqual(value);
  expect(logMock.warn).toHaveBeenCalled();
  expect(logMock.error).toHaveBeenCalled();
});

test('an exhausted continuation retry stops after two attempts and preserves the first part', async () => {
  const f = fixture('rate', true);
  await f.writer.publish(f.isCurrent);
  const first = [...f.visible.entries()];
  await expect(f.writer.sendRemainingChunks()).rejects.toThrow('Too Many Requests');
  expect(f.sends.filter((entry) => entry.text.startsWith('SECOND'))).toHaveLength(2);
  expect(f.sends.some((entry) => entry.text.startsWith('THIRD'))).toBe(false);
  for (const [id, value] of first) expect(f.visible.get(id)).toEqual(value);
  expect(logMock.warn).toHaveBeenCalled();
  expect(logMock.error).toHaveBeenCalled();
});
