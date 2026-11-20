/** Recovery must expose completed rounds and preserve distinct requested occurrences. */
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
  mockToolCallsRound,
  resetAgentMocks,
} from './agent-test-harness';

const coffee = { amount: 150, currency: 'RSD', category: 'Coffee', date: '2026-11-15' };
const taxi = { amount: 200, currency: 'RSD', category: 'Taxi', date: '2026-11-15' };
let receipts: string[];

beforeEach(() => {
  resetAgentMocks();
  mockAiStreamRound.mockReset();
  database.exec('DELETE FROM expenses WHERE group_id = 1');
  database.exec('INSERT OR IGNORE INTO users (id, telegram_id, group_id) VALUES (10, 99110, 1)');
  receipts = [];
  mockIsRetryableError.mockReturnValue(true);
  mockGetBackoffDelay.mockReturnValue(0);
});

function save(input = coffee) {
  const row = database.expenses.create({
    ...input,
    currency: 'RSD',
    group_id: 1,
    user_id: 10,
    comment: '',
    eur_amount: 1.28,
  });
  const output = `Expense added: ${input.amount}.00 RSD in ${input.category} on ${input.date}. ID: ${row.id}`;
  receipts.push(output);
  return { success: true, output };
}
function call(input: Record<string, unknown>) {
  const args = JSON.stringify(input);
  const base = makeToolCallResult('add_expense');
  return {
    ...base,
    toolCalls: [{ id: 'retry', name: 'add_expense', arguments: args }],
    assistantMessage: {
      role: 'assistant' as const,
      content: null,
      tool_calls: [
        {
          id: 'retry',
          type: 'function' as const,
          function: { name: 'add_expense', arguments: args },
        },
      ],
    },
  };
}
function finalAnswers() {
  mockAiStreamRound.mockImplementation(async (_options, callbacks) => {
    const text = receipts.join('\n\n');
    callbacks.onTextDelta?.(text);
    return makeTextResult(text);
  });
}
function modelToolMessages(): string[] {
  return mockAiStreamRound.mock.calls.flatMap(([options]) =>
    options.messages.flatMap((message) =>
      message.role === 'tool' && typeof message.content === 'string' ? [message.content] : [],
    ),
  );
}
function providerFailure() {
  mockAiStreamRound.mockImplementationOnce(async () => {
    throw Object.assign(new Error('Provider unavailable'), { status: 503 });
  });
}
const run = (request: string) =>
  new ExpenseBotAgent('key', makeCtx({ isMention: true })).run(
    request,
    [],
    makeMockBot() as unknown as Bot,
  );

test('a completed receipt remains visible after provider retry so a reworded call is unnecessary', async () => {
  mockExecuteTool.mockImplementation(async () => save());
  mockToolCallRound('add_expense', JSON.stringify({ ...coffee, comment: 'coffee' }));
  providerFailure();
  let sawReceipt = false;
  mockAiStreamRound.mockImplementationOnce(async (options, callbacks) => {
    sawReceipt = options.messages.some(
      (message) =>
        message.role === 'tool' &&
        typeof message.content === 'string' &&
        message.content.includes(receipts[0] || 'unavailable'),
    );
    if (!sawReceipt) return call({ ...coffee, comment: 'Coffee' });
    callbacks.onTextDelta?.(receipts[0] || '');
    return makeTextResult(receipts[0] || '');
  });
  finalAnswers();
  await run('Запиши кофе 150 RSD.');
  expect(sawReceipt).toBe(true);
  expect(database.expenses.findByGroupId(1)).toHaveLength(1);
  expect(mockExecuteTool.mock.calls).toHaveLength(1);
});

test('an indistinguishable new creation after recovery is reported as partial without another write', async () => {
  mockExecuteTool.mockImplementation(async () => save());
  mockToolCallRound('add_expense', JSON.stringify(coffee));
  providerFailure();
  mockToolCallRound('add_expense', JSON.stringify(coffee));
  finalAnswers();
  const result = await run('Запиши два одинаковых кофе по 150 RSD.');
  expect(database.expenses.findByGroupId(1)).toHaveLength(1);
  expect(mockExecuteTool.mock.calls).toHaveLength(1);
  expect(result).toContain('Дополнительный расход не сохранён');
  const refusal = modelToolMessages().find((message) =>
    message.includes('this expense creation is ambiguous after provider recovery'),
  );
  expect(refusal).toBeDefined();
  expect(refusal).not.toContain('This exact call was already made');
  for (const receipt of receipts) expect(result).toContain(receipt);
});

test('only the interrupted round replays a completed occurrence after a later tool throws', async () => {
  let reads = 0;
  mockExecuteTool.mockImplementation(async (name) => {
    if (name === 'add_expense') return save();
    if (++reads === 1) throw Object.assign(new Error('Provider unavailable'), { status: 503 });
    return { success: true, output: 'Coffee' };
  });
  mockToolCallsRound([
    ['add_expense', JSON.stringify(coffee)],
    ['get_categories', '{}'],
  ]);
  mockToolCallsRound([
    ['add_expense', JSON.stringify(coffee)],
    ['get_categories', '{}'],
  ]);
  finalAnswers();
  const result = await run('Запиши кофе 150 RSD и покажи категории.');
  expect(database.expenses.findByGroupId(1)).toHaveLength(1);
  expect(mockExecuteTool.mock.calls.filter(([name]) => name === 'add_expense')).toHaveLength(1);
  expect(reads).toBe(2);
  expect(result).toContain(receipts[0] || 'unavailable');
  expect(
    modelToolMessages().some(
      (message) =>
        message.includes('This exact call was already made') &&
        message.includes(receipts[0] || 'unavailable'),
    ),
  ).toBe(true);
});

test('an indistinguishable new identical purchase after a partial batch is explicitly left incomplete', async () => {
  mockExecuteTool.mockImplementation(async (_name, raw) => {
    const input = raw as { items?: unknown[] };
    if (input.items) {
      return {
        success: true,
        output: 'One saved; one refused.',
        items: [
          { input: coffee, result: save() },
          {
            input: taxi,
            result: {
              success: false,
              operationNotRun: true,
              dataChanged: false,
              error: 'Taxi unavailable.',
            },
          },
        ],
      };
    }
    return save();
  });
  mockToolCallRound('add_expense', JSON.stringify({ items: [coffee, taxi] }));
  mockToolCallRound('add_expense', JSON.stringify(coffee));
  finalAnswers();
  const result = await run('Запиши кофе 150 RSD, такси 200 RSD и ещё кофе 150 RSD.');
  // Without a source occurrence id this new creation is indistinguishable from a retry of Coffee.
  expect(database.expenses.findByGroupId(1)).toHaveLength(1);
  expect(mockExecuteTool.mock.calls).toHaveLength(1);
  expect(result).toContain('Taxi unavailable');
  expect(result).toContain('Not run: a partial expense batch');
  for (const receipt of receipts) expect(result).toContain(receipt);
});

test('resending the same partial batch still reuses only its already saved sibling', async () => {
  mockExecuteTool.mockImplementation(async (_name, raw) => {
    const input = raw as typeof coffee & { items?: unknown[] };
    if (input.items) {
      return {
        success: true,
        output: 'One saved; one refused.',
        items: [
          { input: coffee, result: save() },
          {
            input: taxi,
            result: {
              success: false,
              operationNotRun: true,
              dataChanged: false,
              error: 'Taxi unavailable.',
            },
          },
        ],
      };
    }
    return save(input);
  });
  mockToolCallRound('add_expense', JSON.stringify({ items: [coffee, taxi] }));
  mockToolCallRound('add_expense', JSON.stringify({ items: [coffee, taxi] }));
  finalAnswers();
  const result = await run('Запиши кофе 150 RSD и такси 200 RSD.');
  expect(database.expenses.findByGroupId(1)).toHaveLength(2);
  expect(mockExecuteTool.mock.calls).toHaveLength(2);
  expect(result).not.toContain('Taxi unavailable');
  for (const receipt of receipts) expect(result).toContain(receipt);
});

test.each([
  [{ ...coffee, comment: 'Coffee' }],
  [{ ...coffee, category: 'Taxi' }],
  [{ items: [{ ...coffee, comment: 'Coffee' }] }],
])('an unknown expense cannot be reworded into another recorder invocation: %j', async (changed) => {
  mockExecuteTool.mockResolvedValue({ success: false, error: 'Recorder response was lost' });
  mockToolCallRound('add_expense', JSON.stringify({ ...coffee, comment: 'coffee' }));
  providerFailure();
  mockToolCallRound('add_expense', JSON.stringify(changed));
  mockStreamReturn(['Не удалось подтвердить запись.']);
  const result = await run('Запиши кофе 150 RSD.');
  expect(mockExecuteTool.mock.calls).toHaveLength(1);
  expect(result).toContain('Исход операции не подтверждён');
  const refusal = modelToolMessages().find((message) =>
    message.includes('an earlier expense outcome is unknown'),
  );
  expect(refusal).toBeDefined();
  expect(refusal).not.toContain('This exact call was already made');
});

test('a refused table can recover to the complete source text without an unresolved-write warning', async () => {
  const source = 'ID: 702 | 2026-11-14 | Coffee | 150.00 RSD';
  mockExecuteTool.mockResolvedValue({ success: true, output: source, dataChanged: false });
  mockToolCallRound('get_expenses', '{}');
  mockToolCallRound(
    'render_table',
    JSON.stringify({
      title: 'Расходы за ноябрь',
      columns: ['Details'],
      rows: [['Coffee']],
    }),
  );
  mockStreamReturn([source]);
  const result = await run('Покажи расходы за ноябрь.');
  expect(mockExecuteTool.mock.calls.filter(([name]) => name === 'render_table')).toHaveLength(0);
  expect(result).toBe(source);
  expect(result).not.toContain('Операция не выполнена');
});
