/** Recovery uses real batch occurrence results and real local budget target resolution. */
import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import type { Bot } from 'gramio';
import {
  database,
  ExpenseBotAgent,
  env,
  logMock,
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

const { getBudgetManager } = await import('../budget-manager');
const originalMode = env.AI_TOOL_SCHEMA_MODE;
const MONTH = '2026-11';

beforeEach(() => {
  resetAgentMocks();
  mockAiStreamRound.mockReset();
  logMock.error.mockClear();
  logMock.warn.mockClear();
  env.AI_TOOL_SCHEMA_MODE = 'full';
  setSystemTime(new Date('2026-11-15T12:00:00Z'));
  database.exec('DELETE FROM expenses WHERE group_id = 1');
  database.exec('DELETE FROM budgets WHERE group_id = 1');
  database.exec('INSERT OR IGNORE INTO users (id, telegram_id, group_id) VALUES (10, 99110, 1)');
  database.exec(
    "UPDATE groups SET default_currency = 'RSD', google_refresh_token = NULL WHERE id = 1",
  );
});
afterEach(() => {
  env.AI_TOOL_SCHEMA_MODE = originalMode;
  setSystemTime();
  expect(logMock.error).not.toHaveBeenCalled();
});

function interruptProvider(): void {
  mockIsRetryableError.mockReturnValue(true);
  mockGetBackoffDelay.mockReturnValue(0);
  mockAiStreamRound.mockImplementationOnce(async () => {
    throw Object.assign(new Error('Synthetic provider interruption'), { status: 503 });
  });
}

async function finish(request: string, response: () => string): Promise<string> {
  mockAiStreamRound.mockImplementation(async (_options, callbacks) => {
    const text = response();
    callbacks.onTextDelta?.(text);
    return makeTextResult(text);
  });
  return new ExpenseBotAgent('synthetic-key', makeCtx({ isMention: true })).run(
    request,
    [],
    makeMockBot() as unknown as Bot,
  );
}

test.each([
  ['case-only retry', 'Food', 'food', MONTH, 1],
  ['resolved category alias retry', 'Food budget', 'Food', MONTH, 1],
  ['second retry of the completed deletion', 'Food', 'food', MONTH, 2],
  ['different target control', 'Food', 'Foods', MONTH, 1],
  ['different month control', 'Food', 'Food', '2026-12', 1],
] as const)('budget recovery preserves the resolved target: %s', async (_label, firstCategory, nextCategory, nextMonth, repeats) => {
  const manager = getBudgetManager();
  for (const [category, month] of [
    ['Food', MONTH],
    ['Foods', MONTH],
    ['Food', '2026-12'],
  ]) {
    if (!category || !month) throw new Error('Missing owned budget fixture');
    manager.importFromSheet({ groupId: 1, category, month, amount: 500, currency: 'RSD' });
  }
  expect(database.budgets.findByGroupCategoryMonth(1, firstCategory, MONTH)?.category).toBe('Food');
  const removed: { category: string; month: string }[] = [];
  const receipts: string[] = [];
  mockExecuteTool.mockImplementation(async (name, raw) => {
    if (
      name !== 'delete_budget' ||
      !raw ||
      typeof raw !== 'object' ||
      !('category' in raw) ||
      typeof raw.category !== 'string' ||
      !('month' in raw) ||
      typeof raw.month !== 'string'
    )
      throw new Error('Unexpected budget fixture input');
    // The real manager performs the current fuzzy lookup and exact local deletion.
    // The group has no Sheets credentials, so this cannot dispatch a remote write.
    const result = await manager.delete({ groupId: 1, category: raw.category, month: raw.month });
    if (!result.deleted || !result.resolvedCategory) {
      return {
        success: false,
        error: 'No budget found',
        operationNotRun: true,
        dataChanged: false,
      };
    }
    const target = { category: result.resolvedCategory, month: raw.month };
    removed.push(target);
    const output = `Budget deleted for ${target.category} in ${target.month}`;
    receipts.push(output);
    return { success: true, output, deletedBudget: target };
  });
  mockToolCallRound('delete_budget', JSON.stringify({ category: firstCategory, month: MONTH }));
  interruptProvider();
  for (let index = 0; index < repeats; index++)
    mockToolCallRound(
      'delete_budget',
      JSON.stringify({ category: nextCategory, month: nextMonth }),
    );
  const answer = await finish(
    'Удали бюджет Food за 2026-11. Если отдельно запрошено, удали Foods за 2026-11 или Food за 2026-12.',
    () => receipts.join('\n\n'),
  );
  expect(logMock.warn).toHaveBeenCalledWith(
    expect.stringContaining('failed (Synthetic provider interruption), retrying in 0ms'),
  );
  expect(removed[0]).toEqual({ category: 'Food', month: MONTH });
  const distinct = nextCategory === 'Foods' || nextMonth !== MONTH;
  expect(removed).toEqual([
    { category: 'Food', month: MONTH },
    ...(distinct ? [{ category: nextCategory, month: nextMonth }] : []),
  ]);
  expect(database.budgets.getBudgetCandidatesForMonth(1, MONTH).map((row) => row.category)).toEqual(
    nextCategory === 'Foods' ? [] : ['Foods'],
  );
  expect(
    database.budgets.getBudgetCandidatesForMonth(1, '2026-12').map((row) => row.category),
  ).toEqual(nextMonth === '2026-12' ? [] : ['Food']);
  expect(answer).toContain('Budget deleted for Food in 2026-11');
  expect(mockExecuteTool).toHaveBeenCalledTimes(distinct ? 2 : 1);
});

interface ExpenseInput {
  amount: number;
  category: string;
  currency: string;
  comment?: string;
}

function expenseInput(value: unknown): ExpenseInput {
  if (
    !value ||
    typeof value !== 'object' ||
    !('amount' in value) ||
    !('category' in value) ||
    !('currency' in value) ||
    typeof value.amount !== 'number' ||
    typeof value.category !== 'string' ||
    typeof value.currency !== 'string'
  )
    throw new Error('Invalid synthetic expense input');
  return {
    amount: value.amount,
    category: value.category,
    currency: value.currency,
    ...('comment' in value && typeof value.comment === 'string' ? { comment: value.comment } : {}),
  };
}

test.each([
  'ignored retry',
  'ignored rationale',
  'exact retry control',
  'different comment control',
] as const)('partial expense batch keeps recorder occurrence identity: %s', async (shape) => {
  const coffee = { amount: 150, currency: 'RSD', category: 'Coffee' };
  const taxi = { amount: 200, currency: 'RSD', category: 'Taxi' };
  const receipts: string[] = [];
  let taxiAttempts = 0;
  const save = async (raw: unknown): Promise<ToolResult> => {
    const item = expenseInput(raw);
    if (item.category === 'Taxi' && ++taxiAttempts === 1)
      return {
        success: false,
        error: 'Synthetic pre-write refusal',
        operationNotRun: true,
        dataChanged: false,
      };
    const saved = database.expenses.create({
      group_id: 1,
      user_id: 10,
      date: '2026-11-15',
      category: item.category,
      amount: item.amount,
      currency: 'RSD',
      comment: item.comment || '',
      eur_amount: 1,
    });
    const output = `Expense added: ${item.amount.toFixed(2)} RSD in ${item.category} on 2026-11-15. ID: ${saved.id}`;
    receipts.push(output);
    return { success: true, output };
  };
  mockExecuteTool.mockImplementation(async (name, raw) => {
    if (name !== 'add_expense' || !raw || typeof raw !== 'object')
      throw new Error('Unexpected partial-batch fixture input');
    return 'items' in raw && Array.isArray(raw.items)
      ? executeBatchItems(raw.items, 'add_expense', save)
      : save(raw);
  });
  const extra =
    shape === 'ignored retry'
      ? { retry: true }
      : shape === 'ignored rationale'
        ? { rationale: 'Retry after the known pre-write refusal' }
        : shape === 'different comment control'
          ? { comment: 'separate authored purchase' }
          : {};
  mockToolCallRound('add_expense', JSON.stringify({ items: [coffee, taxi] }));
  mockToolCallRound('add_expense', JSON.stringify({ items: [{ ...coffee, ...extra }, taxi] }));
  const answer = await finish(
    'Запиши Coffee 150 RSD и Taxi 200 RSD. Отдельная Coffee 150 RSD имеет комментарий separate authored purchase.',
    () => receipts.join('\n\n'),
  );
  const rows = database.queryAll<{ category: string; amount: number; comment: string }>(
    'SELECT category, amount, comment FROM expenses WHERE group_id = 1 ORDER BY id',
  );
  expect(rows).toEqual([
    { category: 'Coffee', amount: 150, comment: '' },
    ...(shape === 'different comment control'
      ? [{ category: 'Coffee', amount: 150, comment: 'separate authored purchase' }]
      : []),
    { category: 'Taxi', amount: 200, comment: '' },
  ]);
  expect(taxiAttempts).toBe(2);
  expect(answer).toContain('150.00 RSD');
  expect(answer).toContain('200.00 RSD');
  for (const receipt of receipts) expect(answer).toContain(receipt);
});
