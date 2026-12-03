/** Completion acknowledges the requested operation, not an unrelated successful tool. */
import { beforeEach, expect, test } from 'bun:test';
import type { Bot } from 'gramio';
import {
  database,
  ExpenseBotAgent,
  logMock,
  makeCtx,
  makeMockBot,
  makeTextResult,
  mockAiStreamRound,
  mockExecuteTool,
  mockToolCallRound,
  resetAgentMocks,
} from './agent-test-harness';
import type { ToolResult } from './types';

const row = '[id:701] 2026-11-15 | Coffee | 150.00 RSD';
const table = {
  title: 'Expenses',
  markdown:
    '| ID | Date | Category | Amount |\n| --- | --- | --- | --- |\n| 701 | 2026-11-15 | Coffee | 150.00 RSD |',
};
const categoryOutput = 'Category "Coffee" created.';
const tableOutput = 'Table will be sent.';
const deleted = 'Expense 701 deleted (2026-11-15 | Coffee | 150 RSD).';

beforeEach(() => {
  resetAgentMocks();
  mockAiStreamRound.mockReset();
  logMock.error.mockClear();
  database.exec("UPDATE groups SET default_currency = 'RSD' WHERE id = 1");
  mockExecuteTool.mockImplementation(async (name): Promise<ToolResult> => {
    if (name === 'get_expenses') return { success: true, dataChanged: false, output: row };
    if (name === 'render_table') return { success: true, dataChanged: false, output: tableOutput };
    if (name === 'manage_category') return { success: true, output: categoryOutput };
    if (name === 'update_group_setting')
      return { success: true, output: 'Default currency updated.' };
    if (name === 'delete_expense') return { success: true, output: deleted };
    throw new Error(`Unexpected tool in completion fixture: ${name}`);
  });
});

function queueTable() {
  mockToolCallRound('get_expenses', '{"period":"2026-11"}');
  mockToolCallRound('render_table', JSON.stringify(table));
}

async function answer(request: string, candidate: string) {
  // A deterministic rejection can request one repair; keep that path scripted without hiding errors.
  mockAiStreamRound.mockImplementation(async (_options, callbacks) => {
    callbacks.onTextDelta?.(candidate);
    return makeTextResult(candidate);
  });
  const bot = makeMockBot();
  const result = await new ExpenseBotAgent('synthetic-key', makeCtx({ isMention: true })).run(
    request,
    [],
    bot as unknown as Bot,
  );
  const messages = [...bot.api.sendMessage.mock.calls, ...bot.api.editMessageText.mock.calls].map(
    (call) => (call as unknown as [{ text: string }])[0].text,
  );
  expect(logMock.error).not.toHaveBeenCalled();
  return { result, messages };
}

test.each([
  'Готово.',
  'Ок.',
])('a displayed row cannot acknowledge a requested deletion: %s', async (candidate) => {
  queueTable();
  const response = await answer('Удали расход ID 701.', candidate);
  expect(mockExecuteTool.mock.calls.map(([name]) => name)).toEqual([
    'get_expenses',
    'render_table',
  ]);
  expect(response.result).not.toBe(candidate);
  expect(response.messages.some((message) => message.includes(candidate))).toBe(false);
  expect(response.result).toContain(row);
});

test.each([
  'Готово.',
  'Ок.',
])('category creation alone cannot acknowledge the requested expense: %s', async (candidate) => {
  mockToolCallRound('manage_category', '{"action":"create","name":"Coffee"}');
  const response = await answer('Создай категорию Coffee и запиши туда 300 RSD.', candidate);
  expect(mockExecuteTool.mock.calls.map(([name]) => name)).toEqual(['manage_category']);
  expect(response.result).not.toBe(candidate);
  expect(response.messages.some((message) => message.includes(candidate))).toBe(false);
  expect(response.result).toContain(categoryOutput);
});

test('a completed table request retains its display acknowledgment', async () => {
  queueTable();
  const response = await answer('Покажи таблицу расходов.', 'Готово.');
  expect(mockExecuteTool.mock.calls.map(([name]) => name)).toEqual([
    'get_expenses',
    'render_table',
  ]);
  expect(response.result).toBe('Готово.');
});

test('a completed category request retains its own acknowledgment', async () => {
  mockToolCallRound('manage_category', '{"action":"create","name":"Coffee"}');
  expect((await answer('Создай категорию Coffee.', 'Ок.')).result).toBe('Ок.');
  expect(mockExecuteTool).toHaveBeenCalledTimes(1);
});

test('a completed setting request retains its own acknowledgment', async () => {
  mockToolCallRound('update_group_setting', '{"setting":"default_currency","value":"RSD"}');
  expect((await answer('Установи валюту группы RSD.', 'Готово.')).result).toBe('Готово.');
  expect(mockExecuteTool).toHaveBeenCalledTimes(1);
});

test('a matching deletion still delivers its actual receipt', async () => {
  mockToolCallRound('delete_expense', '{"expense_id":701}');
  const response = await answer('Удали расход ID 701.', 'Готово.');
  expect(mockExecuteTool.mock.calls.map(([name]) => name)).toEqual(['delete_expense']);
  expect(response.result).toContain(deleted);
});

const budgetOutput = 'Budgets for 2026-11:\nFood: 10.00 EUR/100.00 EUR (10%) [OK]';

test.each([
  'Поставь бюджет на Food 100 EUR.',
  'Создай бюджет на Food 100 EUR.',
  'Отключи бюджет на Food.',
  'Обнули бюджет на Food.',
  'Внеси расход Food 100 EUR.',
])('a read alone cannot acknowledge an explicit write verb: %s', async (request) => {
  mockExecuteTool.mockResolvedValue({ success: true, output: budgetOutput, dataChanged: false });
  mockToolCallRound('get_budgets', '{}');
  const response = await answer(request, 'Хорошо.');
  expect(mockExecuteTool.mock.calls.map(([name]) => name)).toEqual(['get_budgets']);
  expect(response.result).not.toBe('Хорошо.');
  expect(response.messages.some((message) => message.includes('Хорошо.'))).toBe(false);
  expect(response.result).toContain(budgetOutput);
});

test.each([
  ['Как у меня дела с бюджетом на еду?', 'Например, бюджет на еду почти исчерпан.'],
  ['How much did I spend on coffee?', 'Example: you spent more on coffee than on food.'],
  ['Как удалить бюджет?', 'Например, я удалил бюджет на кофе.'],
  ['Как записать расход?', 'Пример: «200 RSD кофе» — так ты потратил вчера.'],
] as const)('a help prefix cannot hide a financial assertion: %s', async (request, candidate) => {
  mockExecuteTool.mockResolvedValue({ success: true, output: budgetOutput, dataChanged: false });
  mockToolCallRound('get_budgets', '{}');
  const response = await answer(request, candidate);
  expect(mockExecuteTool).toHaveBeenCalledTimes(1);
  expect(response.result).not.toContain(candidate);
  expect(response.messages.some((message) => message.includes(candidate))).toBe(false);
  expect(response.result).toContain(budgetOutput);
});

test.each([
  'пятьдесят',
  'шестьдесят',
  'семьдесят',
  'восемьдесят',
  'девяносто',
  'полтора',
  'полтысячи',
  'полсотни',
  'полмиллиона',
  'миллиард',
])('category discovery cannot authorize a money amount written as %s', async (amount) => {
  const source = 'Categories: Food, Coffee';
  mockExecuteTool.mockResolvedValue({ success: true, output: source, dataChanged: false });
  mockToolCallRound('get_categories', '{}');
  const candidate = `Категории: Еда, Кофе. Вчера на кофе ушло ${amount} евро.`;
  const response = await answer('Какие у меня категории?', candidate);
  expect(mockExecuteTool).toHaveBeenCalledTimes(1);
  expect(response.result).not.toContain(amount);
  expect(response.messages.some((message) => message.includes(candidate))).toBe(false);
  expect(response.result).toContain(source);
});

test.each([
  ['Как пользоваться ботом?', '1. Напиши расход.\n2. Выбери валюту.'],
  ['Как записать расход?', 'Пример: «200 RSD кофе»'],
] as const)('a complete instruction or literal input template remains usable: %s', async (request, candidate) => {
  const response = await answer(request, candidate);
  expect(response.result).toBe(candidate);
  expect(mockExecuteTool).not.toHaveBeenCalled();
});

test('a verb-less compound request cannot claim completion after only its expense deletion', async () => {
  mockToolCallRound('delete_expense', '{"expense_id":701}');
  const response = await answer('Удали расход ID 701 и бюджет Food.', 'Ок.');
  expect(mockExecuteTool.mock.calls.map(([name]) => name)).toEqual(['delete_expense']);
  expect(response.result).toContain(deleted);
  expect(response.result).not.toContain('Ок.');
  expect(response.messages.some((message) => message.includes('Ок.'))).toBe(false);
});
