/** Transport failures retain saved receipts; stale read-only publication ends with current fallback. */
import { afterEach, beforeEach, expect, mock, setSystemTime, test } from 'bun:test';
import type { Bot } from 'gramio';
import { AgentError } from '../../errors';
import {
  createMockBotHooks,
  database,
  ExpenseBotAgent,
  env,
  logMock,
  makeCtx,
  mockAiStreamRound,
  mockClassifyAiError,
  mockExecuteTool,
  mockReportAiFailureToAdmin,
  mockStreamReturn,
  mockToolCallRound,
  resetAgentMocks,
  trajectories,
} from './agent-test-harness';

const originalMode = env.AI_TOOL_SCHEMA_MODE;
const RECEIPT = 'Expense added: 200.00 RSD in Coffee. ID: 811';
const READ = 'Total for Coffee in 2026-11: 100.00 RSD';
beforeEach(() => {
  resetAgentMocks();
  mockAiStreamRound.mockReset();
  logMock.error.mockClear();
  logMock.warn.mockClear();
  env.AI_TOOL_SCHEMA_MODE = 'full';
  setSystemTime(new Date('2026-11-15T10:00:00Z'));
  mockClassifyAiError.mockReturnValue({
    kind: 'provider_down',
    userMessage: 'Provider unavailable',
  });
  database.exec('DELETE FROM expenses WHERE group_id = 1');
  database.exec('INSERT OR IGNORE INTO users (id, telegram_id, group_id) VALUES (10, 99110, 1)');
  database.exec("UPDATE groups SET default_currency = 'RSD' WHERE id = 1");
});
afterEach(() => {
  env.AI_TOOL_SCHEMA_MODE = originalMode;
  setSystemTime();
});

test.each([
  false,
  true,
])('first final transport failure is delivery-only; writes=%s', async (writes) => {
  const candidate = writes ? RECEIPT : 'Добрый вечер!';
  if (writes) {
    mockToolCallRound(
      'add_expense',
      JSON.stringify({ amount: 200, currency: 'RSD', category: 'Coffee' }),
    );
    mockExecuteTool.mockResolvedValueOnce({ success: true, output: RECEIPT, dataChanged: true });
  }
  mockStreamReturn([candidate]);
  const hooks = createMockBotHooks();
  const failure = new Error('fetch failed');
  let deliveryFailed = false;
  let nextId = 1;
  const deliver = (text: string) => {
    if (text.includes(candidate)) deliveryFailed = true;
    if (deliveryFailed) throw failure;
    return { message_id: nextId++ };
  };
  const bot = {
    preRequest: hooks.preRequest,
    api: {
      sendMessage: mock(async (params: { chat_id: number; text: string }) => {
        await hooks.apply({ method: 'sendMessage', params });
        return deliver(params.text);
      }),
      editMessageText: mock(
        async (params: { chat_id: number; message_id: number; text: string }) => {
          await hooks.apply({ method: 'editMessageText', params });
          deliver(params.text);
          return true;
        },
      ),
      deleteMessage: mock(async () => true),
      sendChatAction: mock(async () => true),
    },
  };
  const agent = new ExpenseBotAgent('synthetic-key', makeCtx({ isMention: true }));
  const error = await agent
    .run(writes ? 'Запиши Coffee 200 RSD.' : 'Поздоровайся без чисел.', [], bot as unknown as Bot)
    .then(
      () => null,
      (caught: unknown) => caught,
    );
  expect(deliveryFailed).toBe(true);
  expect(error).toBeInstanceOf(AgentError);
  if (!(error instanceof AgentError)) throw new Error('Expected a persisted agent outcome');
  expect(error.userMessage).toContain('доставить его не удалось');
  expect(error.userMessage).not.toContain('Provider unavailable');
  if (writes) expect(error.userMessage).toContain(RECEIPT);
  expect(mockExecuteTool).toHaveBeenCalledTimes(writes ? 1 : 0);
  expect(mockClassifyAiError).not.toHaveBeenCalled();
  expect(mockReportAiFailureToAdmin).not.toHaveBeenCalled();
  expect(trajectories().map((row) => [row.outcome, row.error_kind])).toEqual([
    ['error', 'delivery'],
  ]);
  expect(logMock.error).toHaveBeenCalled();
});

test('read-only cancellation after a publication wait returns a fresh source fallback', async () => {
  const saved = database.expenses.create({
    group_id: 1,
    user_id: 10,
    date: '2026-11-15',
    category: 'Coffee',
    amount: 100,
    currency: 'RSD',
    eur_amount: 1,
    comment: 'Mutable source',
  });
  mockToolCallRound(
    'get_expenses',
    JSON.stringify({ category: 'Coffee', start_date: '2026-11-01', end_date: '2026-11-30' }),
  );
  mockExecuteTool.mockResolvedValueOnce({ success: true, output: READ, dataChanged: false });
  mockStreamReturn([READ]);
  const hooks = createMockBotHooks();
  let changed = false;
  let nextId = 1;
  const visible = new Map<number, string>();
  hooks.preRequest(async (context) => {
    const params: unknown = context.params;
    if (
      !changed &&
      params &&
      typeof params === 'object' &&
      'text' in params &&
      typeof params.text === 'string' &&
      params.text.includes(READ)
    ) {
      await Promise.resolve();
      database.exec('UPDATE expenses SET amount = 200 WHERE id = ?', saved.id);
      changed = true;
    }
    return context;
  });
  const bot = {
    preRequest: hooks.preRequest,
    api: {
      sendMessage: mock(async (params: { chat_id: number; text: string }) => {
        await hooks.apply({ method: 'sendMessage', params });
        const message_id = nextId++;
        visible.set(message_id, params.text);
        return { message_id };
      }),
      editMessageText: mock(
        async (params: { chat_id: number; message_id: number; text: string }) => {
          await hooks.apply({ method: 'editMessageText', params });
          visible.set(params.message_id, params.text);
          return true;
        },
      ),
      deleteMessage: mock(async ({ message_id }: { message_id: number }) => {
        visible.delete(message_id);
        return true;
      }),
      sendChatAction: mock(async () => true),
    },
  };
  const agent = new ExpenseBotAgent('synthetic-key', makeCtx({ isMention: true }));
  const response = await agent.run('Покажи расходы Coffee за ноябрь.', [], bot as unknown as Bot);
  expect(changed).toBe(true);
  expect(response).toContain('Не получилось подтвердить расчёты инструментом');
  expect([...visible.values()].some((text) => text.includes(READ))).toBe(false);
  expect([...visible.values()].some((text) => text.includes(response))).toBe(true);
  expect(mockExecuteTool).toHaveBeenCalledTimes(1);
  expect(mockAiStreamRound).toHaveBeenCalledTimes(2);
  expect(mockClassifyAiError).not.toHaveBeenCalled();
  expect(mockReportAiFailureToAdmin).not.toHaveBeenCalled();
  expect(agent.getRunOutcome()).toBe('no_answer');
  expect(logMock.error).not.toHaveBeenCalled();
  expect(logMock.warn).not.toHaveBeenCalled();
});
