/** Held final answers reuse normal Telegram recovery without claiming an undelivered receipt. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { Bot } from 'gramio';
import { logMock, makeTelegramError, TelegramStreamWriter } from './telegram-stream.test-helpers';

type MessageParams = { chat_id: number; text: string; parse_mode?: 'HTML' };
type EditParams = MessageParams & { message_id: number };
type ApiCall = { method: 'send' | 'edit'; params: MessageParams | EditParams };
interface WriterState {
  sentMessageId: number | null;
  lastSentText: string;
  stopTyping(): void;
}

const RECEIPT_HTML = '<b>✅ Расход записан</b>\nСумма: 200 RSD\nКатегория: Coffee\nID: 801';
const RECEIPT_PLAIN = '✅ Расход записан\nСумма: 200 RSD\nКатегория: Coffee\nID: 801';
const PARSE_ERROR = "Bad Request: can't parse entities: Can't find end tag";
const MISSING_MESSAGE = 'Bad Request: message to edit not found';
const writers: WriterState[] = [];

function makeHeldWriter(script: { sends: (number | Error)[]; edits?: (true | Error)[] }) {
  const sends = [...script.sends];
  const edits = [...(script.edits ?? [])];
  const calls: ApiCall[] = [];
  const visible = new Map<number, MessageParams>();
  const deleted: number[] = [];
  let nextId = 201;
  const bot = {
    api: {
      sendMessage: async (params: MessageParams) => {
        calls.push({ method: 'send', params });
        const outcome = sends.shift();
        if (outcome instanceof Error) throw outcome;
        const message_id = outcome ?? nextId++;
        visible.set(message_id, params);
        return { message_id };
      },
      editMessageText: async (params: EditParams) => {
        calls.push({ method: 'edit', params });
        const outcome = edits.shift();
        if (outcome instanceof Error) {
          if (outcome.message.includes('message to edit not found'))
            visible.delete(params.message_id);
          throw outcome;
        }
        const { message_id, ...message } = params;
        visible.set(message_id, message);
        return true;
      },
      deleteMessage: async ({ message_id }: { message_id: number }) => {
        deleted.push(message_id);
        visible.delete(message_id);
        return true;
      },
      sendChatAction: async () => true,
    },
  };
  const writer = new TelegramStreamWriter(bot as unknown as Bot, 123, true);
  const state = writer as unknown as WriterState;
  writers.push(state);
  return { writer, state, calls, visible, deleted };
}

const realSetTimeout = globalThis.setTimeout;
let delays: (number | undefined)[];
let restoreTimeout: () => void;
beforeEach(() => {
  logMock.error.mockClear();
  logMock.warn.mockClear();
  delays = [];
  const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((
    fn: () => void,
    ms?: number,
  ) => {
    delays.push(ms);
    return realSetTimeout(fn, 0);
  }) as unknown as typeof setTimeout);
  restoreTimeout = () => timer.mockRestore();
});
afterEach(() => {
  for (const writer of writers.splice(0)) writer.stopTyping();
  restoreTimeout();
});

describe('held answer publication', () => {
  test('a fresh send preserves plain fallback after HTML and placeholder edits fail', async () => {
    const { writer, calls, visible, deleted } = makeHeldWriter({
      sends: [101, makeTelegramError(PARSE_ERROR, 400), 102],
      edits: [true, makeTelegramError(PARSE_ERROR, 400), makeTelegramError(MISSING_MESSAGE, 400)],
    });
    writer.setToolLabel('add_expense', { amount: 200, currency: 'RSD', category: 'Coffee' });
    writer.markToolResult(true);
    await writer.flush(true);
    writer.appendText(RECEIPT_HTML);
    await writer.finalize();
    expect([...visible.values()].every((message) => !message.text.includes('ID: 801'))).toBe(true);

    await writer.publish();

    expect([...visible.values()]).toHaveLength(1);
    const delivered = visible.get(102);
    expect(delivered?.parse_mode).toBeUndefined();
    expect(delivered?.text).toContain('Инструменты');
    expect(delivered?.text.endsWith(RECEIPT_PLAIN)).toBe(true);
    expect(delivered?.text).not.toMatch(/<\/?[a-z]/i);
    expect(writer.getText()).toBe(RECEIPT_HTML);
    expect(calls.map((call) => call.method)).toEqual([
      'send',
      'edit',
      'edit',
      'edit',
      'send',
      'send',
    ]);
    expect(deleted).toEqual([101]);
    expect(logMock.warn).toHaveBeenCalledTimes(2);
    expect(logMock.error).toHaveBeenCalledWith(
      { err: expect.any(Error) },
      '[STREAM] Plain text fallback also failed',
    );
    const count = calls.length;
    await writer.publish();
    expect(calls).toHaveLength(count);
  });

  test('a deleted placeholder is replaced by one acknowledged final answer', async () => {
    const { writer, calls, visible, deleted } = makeHeldWriter({
      sends: [101, 102],
      edits: [makeTelegramError(MISSING_MESSAGE, 400)],
    });
    writer.appendText(RECEIPT_HTML);
    await writer.publish();

    expect([...visible.values()]).toEqual([
      { chat_id: 123, text: RECEIPT_HTML, parse_mode: 'HTML' },
    ]);
    expect(calls.map((call) => call.method)).toEqual(['send', 'edit', 'send']);
    expect(deleted).toEqual([101]);
    expect(logMock.error).toHaveBeenCalledWith({ err: expect.any(Error) }, '[STREAM] Update error');
    expect(logMock.warn).not.toHaveBeenCalled();
  });

  test('a fresh 429 honors retry_after and delivers only the successful retry', async () => {
    const { writer, calls, visible, deleted } = makeHeldWriter({
      sends: [101, makeTelegramError('Too Many Requests', 429, { retry_after: 2 }), 102],
      edits: [makeTelegramError(MISSING_MESSAGE, 400)],
    });
    writer.appendText(RECEIPT_HTML);
    await writer.publish();

    expect(delays).toEqual([2000]);
    expect(calls.map((call) => call.method)).toEqual(['send', 'edit', 'send', 'send']);
    expect([...visible.values()]).toEqual([
      { chat_id: 123, text: RECEIPT_HTML, parse_mode: 'HTML' },
    ]);
    expect(deleted).toEqual([101]);
    expect(logMock.error).toHaveBeenCalledWith(
      { retryAfter: 2 },
      '[STREAM] Rate limited, retrying after delay',
    );
    expect(logMock.warn).not.toHaveBeenCalled();
  });

  test('a failed fresh fallback throws and preserves the earlier work log as undelivered', async () => {
    const { writer, state, calls, visible, deleted } = makeHeldWriter({
      sends: [101, makeTelegramError(PARSE_ERROR, 400), new Error('plain send unavailable')],
      edits: [true, new Error('edit unavailable')],
    });
    writer.setToolLabel('add_expense', { amount: 200, currency: 'RSD', category: 'Coffee' });
    writer.markToolResult(true);
    await writer.flush(true);
    const priorText = state.lastSentText;
    writer.appendText(RECEIPT_HTML);

    await expect(writer.publish()).rejects.toThrow();

    expect(state.sentMessageId).toBe(101);
    expect(state.lastSentText).toBe(priorText);
    expect([...visible.values()].map((message) => message.text)).toEqual([priorText]);
    expect(priorText).not.toContain('ID: 801');
    expect(calls.map((call) => call.method)).toEqual(['send', 'edit', 'edit', 'send', 'send']);
    expect(deleted).toEqual([]);
    expect(logMock.warn).toHaveBeenCalledWith(
      '[STREAM] HTML parse error, falling back to plain text',
    );
    expect(logMock.error).toHaveBeenCalledWith(
      { err: expect.any(Error) },
      '[STREAM] Plain text fallback also failed',
    );
  });

  test('failed publication keeps recovery text held until a fresh explicit publish', async () => {
    const editFailure = new Error('edit unavailable');
    const sendFailure = new Error('fresh send unavailable');
    const { writer, state, calls, visible, deleted } = makeHeldWriter({
      sends: [101, sendFailure],
      edits: [true, editFailure],
    });
    writer.setToolLabel('add_expense', { amount: 200, currency: 'RSD', category: 'Coffee' });
    writer.markToolResult(true);
    await writer.flush(true);
    const priorText = state.lastSentText;
    writer.appendText(RECEIPT_HTML);

    await expect(writer.publish()).rejects.toThrow('fresh send unavailable');
    expect(calls.map((call) => call.method)).toEqual(['send', 'edit', 'edit', 'send']);
    expect([...visible.values()].map((message) => message.text)).toEqual([priorText]);
    expect(state.sentMessageId).toBe(101);

    // Receipt recovery finalizes before the caller checks the latest financial revision.
    const provisional = `${RECEIPT_HTML}\nОсталось по бюджету: 100 RSD`;
    writer.reset();
    writer.appendText(provisional);
    await writer.finalize();

    expect(writer.getText()).toBe(provisional);
    expect(calls).toHaveLength(4);
    expect([...visible.values()].map((message) => message.text)).toEqual([priorText]);

    // Only the candidate rebuilt after that revision check may reach Telegram.
    const refreshed = `${RECEIPT_HTML}\nОсталось по бюджету: 50 RSD`;
    writer.reset();
    writer.appendText(refreshed);
    await writer.publish();

    expect(calls.map((call) => call.method)).toEqual(['send', 'edit', 'edit', 'send', 'edit']);
    expect([...visible.values()]).toEqual([
      { chat_id: 123, text: expect.stringContaining(refreshed), parse_mode: 'HTML' },
    ]);
    expect(calls.some((call) => call.params.text.includes('Осталось по бюджету: 100 RSD'))).toBe(
      false,
    );
    expect(writer.getText()).toBe(refreshed);
    expect(deleted).toEqual([]);
    expect(logMock.error).toHaveBeenCalledTimes(2);
    expect(logMock.error).toHaveBeenCalledWith({ err: editFailure }, '[STREAM] Update error');
    expect(logMock.error).toHaveBeenCalledWith({ err: sendFailure }, '[STREAM] Update error');
    expect(logMock.warn).not.toHaveBeenCalled();
  });

  test('an exhausted fresh 429 retry throws without reporting a delivered receipt', async () => {
    const { writer, state, calls, visible, deleted } = makeHeldWriter({
      sends: [
        101,
        makeTelegramError('Too Many Requests', 429, { retry_after: 0 }),
        new Error('retry unavailable'),
      ],
      edits: [makeTelegramError(MISSING_MESSAGE, 400)],
    });
    writer.appendText(RECEIPT_HTML);

    await expect(writer.publish()).rejects.toThrow();

    expect(delays).toEqual([0]);
    expect(calls.map((call) => call.method)).toEqual(['send', 'edit', 'send', 'send']);
    expect(visible.size).toBe(0);
    expect(state.sentMessageId).toBe(101);
    expect(state.lastSentText).toBe('');
    expect(deleted).toEqual([]);
    expect(logMock.error).toHaveBeenCalledWith(
      { err: expect.any(Error) },
      '[STREAM] Retry after 429 also failed',
    );
    expect(logMock.warn).not.toHaveBeenCalled();
  });

  test('an acknowledged final edit is not followed by a duplicate fresh send', async () => {
    const { writer, calls, visible, deleted } = makeHeldWriter({ sends: [101] });
    writer.appendText(RECEIPT_HTML);
    await writer.publish();
    await writer.publish();

    expect(calls.map((call) => call.method)).toEqual(['send', 'edit']);
    expect([...visible.values()]).toEqual([
      { chat_id: 123, text: RECEIPT_HTML, parse_mode: 'HTML' },
    ]);
    expect(deleted).toEqual([]);
    expect(logMock.error).not.toHaveBeenCalled();
    expect(logMock.warn).not.toHaveBeenCalled();
  });

  test('a held answer delivers every continuation once the complete answer is published', async () => {
    const parts: [string, string, string, string] = [
      `${RECEIPT_PLAIN}\n${'А'.repeat(2400)}`,
      `Второй фрагмент: ${'Б'.repeat(2400)}`,
      `Третий фрагмент: ${'В'.repeat(2400)}`,
      `Четвёртый фрагмент: ${'Г'.repeat(2400)}`,
    ];
    const answer = parts.join('\n\n');
    const { writer, calls, visible } = makeHeldWriter({ sends: [101, 102, 103, 104] });
    writer.appendText(answer);
    await writer.finalize();
    expect([...visible.values()].map((message) => message.text)).toEqual(['⏳ Минутку...']);

    await writer.publish();
    expect([...visible.values()].map((message) => message.text)).toEqual([parts[0]]);
    await writer.sendRemainingChunks();

    expect([...visible.values()].map((message) => message.text)).toEqual(parts);
    expect(calls.map((call) => call.method)).toEqual(['send', 'edit', 'send', 'send', 'send']);
    expect(writer.getText()).toBe(answer);
    expect(logMock.error).not.toHaveBeenCalled();
  });

  test('a later continuation failure rejects with the original error and stops later sends', async () => {
    const parts: [string, string, string, string] = [
      `${RECEIPT_PLAIN}\n${'А'.repeat(2400)}`,
      `Подтверждённое продолжение: ${'Б'.repeat(2400)}`,
      `Недоставленное продолжение: ${'В'.repeat(2400)}`,
      `Последующее продолжение: ${'Г'.repeat(2400)}`,
    ];
    const failure = new Error('later continuation unavailable');
    const { writer, calls, visible } = makeHeldWriter({ sends: [101, 102, failure, 103] });
    writer.appendText(parts.join('\n\n'));
    await writer.publish();
    let caught: unknown;
    try {
      await writer.sendRemainingChunks();
    } catch (err) {
      caught = err;
    }

    expect(visible.get(101)?.text).toBe(parts[0]);
    expect(visible.get(102)?.text).toBe(parts[1]);
    expect(caught).toBe(failure);
    expect(calls.map((call) => call.params.text)).toEqual([
      '⏳ Минутку...',
      parts[0],
      parts[1],
      parts[2],
    ]);
    expect([...visible.values()].map((message) => message.text)).toEqual(parts.slice(0, 2));
    expect(logMock.error).toHaveBeenCalledTimes(1);
    expect(logMock.error).toHaveBeenCalledWith({ err: failure }, '[STREAM] Failed to send chunk');
  });

  test('a completed continuation delivery does not resend acknowledged chunks', async () => {
    const parts = [
      `${RECEIPT_PLAIN}\n${'А'.repeat(2400)}`,
      `Продолжение: ${'Б'.repeat(2400)}`,
      `Окончание: ${'В'.repeat(2400)}`,
    ];
    const { writer, calls, visible } = makeHeldWriter({ sends: [101, 102, 103] });
    writer.appendText(parts.join('\n\n'));
    await writer.publish();
    await writer.sendRemainingChunks();
    expect([...visible.values()].map((message) => message.text)).toEqual(parts);
    const sentCount = calls.length;

    await writer.sendRemainingChunks();

    expect(calls).toHaveLength(sentCount);
    expect([...visible.values()].map((message) => message.text)).toEqual(parts);
    expect(logMock.error).not.toHaveBeenCalled();
  });
});
