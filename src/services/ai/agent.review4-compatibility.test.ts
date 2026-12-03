/** Ordinary answer/recovery contracts found by independent source review. */
import { beforeEach, expect, test } from 'bun:test';
import type { Bot } from 'gramio';
import {
  database,
  ExpenseBotAgent,
  makeCtx,
  makeMockBot,
  makeTextResult,
  makeToolCallResult,
  mockAiStreamRound,
  mockExecuteTool,
  mockGetBackoffDelay,
  mockIsRetryableError,
  mockStreamReturn,
  mockToolCallRound,
  resetAgentMocks,
} from './agent-test-harness';

beforeEach(() => {
  resetAgentMocks();
  mockAiStreamRound.mockReset();
});

test('a refused monetary write remains visible when an unmentioned reply requests silence', async () => {
  mockToolCallRound('add_expense', '{"amount":200,"currency":"RSD","category":"Coffee"}');
  mockStreamReturn(['[SKIP]']);
  const bot = makeMockBot();
  const answer = await new ExpenseBotAgent('key', makeCtx({ isMention: false })).run(
    'Запиши 2 кофе по 100 RSD.',
    [],
    bot as unknown as Bot,
  );
  expect(mockExecuteTool.mock.calls.filter(([name]) => name === 'add_expense')).toHaveLength(0);
  expect(answer).toContain('Операция не выполнена');
  const visible = [...bot.api.sendMessage.mock.calls, ...bot.api.editMessageText.mock.calls]
    .map((args) => (args as unknown as [{ text: string }])[0].text)
    .join('\n');
  expect(visible).toContain('Операция не выполнена');
});

test('provider retry retains completed receipts and explicitly withholds an ambiguous new identical purchase', async () => {
  database.exec('DELETE FROM expenses WHERE group_id = 1');
  database.exec('INSERT OR IGNORE INTO users (id, telegram_id, group_id) VALUES (10, 99110, 1)');
  const input = { amount: 100, currency: 'RSD', category: 'Coffee', date: '2026-11-15' };
  const receipts: string[] = [];
  mockExecuteTool.mockImplementation(async (name) => {
    if (name !== 'add_expense') throw new Error('unexpected tool');
    const row = database.expenses.create({
      ...input,
      currency: 'RSD',
      group_id: 1,
      user_id: 10,
      comment: '',
      eur_amount: 0.85,
    });
    const receipt = `Expense added: 100.00 RSD in Coffee on 2026-11-15. ID: ${row.id}`;
    receipts.push(receipt);
    return { success: true, output: receipt };
  });
  mockIsRetryableError.mockReturnValue(true);
  mockGetBackoffDelay.mockReturnValue(0);
  let initial: unknown[] = [];
  let retried: unknown[] = [];
  const round = (ids: string[]) => {
    const calls = ids.map((id) => ({ id, name: 'add_expense', arguments: JSON.stringify(input) }));
    return {
      ...makeToolCallResult('add_expense'),
      toolCalls: calls,
      assistantMessage: {
        role: 'assistant' as const,
        content: null,
        tool_calls: calls.map((call) => ({
          id: call.id,
          type: 'function' as const,
          function: { name: call.name, arguments: call.arguments },
        })),
      },
    };
  };
  mockAiStreamRound.mockImplementationOnce(async (options) => {
    initial = structuredClone(options.messages);
    return round(['first']);
  });
  mockAiStreamRound.mockImplementationOnce(async () => {
    throw Object.assign(new Error('Provider unavailable'), { status: 503 });
  });
  mockAiStreamRound.mockImplementationOnce(async (options) => {
    retried = structuredClone(options.messages);
    return round(['new-second']);
  });
  mockAiStreamRound.mockImplementation(async (_options, callbacks) => {
    const text = receipts.join('\n\n');
    callbacks.onTextDelta?.(text);
    return makeTextResult(text);
  });
  const answer = await new ExpenseBotAgent('key', makeCtx({ isMention: true })).run(
    'Запиши 2 одинаковых кофе по 100 RSD.',
    [],
    makeMockBot() as unknown as Bot,
  );
  expect(retried.slice(0, initial.length)).toEqual(initial);
  const retained = retried.filter((entry) => (entry as { role: string }).role === 'tool');
  expect(retained).toHaveLength(1);
  expect(JSON.stringify(retained)).toContain(receipts[0] || 'unavailable');
  expect(database.expenses.findByGroupId(1)).toHaveLength(1);
  expect(mockExecuteTool.mock.calls.filter(([name]) => name === 'add_expense')).toHaveLength(1);
  expect(answer).toContain('Дополнительный расход не сохранён');
  for (const receipt of receipts) expect(answer).toContain(receipt);
});

test('checkpoint recovery still refuses to repeat a write with an unknown outcome', async () => {
  mockExecuteTool.mockResolvedValue({ success: false, error: 'Recorder response was lost' });
  mockIsRetryableError.mockReturnValue(true);
  mockGetBackoffDelay.mockReturnValue(0);
  const input = '{"amount":100,"currency":"RSD","category":"Coffee"}';
  mockToolCallRound('add_expense', input);
  mockAiStreamRound.mockImplementationOnce(async () => {
    throw Object.assign(new Error('Provider unavailable'), { status: 503 });
  });
  mockToolCallRound('add_expense', input);
  mockStreamReturn(['Не удалось подтвердить запись.']);
  const answer = await new ExpenseBotAgent('key', makeCtx({ isMention: true })).run(
    'Запиши кофе 100 RSD.',
    [],
    makeMockBot() as unknown as Bot,
  );
  expect(mockExecuteTool.mock.calls.filter(([name]) => name === 'add_expense')).toHaveLength(1);
  expect(answer).toContain('Исход операции не подтверждён');
});

test('a provider recovery cannot execute an amount hidden in a nested batch', async () => {
  const receipt = 'Expense added: 100.00 RSD in Coffee on 2026-11-16. ID: 811';
  mockExecuteTool.mockResolvedValue({ success: true, output: receipt });
  mockIsRetryableError.mockReturnValue(true);
  mockGetBackoffDelay.mockReturnValue(0);
  mockToolCallRound('add_expense', '{"amount":100,"currency":"RSD","category":"Coffee"}');
  mockAiStreamRound.mockImplementationOnce(async () => {
    throw Object.assign(new Error('Provider unavailable'), { status: 503 });
  });
  mockToolCallRound(
    'add_expense',
    JSON.stringify({
      items: [
        {
          amount: 100,
          currency: 'RSD',
          category: 'Coffee',
          items: [{ amount: 4444, currency: 'RSD', category: 'Taxi' }],
        },
      ],
    }),
  );
  mockStreamReturn([receipt]);
  const answer = await new ExpenseBotAgent('key', makeCtx({ isMention: true })).run(
    'Запиши кофе 100 RSD.',
    [],
    makeMockBot() as unknown as Bot,
  );
  expect(mockExecuteTool.mock.calls.filter(([name]) => name === 'add_expense')).toHaveLength(1);
  expect(answer).toContain('ID: 811');
  expect(answer).toContain('nested monetary batches are not supported');
});
