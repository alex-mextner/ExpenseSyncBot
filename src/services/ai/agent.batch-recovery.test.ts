import { afterEach, beforeEach, expect, mock, setSystemTime, test } from 'bun:test';
import type { Bot } from 'gramio';
import { executeBatchItems } from './batch';
import type { ToolResult } from './types';

const revisionError = new Error('Synthetic post-write revision failure');
let pendingRevisionError = false;
mock.module('./financial-revision', () => ({
  financialRevisionReader: () => () => {
    if (pendingRevisionError) {
      pendingRevisionError = false;
      throw revisionError;
    }
    return '0:0';
  },
}));
const {
  database,
  ExpenseBotAgent,
  makeCtx,
  makeMockBot,
  makeTextResult,
  mockAiStreamRound,
  mockClassifyAiError,
  mockExecuteTool,
  mockIsRetryableError,
  mockToolCallRound,
  resetAgentMocks,
} = await import('./agent-test-harness');

beforeEach(() => {
  resetAgentMocks();
  mockAiStreamRound.mockReset();
  mockClassifyAiError.mockReturnValue(null);
  pendingRevisionError = false;
  setSystemTime(new Date('2026-11-19T12:00:00Z'));
  database.exec('DELETE FROM expenses WHERE group_id = 1');
  database.exec('INSERT OR IGNORE INTO users (id, telegram_id, group_id) VALUES (10, 99110, 1)');
});
afterEach(() => setSystemTime());

function expenseInput(value: unknown) {
  if (
    !value ||
    typeof value !== 'object' ||
    !('amount' in value) ||
    typeof value.amount !== 'number' ||
    !('category' in value) ||
    typeof value.category !== 'string' ||
    !('currency' in value) ||
    value.currency !== 'RSD'
  ) {
    throw new Error('Expected synthetic expense input');
  }
  return { amount: value.amount, category: value.category };
}

function answerWithReceipts(receipts: readonly string[]) {
  mockAiStreamRound.mockImplementation(async (_options, callbacks) => {
    const text = receipts.join('\n\n');
    callbacks.onTextDelta?.(text);
    return makeTextResult(text);
  });
}

test('a split child post-write fault stops following writes and cannot become a duplicate retry', async () => {
  const coffee = { amount: 150, currency: 'RSD', category: 'Coffee' };
  const taxi = { amount: 200, currency: 'RSD', category: 'Taxi' };
  const train = { amount: 300, currency: 'RSD', category: 'Train' };
  const attempts = new Map<string, number>();
  const receipts: string[] = [];
  const saveOne = async (raw: unknown): Promise<ToolResult> => {
    const input = expenseInput(raw);
    const count = (attempts.get(input.category) ?? 0) + 1;
    attempts.set(input.category, count);
    if (input.category !== 'Coffee' && count === 1) {
      return {
        success: false,
        dataChanged: false,
        error: `Known no-change failure for ${input.category}`,
      };
    }
    const row = database.expenses.create({
      amount: input.amount,
      currency: 'RSD',
      category: input.category,
      date: '2026-11-19',
      group_id: 1,
      user_id: 10,
      comment: '',
      eur_amount: 1.28,
    });
    const output = `Expense added: ${row.amount}.00 RSD in ${row.category} on ${row.date}. ID: ${row.id}`;
    receipts.push(output);
    if (input.category === 'Taxi' && count === 2) pendingRevisionError = true;
    return { success: true, output, dataChanged: true };
  };
  mockExecuteTool.mockImplementation(async (name, raw) => {
    if (name !== 'add_expense') throw new Error('Unexpected synthetic tool');
    return raw && typeof raw === 'object' && 'items' in raw && Array.isArray(raw.items)
      ? executeBatchItems(raw.items, name, saveOne)
      : saveOne(raw);
  });
  const batch = JSON.stringify({ items: [coffee, taxi, train] });
  mockToolCallRound('add_expense', batch);
  mockToolCallRound('add_expense', batch);
  mockToolCallRound('add_expense', JSON.stringify(taxi));
  answerWithReceipts(receipts);
  const agent = new ExpenseBotAgent('synthetic-key', makeCtx({ isMention: true }));
  const answer = await agent.run(
    'Запиши Coffee 150 RSD, Taxi 200 RSD и Train 300 RSD.',
    [],
    makeMockBot() as unknown as Bot,
  );
  expect(
    database.expenses
      .findByGroupId(1, -1)
      .map((row) => row.category)
      .sort(),
  ).toEqual(['Coffee', 'Taxi']);
  expect(Object.fromEntries(attempts)).toEqual({ Coffee: 1, Taxi: 2, Train: 1 });
  expect(mockAiStreamRound).toHaveBeenCalledTimes(2);
  expect(mockExecuteTool).toHaveBeenCalledTimes(2);
  expect(agent.getRunOutcome()).toBe('error');
  for (const receipt of receipts) expect(answer).toContain(receipt);
  expect(answer).toContain('Ответ не завершён из-за ошибки');
  expect(answer).not.toContain('Исход операции не подтверждён');
});

test.each([
  'flat',
  'nested',
] as const)('%s primitive-ID arrays preserve the normal executor contract during recovery', async (shape) => {
  const rows = [150, 200, 300].map((amount) =>
    database.expenses.create({
      amount,
      currency: 'RSD',
      category: 'Synthetic',
      date: '2026-11-19',
      group_id: 1,
      user_id: 10,
      comment: '',
      eur_amount: 1.28,
    }),
  );
  const [first, second, third] = rows;
  if (!first || !second || !third) throw new Error('Expected three owned synthetic rows');
  const receipts: string[] = [];
  const deleted: number[] = [];
  const deleteOne = async (id: unknown): Promise<ToolResult> => {
    if (typeof id !== 'number') {
      return {
        success: false,
        error: 'Expected one scalar expense ID',
        operationNotRun: true,
        dataChanged: false,
      };
    }
    const result = database
      .getDb()
      .query('DELETE FROM expenses WHERE id = ? AND group_id = ?')
      .run(id, 1);
    if (result.changes !== 1)
      return { success: false, error: 'No matching expense', dataChanged: false };
    deleted.push(id);
    const output = `Expense deleted. ID: ${id}`;
    receipts.push(output);
    return { success: true, output, dataChanged: true };
  };
  mockExecuteTool.mockImplementation(async (name, raw) => {
    if (name !== 'delete_expense' || !raw || typeof raw !== 'object' || !('expense_id' in raw)) {
      throw new Error('Expected synthetic deletion input');
    }
    return Array.isArray(raw.expense_id)
      ? executeBatchItems(raw.expense_id, name, deleteOne)
      : deleteOne(raw.expense_id);
  });
  const providerError = new Error('Synthetic provider interruption');
  mockIsRetryableError.mockImplementation((error) => error === providerError);
  mockToolCallRound('delete_expense', JSON.stringify({ expense_id: first.id }));
  mockAiStreamRound.mockImplementationOnce(async () => {
    throw providerError;
  });
  const nextIds = shape === 'nested' ? [[second.id, third.id]] : [second.id, third.id];
  mockToolCallRound('delete_expense', JSON.stringify({ expense_id: nextIds }));
  answerWithReceipts(receipts);
  const answer = await new ExpenseBotAgent('synthetic-key', makeCtx({ isMention: true })).run(
    `Удали расходы с ID ${first.id}, ${second.id}, ${third.id}.`,
    [],
    makeMockBot() as unknown as Bot,
  );
  const remaining = database.expenses
    .findByGroupId(1, -1)
    .map((row) => row.id)
    .sort((a, b) => a - b);
  expect({ deleted, remaining }).toEqual(
    shape === 'nested'
      ? { deleted: [first.id], remaining: [second.id, third.id] }
      : { deleted: [first.id, second.id, third.id], remaining: [] },
  );
  for (const receipt of receipts) expect(answer).toContain(receipt);
});
