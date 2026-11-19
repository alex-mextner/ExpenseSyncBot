/** Public-agent regressions for the concrete retry, clarification and table review findings. */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import type { Bot } from 'gramio';
import type { ChatMessage } from '../../database/types';
import {
  database,
  ExpenseBotAgent,
  makeCtx,
  makeMockBot,
  makeTextResult,
  mockAiStreamRound,
  mockExecuteTool,
  mockGetBackoffDelay,
  mockIsRetryableError,
  mockToolCallRound,
  mockToolCallsRound,
  resetAgentMocks,
} from './agent-test-harness';
import { executeBatchItems } from './batch';

beforeEach(() => {
  resetAgentMocks();
  mockAiStreamRound.mockReset();
  mockExecuteTool.mockReset();
  setSystemTime(new Date('2026-11-15T12:00:00Z'));
  database.exec("UPDATE groups SET default_currency = 'RSD' WHERE id = 1");
});
afterEach(() => setSystemTime());

function providerFailure(): void {
  mockIsRetryableError.mockReturnValue(true);
  mockGetBackoffDelay.mockReturnValue(0);
  mockAiStreamRound.mockImplementationOnce(async () => {
    throw Object.assign(new Error('Temporary provider failure'), { status: 503 });
  });
}
function answerWith(text: string | (() => string)): void {
  mockAiStreamRound.mockImplementation(async (_options, callbacks) => {
    const answer = typeof text === 'string' ? text : text();
    callbacks.onTextDelta?.(answer);
    return makeTextResult(answer);
  });
}
async function ask(text: string, history: ChatMessage[] = []) {
  const bot = makeMockBot();
  const answer = await new ExpenseBotAgent('key', makeCtx({ isMention: true })).run(
    text,
    history,
    bot as unknown as Bot,
  );
  const visible = [...bot.api.sendMessage.mock.calls, ...bot.api.editMessageText.mock.calls]
    .map((args) => (args as unknown as [{ text: string }])[0].text)
    .join('\n');
  return { answer, visible };
}
const coffee = { amount: 150, currency: 'RSD', category: 'Coffee' };
function installWrites() {
  const receipts: string[] = [];
  mockExecuteTool.mockImplementation(async () => {
    const receipt = `Expense added: 150.00 RSD in Coffee on 2026-11-15. ID: ${701 + receipts.length}`;
    receipts.push(receipt);
    return { success: true, output: receipt };
  });
  return receipts;
}

describe('write recovery has occurrence-aware attempt boundaries', () => {
  test('two identical requested expenses after an initial provider failure remain two writes', async () => {
    const receipts = installWrites();
    providerFailure();
    mockToolCallRound('add_expense', JSON.stringify({ items: [coffee, coffee] }));
    answerWith(() => receipts.join('\n'));

    const result = await ask('Запиши кофе 150 RSD и ещё кофе 150 RSD.');
    expect(receipts).toHaveLength(2);
    expect(mockExecuteTool).toHaveBeenCalledTimes(2);
    expect(result.answer).toContain('ID: 701');
    expect(result.answer).toContain('ID: 702');
  });

  test('recovery preserves the receipt and explicitly reports an indistinguishable remaining creation', async () => {
    const receipts = installWrites();
    mockToolCallRound('add_expense', JSON.stringify(coffee));
    providerFailure();
    mockToolCallRound('add_expense', JSON.stringify({ items: [coffee] }));
    answerWith(() => receipts.join('\n'));

    const result = await ask('Запиши кофе 150 RSD и ещё кофе 150 RSD.');
    expect(receipts).toHaveLength(1);
    expect(mockExecuteTool).toHaveBeenCalledTimes(1);
    expect(result.answer).toContain('ID: 701');
    expect(result.answer).toContain('Дополнительный расход не сохранён');
  });

  test('a confirmed no-change failure can be retried instead of replaying the error forever', async () => {
    const receipts = installWrites();
    mockExecuteTool.mockImplementationOnce(async () => ({
      success: false,
      error: 'Temporary validation failure; nothing changed.',
      dataChanged: false,
    }));
    mockToolCallRound('add_expense', JSON.stringify(coffee));
    providerFailure();
    mockToolCallRound('add_expense', JSON.stringify(coffee));
    answerWith(() => receipts.join('\n'));

    const result = await ask('Запиши кофе 150 RSD.');
    expect(receipts).toHaveLength(1);
    expect(mockExecuteTool).toHaveBeenCalledTimes(2);
    expect(result.answer).toContain('ID: 701');
    expect(result.answer).not.toContain('Temporary validation failure');
  });
});

test('currency clarification can use the amount from the immediately preceding user request', async () => {
  const receipt = 'Expense added: 1900.00 RSD in Delivery on 2026-11-15. ID: 704';
  mockExecuteTool.mockResolvedValue({ success: true, output: receipt });
  mockToolCallRound('add_expense', '{"amount":1900,"currency":"RSD","category":"Delivery"}');
  answerWith(receipt);
  const shared = {
    group_id: 1,
    user_id: 10,
    message_thread_id: null,
    created_at: '2026-11-15 12:00:00',
  };
  const history: ChatMessage[] = [
    { ...shared, id: 1, role: 'user', content: 'Запиши доставку 1900.' },
    { ...shared, id: 2, role: 'assistant', content: 'Уточни: 1900 RSD или EUR?' },
  ];

  const result = await ask('RSD', history);
  expect(mockExecuteTool.mock.calls.filter(([name]) => name === 'add_expense')).toHaveLength(1);
  expect(mockExecuteTool.mock.calls.filter(([name]) => name === 'calculate')).toHaveLength(0);
  expect(result.answer).toContain('ID: 704');
});

describe('tables preserve the source meaning of every numeric cell', () => {
  const budget =
    'Budgets for 2026-11 (day 15/30):\nFood: 1900.00 RSD/3000.00 RSD (63%) [OK] | remaining: 1100.00 RSD';
  const table = {
    title: 'Бюджеты за 2026-11',
    markdown:
      '| Категория | Потрачено | Лимит | Остаток |\n|---|---|---|---|\n| Food | 1900.00 RSD | 3000.00 RSD | 1100.00 RSD |',
  };

  test('a table of copied scoped amounts is actually rendered', async () => {
    mockExecuteTool.mockImplementation(async (name) => ({
      success: true,
      dataChanged: false,
      output: name === 'get_budgets' ? budget : 'Table will be sent.',
    }));
    mockToolCallsRound([
      ['get_budgets', '{"month":"2026-11"}'],
      ['render_table', JSON.stringify(table)],
    ]);
    answerWith('Готово.');

    const result = await ask('Покажи бюджеты за ноябрь таблицей.');
    expect(mockExecuteTool.mock.calls.filter(([name]) => name === 'render_table')).toHaveLength(1);
    expect(result.answer).toBe('Готово.');
    expect(result.visible).not.toContain('Not run: the table');
  });

  test('a copied number under the wrong monetary column is still withheld before rendering', async () => {
    mockExecuteTool.mockImplementation(async () => ({
      success: true,
      output: budget,
      dataChanged: false,
    }));
    mockToolCallsRound([
      ['get_budgets', '{"month":"2026-11"}'],
      [
        'render_table',
        JSON.stringify({
          ...table,
          markdown: table.markdown.replace('3000.00 RSD', '1900.00 RSD'),
        }),
      ],
    ]);
    answerWith('Готово.');

    await ask('Покажи бюджеты за ноябрь таблицей.');
    expect(mockExecuteTool.mock.calls.filter(([name]) => name === 'render_table')).toHaveLength(0);
  });
});

test.each([
  false,
  true,
])('a partially successful batch retries only the unfinished occurrence (provider retry=%s)', async (retryProvider) => {
  const requests = [coffee, { amount: 200, currency: 'RSD', category: 'Taxi' }];
  const savedCategories: string[] = [];
  const receipts: string[] = [];
  let taxiAttempts = 0;
  const saveOne = async (input: Record<string, unknown>) => {
    if (input['category'] === 'Taxi' && taxiAttempts++ === 0) {
      return { success: false, error: 'Temporary no-change failure.', dataChanged: false };
    }
    savedCategories.push(String(input['category']));
    const receipt = `Expense added: ${Number(input['amount']).toFixed(2)} RSD in ${input['category']} on 2026-11-15. ID: ${701 + receipts.length}`;
    receipts.push(receipt);
    return { success: true, output: receipt };
  };
  mockExecuteTool.mockImplementation(async (_name, raw) => {
    const input = raw as Record<string, unknown>;
    return Array.isArray(input['items'])
      ? executeBatchItems(input['items'] as Record<string, unknown>[], 'add_expense', saveOne)
      : saveOne(input);
  });
  mockToolCallRound('add_expense', JSON.stringify({ items: requests }));
  if (retryProvider) providerFailure();
  mockToolCallRound('add_expense', JSON.stringify({ items: requests }));
  answerWith(() => receipts.join('\n'));
  const result = await ask('Запиши кофе 150 RSD и такси 200 RSD.');
  expect(savedCategories).toEqual(['Coffee', 'Taxi']);
  expect(result.answer).toContain('ID: 701');
  expect(result.answer).toContain('ID: 702');
  expect(result.answer).not.toContain('Temporary no-change failure');
});

test('an unknown single write cannot be repackaged as a batch in the same provider attempt', async () => {
  let executions = 0;
  const saveOne = async () => {
    executions++;
    return executions === 1
      ? { success: false, error: 'Write response lost; outcome unknown.' }
      : { success: true, output: 'Expense added: 150.00 RSD in Coffee on 2026-11-15. ID: 701' };
  };
  mockExecuteTool.mockImplementation(async (_name, raw) => {
    const input = raw as Record<string, unknown>;
    return Array.isArray(input['items'])
      ? executeBatchItems(input['items'], 'add_expense', saveOne)
      : saveOne();
  });
  mockToolCallRound('add_expense', JSON.stringify(coffee));
  mockToolCallRound('add_expense', JSON.stringify({ items: [coffee] }));
  answerWith('Исход операции неизвестен.');
  const result = await ask('Запиши кофе 150 RSD.');
  expect(executions).toBe(1);
  expect(result.answer).toContain('не подтверждён');
});

test('an unrelated failed batch does not consume a second intentional identical purchase', async () => {
  const savedCategories: string[] = [];
  const receipts: string[] = [];
  const saveOne = async (input: Record<string, unknown>) => {
    if (input['category'] === 'Taxi')
      return { success: false, error: 'Taxi not saved.', dataChanged: false };
    savedCategories.push(String(input['category']));
    const receipt = `Expense added: 150.00 RSD in Coffee on 2026-11-15. ID: ${701 + receipts.length}`;
    receipts.push(receipt);
    return { success: true, output: receipt };
  };
  mockExecuteTool.mockImplementation(async (_name, raw) => {
    const input = raw as Record<string, unknown>;
    return Array.isArray(input['items'])
      ? executeBatchItems(input['items'] as Record<string, unknown>[], 'add_expense', saveOne)
      : saveOne(input);
  });
  mockToolCallRound('add_expense', JSON.stringify(coffee));
  mockToolCallRound('add_expense', '{"items":[{"category":"Taxi","amount":200,"currency":"RSD"}]}');
  mockToolCallRound('add_expense', JSON.stringify(coffee));
  answerWith(() => receipts.join('\n'));
  const result = await ask('Запиши кофе 150 RSD, такси 200 RSD и ещё кофе 150 RSD.');
  expect(savedCategories).toEqual(['Coffee', 'Coffee']);
  expect(result.answer).toContain('ID: 701');
  expect(result.answer).toContain('ID: 702');
  expect(result.answer).toContain('Taxi not saved');
});

test('a primitive batch deletion retains the same identity when retried as a single call', async () => {
  const deletions: number[] = [];
  const remove = async (id: number) => {
    deletions.push(id);
    return { success: true, output: `Expense ${id} deleted (2026-11-15 | Coffee | 150 RSD).` };
  };
  mockExecuteTool.mockImplementation(async (_name, raw) => {
    const input = raw as Record<string, unknown>;
    return Array.isArray(input['expense_id'])
      ? executeBatchItems(input['expense_id'] as number[], 'delete_expense', remove)
      : remove(input['expense_id'] as number);
  });
  mockToolCallRound('delete_expense', '{"expense_id":[701]}');
  providerFailure();
  mockToolCallRound('delete_expense', '{"expense_id":701}');
  answerWith('Готово.');
  await ask('Удали расход ID 701.');
  expect(deletions).toEqual([701]);
});
