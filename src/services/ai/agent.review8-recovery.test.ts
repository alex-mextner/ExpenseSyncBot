/** Review8 regressions: actual recovery writes and receipts, managed execution only. */
import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import type { Bot } from 'gramio';
import { BudgetRepository } from '../../database/repositories/budget.repository';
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
  resetAgentMocks,
} from './agent-test-harness';
import { executeBatchItems } from './batch';
import type { ToolResult } from './types';

const coffee = { amount: 150, currency: 'RSD', category: 'Coffee', date: '2026-11-15' };
const taxi = { amount: 200, currency: 'RSD', category: 'Taxi', date: '2026-11-15' };
let receipts: string[];

beforeEach(() => {
  resetAgentMocks();
  mockAiStreamRound.mockReset();
  mockExecuteTool.mockReset();
  setSystemTime(new Date('2026-11-15T12:00:00Z'));
  database.exec('DELETE FROM expenses WHERE group_id = 1');
  database.exec('DELETE FROM budgets WHERE group_id = 1');
  database.exec('INSERT OR IGNORE INTO users (id, telegram_id, group_id) VALUES (10, 99110, 1)');
  database.exec("UPDATE groups SET default_currency = 'RSD' WHERE id = 1");
  receipts = [];
  mockIsRetryableError.mockReturnValue(true);
  mockGetBackoffDelay.mockReturnValue(0);
});
afterEach(() => setSystemTime());

function providerFailure() {
  mockAiStreamRound.mockImplementationOnce(async () => {
    throw Object.assign(new Error('Synthetic provider unavailable'), { status: 503 });
  });
}
function answerWithReceipts() {
  mockAiStreamRound.mockImplementation(async (_options, callbacks) => {
    const text = receipts.join('\n\n');
    callbacks.onTextDelta?.(text);
    return makeTextResult(text);
  });
}
async function run(request: string) {
  return new ExpenseBotAgent('key', makeCtx({ isMention: true })).run(
    request,
    [],
    makeMockBot() as unknown as Bot,
  );
}

test.each([
  'corrected',
  'reordered',
  'flattened',
] as const)('a partial-batch continuation cannot duplicate a saved occurrence (%s)', async (shape) => {
  const save = async (input: Record<string, unknown>): Promise<ToolResult> => {
    if (!input['category']) {
      return {
        success: false,
        error: 'category is required',
        operationNotRun: true,
        dataChanged: false,
      };
    }
    const row = database.expenses.create({
      group_id: 1,
      user_id: 10,
      date: String(input['date']),
      category: String(input['category']),
      amount: Number(input['amount']),
      currency: 'RSD',
      eur_amount: 1.28,
      comment: '',
    });
    const output = `Expense added: ${row.amount.toFixed(2)} RSD in ${row.category} on ${row.date}. ID: ${row.id}`;
    receipts.push(output);
    return { success: true, output };
  };
  mockExecuteTool.mockImplementation(async (_name, raw) => {
    const input = raw as Record<string, unknown>;
    return Array.isArray(input['items'])
      ? executeBatchItems(input['items'] as Record<string, unknown>[], 'add_expense', save)
      : save(input);
  });
  mockToolCallRound('add_expense', JSON.stringify({ items: [coffee, { ...taxi, category: '' }] }));
  mockToolCallRound(
    'add_expense',
    JSON.stringify(
      shape === 'flattened'
        ? coffee
        : { items: shape === 'reordered' ? [taxi, coffee] : [coffee, taxi] },
    ),
  );
  answerWithReceipts();

  const response = await run('Запиши Coffee 150 RSD и Taxi 200 RSD.');

  const rows = database.expenses.findByGroupId(1);
  expect(rows.map((row) => row.category)).toEqual(['Coffee']);
  expect(mockExecuteTool).toHaveBeenCalledTimes(1);
  expect(response).toContain(receipts[0] || 'missing receipt');
  expect(response).toContain('Not run:');
});

test.each([
  'after_first',
  'after_second',
  'after_replay',
] as const)('a recovered setter receipt cannot replace a later requested restoration (%s)', async (failureAt) => {
  const budgets = new BudgetRepository(database.getDb());
  const writes: number[] = [];
  mockExecuteTool.mockImplementation(async (_name, raw) => {
    const input = raw as { amount: number; category: string; month: string };
    budgets.setBudget({
      group_id: 1,
      category: input.category,
      month: input.month,
      limit_amount: input.amount,
      currency: 'RSD',
    });
    writes.push(input.amount);
    const output = `Budget set: ${input.category} = ${input.amount}.00 RSD for ${input.month}`;
    receipts.push(output);
    return { success: true, output };
  });
  const setBudget = (amount: number) =>
    mockToolCallRound(
      'set_budget',
      JSON.stringify({ amount, category: 'Food', month: '2026-11', currency: 'RSD' }),
    );
  setBudget(100);
  if (failureAt !== 'after_second') providerFailure();
  if (failureAt === 'after_replay') setBudget(100);
  setBudget(200);
  if (failureAt === 'after_second') providerFailure();
  setBudget(100);
  answerWithReceipts();

  await run('Установи бюджет Food на ноябрь 100 RSD, затем 200 RSD, затем верни 100 RSD.');

  expect(writes).toEqual([100, 200, 100]);
  expect(database.budgets.getAllBudgetsForMonth(1, '2026-11')).toHaveLength(1);
  expect(database.budgets.getAllBudgetsForMonth(1, '2026-11')[0]?.limit_amount).toBe(100);
});

test('an initial provider failure does not lose the partial parent plan during child recovery', async () => {
  let savedCalls = 0;
  const save = async (input: Record<string, unknown>): Promise<ToolResult> => {
    if (!input['category']) {
      return {
        success: false,
        error: 'category is required',
        operationNotRun: true,
        dataChanged: false,
      };
    }
    savedCalls++;
    const row = database.expenses.create({
      group_id: 1,
      user_id: 10,
      date: String(input['date']),
      category: String(input['category']),
      amount: Number(input['amount']),
      currency: 'RSD',
      eur_amount: 1.28,
      comment: '',
    });
    const output = `Expense added: ${row.amount.toFixed(2)} RSD in ${row.category} on ${row.date}. ID: ${row.id}`;
    receipts.push(output);
    return { success: true, output };
  };
  mockExecuteTool.mockImplementation(async (_name, raw) => {
    const input = raw as Record<string, unknown>;
    return Array.isArray(input['items'])
      ? executeBatchItems(input['items'] as Record<string, unknown>[], 'add_expense', save)
      : save(input);
  });
  const items = [coffee, { ...taxi, category: '' }];
  providerFailure();
  mockToolCallRound('add_expense', JSON.stringify({ items }));
  mockToolCallRound('add_expense', JSON.stringify({ items }));
  answerWithReceipts();

  const response = await run('Запиши Coffee 150 RSD и Taxi 200 RSD.');

  expect(savedCalls).toBe(1);
  expect(database.expenses.findByGroupId(1).map((row) => row.category)).toEqual(['Coffee']);
  expect(response).toContain(receipts[0] || 'missing receipt');
  expect(response).toContain('category is required');
});
