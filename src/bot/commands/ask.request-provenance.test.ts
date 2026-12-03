/** The ask boundary keeps display metadata separate from financial provenance. */
import { afterEach, beforeEach, describe, expect, mock, setSystemTime, test } from 'bun:test';
import type { Bot } from 'gramio';
import {
  database,
  env,
  makeMockBot,
  makeTextResult,
  mockAiStreamRound,
  mockExecuteTool,
  mockToolCallRound,
  resetAgentMocks,
} from '../../services/ai/agent-test-harness';
import { buildNeutralSnapshot } from '../../test-utils/fixtures';
import type { Ctx } from '../types';

mock.module('../../services/analytics/spending-analytics', () => ({
  spendingAnalytics: { getFinancialSnapshot: () => buildNeutralSnapshot() },
}));
mock.module('../../services/analytics/advice-triggers', () => ({
  checkSmartTriggers: () => null,
  recordAdviceSent: () => undefined,
}));
mock.module('../../services/bank/telegram-sender', () => ({
  sendRichMessage: mock(async () => null),
  sendMessage: async () => ({ message_id: 1 }),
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
beforeEach(() => {
  resetAgentMocks();
  mockAiStreamRound.mockReset();
  setSystemTime(new Date('2026-03-15T10:00:00Z'));
  env.ANTHROPIC_API_KEY = 'synthetic-key';
  env.AUTO_ADVICE_ENABLED = false;
  database.exec('DELETE FROM chat_messages');
  database.exec('DELETE FROM expenses');
  database.exec("UPDATE groups SET default_currency = 'RSD', active_topic_id = NULL WHERE id = 1");
  database.exec('INSERT OR IGNORE INTO users (id, telegram_id, group_id) VALUES (10, 99, 1)');
});
afterEach(() => {
  setSystemTime();
  env.ANTHROPIC_API_KEY = originalApiKey;
  env.AUTO_ADVICE_ENABLED = originalAutoAdvice;
});
function repeatAnswer(text: string): void {
  mockAiStreamRound.mockImplementation(async (_options, callbacks) => {
    callbacks.onTextDelta?.(text);
    return makeTextResult(text);
  });
}
function planWrite(amount: number): void {
  const output = `Expense added: ${amount} RSD | Кофе | 2026-03-15 (ID: 901)`;
  mockExecuteTool.mockResolvedValue({ success: true, output, dataChanged: true });
  mockToolCallRound(
    'add_expense',
    JSON.stringify({ amount, currency: 'RSD', category: 'Кофе', date: '2026-03-15' }),
  );
  repeatAnswer(output);
}
async function ask(question: string, senderName = 'Max 2000'): Promise<void> {
  const ctx = {
    chat: { id: 123, type: 'supergroup', isForum: false },
    from: { id: 99, firstName: senderName },
    update: { message: {} },
  } as unknown as Ctx['Message'];
  await handleAskQuestion(ctx, question, makeMockBot() as unknown as Bot, true);
}
function history() {
  return database.queryAll<{ role: string; content: string; user_content: string | null }>(
    'SELECT role, content, user_content FROM chat_messages WHERE group_id = 1 ORDER BY id',
  );
}
function modelUserMessages(): string[] {
  return mockAiStreamRound.mock.calls.flatMap(([options]) =>
    options.messages
      .filter((message) => message.role === 'user')
      .map((message) => (typeof message.content === 'string' ? message.content : '')),
  );
}
describe('exact sender metadata boundary', () => {
  test.each([
    'Max 2000',
    'Team: Max 2000',
  ])('a first-name number cannot supply a missing amount (%s)', async (senderName) => {
    planWrite(2000);
    await ask('кофе', senderName);
    expect(mockExecuteTool).not.toHaveBeenCalled();
    expect(modelUserMessages()).toContain(`${senderName}: кофе`);
    expect(history()[0]?.content).toBe(`${senderName}: кофе`);
  });
  test('a real current amount remains authoritative beside a numeric first name', async () => {
    planWrite(350);
    await ask('кофе 350 RSD');
    expect(mockExecuteTool).toHaveBeenCalledTimes(1);
    expect(mockExecuteTool.mock.calls[0]?.[1]).toMatchObject({ amount: 350, currency: 'RSD' });
    expect(modelUserMessages()).toContain('Max 2000: кофе 350 RSD');
    expect(history()[0]?.content).toBe('Max 2000: кофе 350 RSD');
    expect(history()[0]?.user_content).toBe('кофе 350 RSD');
  });
  test('matching text actually authored by the user is retained after the added prefix', async () => {
    planWrite(2000);
    await ask('Max 2000: кофе');
    expect(mockExecuteTool).toHaveBeenCalledTimes(1);
    expect(mockExecuteTool.mock.calls[0]?.[1]).toMatchObject({ amount: 2000 });
    expect(modelUserMessages()).toContain('Max 2000: Max 2000: кофе');
    expect(history()[0]?.content).toBe('Max 2000: Max 2000: кофе');
  });
  test('currency clarification cannot promote a prior sender-name number into an expense', async () => {
    repeatAnswer('В какой валюте?');
    await ask('кофе');
    planWrite(2000);
    await ask('RSD');
    expect(mockExecuteTool).not.toHaveBeenCalled();
    expect(modelUserMessages()).toContain('Max 2000: кофе');
    expect(modelUserMessages()).toContain('Max 2000: RSD');
    expect(
      history()
        .filter((entry) => entry.role === 'user')
        .map((entry) => entry.content),
    ).toEqual(['Max 2000: кофе', 'Max 2000: RSD']);
  });
  test('legacy decorated history stays visible without becoming monetary authority', async () => {
    database.chatMessages.create({
      group_id: 1,
      user_id: 10,
      role: 'user',
      content: 'Team: Max 2000: кофе',
    });
    database.chatMessages.create({
      group_id: 1,
      user_id: 10,
      role: 'assistant',
      content: 'В какой валюте?',
    });
    planWrite(2000);
    await ask('RSD');
    expect(mockExecuteTool).not.toHaveBeenCalled();
    expect(modelUserMessages()).toContain('Team: Max 2000: кофе');
    expect(history()[0]?.user_content).toBeNull();
    expect(
      history()
        .filter((entry) => entry.role === 'user')
        .map((entry) => entry.user_content),
    ).toEqual([null, 'RSD']);
  });
  test('an unknown legacy turn interrupts a chain to older raw amounts', async () => {
    database.chatMessages.create({
      group_id: 1,
      user_id: 10,
      role: 'user',
      content: 'Max 2000: кофе 350',
      user_content: 'кофе 350',
    });
    database.chatMessages.create({
      group_id: 1,
      user_id: 10,
      role: 'assistant',
      content: 'В какой валюте?',
    });
    database.chatMessages.create({
      group_id: 1,
      user_id: 10,
      role: 'user',
      content: 'Guest: кофе',
    });
    database.chatMessages.create({
      group_id: 1,
      user_id: 10,
      role: 'assistant',
      content: 'В какой валюте?',
    });
    planWrite(350);
    await ask('RSD');
    expect(mockExecuteTool).not.toHaveBeenCalled();
    expect(modelUserMessages()).toContain('Max 2000: кофе 350');
    expect(modelUserMessages()).toContain('Guest: кофе');
    expect(
      history()
        .filter((entry) => entry.role === 'user')
        .map((entry) => entry.user_content),
    ).toEqual(['кофе 350', null, 'RSD']);
  });
  test('currency clarification retains the actual previous amount and display history', async () => {
    repeatAnswer('В какой валюте?');
    await ask('кофе 350');
    planWrite(350);
    await ask('RSD');
    expect(mockExecuteTool).toHaveBeenCalledTimes(1);
    expect(mockExecuteTool.mock.calls[0]?.[1]).toMatchObject({ amount: 350, currency: 'RSD' });
    expect(modelUserMessages()).toContain('Max 2000: кофе 350');
    expect(modelUserMessages()).toContain('Max 2000: RSD');
    expect(
      history()
        .filter((entry) => entry.role === 'user')
        .map((entry) => entry.content),
    ).toEqual(['Max 2000: кофе 350', 'Max 2000: RSD']);
  });
});
