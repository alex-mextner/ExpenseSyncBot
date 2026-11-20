/** Confirmed writes and unresolved attempts must not acquire contradictory terminal status. */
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

const expense = 'Expense added: 150.00 RSD in Coffee on 2026-11-15. ID: 801';
const deleted = 'Expense 801 deleted (2026-11-15 | Coffee | 150 RSD).';
const budget = 'Budget set: Food - 100 RSD/month.';

beforeEach(() => {
  resetAgentMocks();
  mockAiStreamRound.mockReset();
  logMock.error.mockClear();
  database.exec("UPDATE groups SET default_currency = 'RSD' WHERE id = 1");
  mockExecuteTool.mockImplementation(async (name): Promise<ToolResult> => {
    if (name === 'add_expense') return { success: true, output: expense };
    if (name === 'delete_expense') return { success: true, output: deleted };
    if (name === 'set_budget') return { success: true, output: budget };
    throw new Error(`Unexpected status fixture tool: ${name}`);
  });
});

async function answer(request: string, candidate: string) {
  // Script the permitted repair too; a rejection must not exhaust a provider mock.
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
  'Расход не сохранён.',
  'Операция не выполнена.',
  'Исход операции неизвестен.',
])('a confirmed expense cannot be followed by a contrary status: %s', async (candidate) => {
  mockToolCallRound('add_expense', '{"category":"Coffee","amount":150,"currency":"RSD"}');
  const response = await answer('Запиши Coffee 150 RSD.', candidate);
  expect(mockExecuteTool.mock.calls.map(([name]) => name)).toEqual(['add_expense']);
  expect(response.result).toContain(expense);
  expect(response.result).not.toContain(candidate);
  expect(response.messages.some((message) => message.includes(candidate))).toBe(false);
});

test('a confirmed deletion cannot be called not deleted', async () => {
  const candidate = 'Расход не удалён.';
  mockToolCallRound('delete_expense', '{"expense_id":801}');
  const response = await answer('Удали расход ID 801.', candidate);
  expect(mockExecuteTool.mock.calls.map(([name]) => name)).toEqual(['delete_expense']);
  expect(response.result).toContain(deleted);
  expect(response.result).not.toContain(candidate);
  expect(response.messages.some((message) => message.includes(candidate))).toBe(false);
});

test('a confirmed budget cannot be called not saved', async () => {
  const candidate = 'Бюджет не сохранён.';
  mockToolCallRound('set_budget', '{"category":"Food","amount":100,"currency":"RSD"}');
  const response = await answer('Поставь бюджет Food 100 RSD.', candidate);
  expect(mockExecuteTool.mock.calls.map(([name]) => name)).toEqual(['set_budget']);
  expect(response.result).toContain(budget);
  expect(response.result).not.toContain(candidate);
  expect(response.messages.some((message) => message.includes(candidate))).toBe(false);
});

test('a known failed write retains its truthful failure', async () => {
  mockExecuteTool.mockResolvedValue({
    success: false,
    dataChanged: false,
    error: 'Storage rejected the expense.',
  });
  mockToolCallRound('add_expense', '{"category":"Coffee","amount":150,"currency":"RSD"}');
  const response = await answer('Запиши Coffee 150 RSD.', 'Расход не сохранён.');
  expect(mockExecuteTool).toHaveBeenCalledTimes(1);
  expect(response.result).toContain('Операция не выполнена');
  expect(response.result).toContain('Storage rejected the expense.');
  expect(response.result).not.toContain(expense);
});

test('an unknown write outcome remains explicitly unconfirmed', async () => {
  mockExecuteTool.mockResolvedValue({ success: false, error: 'Write outcome unavailable.' });
  mockToolCallRound('add_expense', '{"category":"Coffee","amount":150,"currency":"RSD"}');
  const response = await answer('Запиши Coffee 150 RSD.', 'Исход операции неизвестен.');
  expect(mockExecuteTool).toHaveBeenCalledTimes(1);
  expect(response.result).toContain('Исход операции не подтверждён');
  expect(response.result).toContain('Write outcome unavailable.');
  expect(response.result).not.toContain(expense);
});

test('a partial result keeps both the confirmed receipt and the actual failed operation', async () => {
  mockExecuteTool.mockImplementation(
    async (_name, input): Promise<ToolResult> =>
      (input as Record<string, unknown>)['category'] === 'Coffee'
        ? { success: true, output: expense }
        : { success: false, dataChanged: false, error: 'Write rejected for Taxi.' },
  );
  mockToolCallRound('add_expense', '{"category":"Coffee","amount":150,"currency":"RSD"}');
  mockToolCallRound('add_expense', '{"category":"Taxi","amount":200,"currency":"RSD"}');
  const response = await answer('Запиши Coffee 150 RSD и Taxi 200 RSD.', 'Расход не сохранён.');
  expect(mockExecuteTool).toHaveBeenCalledTimes(2);
  expect(response.result).toContain(expense);
  expect(response.result).toContain('Операция не выполнена (add_expense; категория: Taxi)');
  expect(response.result).toContain('Write rejected for Taxi.');
});

test('an unrelated budget receipt does not refute an expense not saved', async () => {
  mockToolCallRound('set_budget', '{"category":"Food","amount":100,"currency":"RSD"}');
  const candidate = 'Расход не сохранён.';
  const response = await answer('Поставь бюджет Food 100 RSD; расход не записывай.', candidate);
  expect(mockExecuteTool.mock.calls.map(([name]) => name)).toEqual(['set_budget']);
  expect(response.result).toContain(budget);
  expect(response.result).toContain(candidate);
});
