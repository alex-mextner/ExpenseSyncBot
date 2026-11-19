/** Currency clarification is a separate authored reply, never a newline inside one request. */
import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import type { Bot } from 'gramio';
import type { ChatMessage } from '../../database/types';
import {
  ExpenseBotAgent,
  makeCtx,
  makeMockBot,
  mockAiStreamRound,
  mockExecuteTool,
  mockStreamReturn,
  mockToolCallRound,
  resetAgentMocks,
} from './agent-test-harness';

beforeEach(() => {
  setSystemTime(new Date('2026-11-15T12:00:00Z'));
  resetAgentMocks();
  mockAiStreamRound.mockReset();
  mockExecuteTool.mockReset();
});
afterEach(() => setSystemTime());

function currencyHistory(categoryRaw: string | null = 'Еда'): ChatMessage[] {
  const shared = {
    group_id: 1,
    user_id: 10,
    message_thread_id: null,
    created_at: '2026-11-15 11:00:00',
  };
  return [
    {
      ...shared,
      id: 1,
      role: 'user',
      content: 'Participant: Запиши кофе 350',
      user_content: 'Запиши кофе 350',
    },
    { ...shared, id: 2, role: 'assistant', content: 'В какую категорию?' },
    { ...shared, id: 3, role: 'user', content: 'Participant: Еда', user_content: categoryRaw },
    { ...shared, id: 4, role: 'assistant', content: 'Уточни валюту: 350 RSD или EUR?' },
  ];
}

async function askWithRawProvenance(raw: string, currency: string, history: ChatMessage[] = []) {
  const receipt = `Expense added: 350.00 ${currency} in Еда. ID: 4242`;
  mockExecuteTool.mockResolvedValue({ success: true, output: receipt });
  mockToolCallRound('add_expense', JSON.stringify({ amount: 350, currency, category: 'Еда' }));
  mockStreamReturn([receipt]);
  const answer = await new ExpenseBotAgent('synthetic-key', makeCtx({ isMention: true })).run(
    `Participant: ${raw}`,
    history,
    makeMockBot() as unknown as Bot,
    {
      userMessage: raw,
      // Same raw-history contract as ask.ts: legacy rows retain their position as empty barriers.
      history: history.map((message) => ({
        role: message.role,
        content: message.role === 'user' ? (message.user_content ?? '') : message.content,
      })),
    },
  );
  return { answer, receipt };
}

test('raw multiline text ending in a currency cannot override an explicit earlier expense currency', async () => {
  const { answer, receipt } = await askWithRawProvenance('Кофе 350 RSD\nТакси 200\nEUR', 'RSD');
  expect(mockExecuteTool).toHaveBeenCalledTimes(1);
  expect(mockExecuteTool.mock.calls[0]?.[0]).toBe('add_expense');
  expect(mockExecuteTool.mock.calls[0]?.[1]).toMatchObject({ amount: 350, currency: 'RSD' });
  expect(answer).toContain(receipt);
});

test('a separate canonical currency reply resumes the adjacent raw user request', async () => {
  const { answer, receipt } = await askWithRawProvenance('EUR', 'EUR', currencyHistory());
  expect(mockExecuteTool).toHaveBeenCalledTimes(1);
  expect(mockExecuteTool.mock.calls[0]?.[1]).toMatchObject({ amount: 350, currency: 'EUR' });
  expect(answer).toContain(receipt);
});

test('a confirmed separate currency reply still blocks a different tool currency', async () => {
  const { answer, receipt } = await askWithRawProvenance('EUR', 'RSD', currencyHistory());
  expect(mockExecuteTool).not.toHaveBeenCalled();
  expect(answer).not.toContain(receipt);
  expect(answer).toContain('currency must match the user clarification');
});

test('a legacy raw-history gap cannot lend an older amount to a currency-only reply', async () => {
  const { answer, receipt } = await askWithRawProvenance('EUR', 'EUR', currencyHistory(null));
  expect(mockExecuteTool).not.toHaveBeenCalled();
  expect(answer).not.toContain(receipt);
});
