/** Recovery keeps the executed target and temporal defaults across real local state changes. */
import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import { format } from 'date-fns';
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

function interruption(update: () => void): void {
  mockIsRetryableError.mockReturnValue(true);
  mockGetBackoffDelay.mockReturnValue(0);
  mockAiStreamRound.mockImplementationOnce(async () => {
    update();
    throw Object.assign(new Error('Synthetic provider interruption'), { status: 503 });
  });
}
function expectInterruption(): void {
  expect(logMock.warn).toHaveBeenCalledWith(
    expect.stringContaining('failed (Synthetic provider interruption), retrying in 0ms'),
  );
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
function budgetInput(raw: unknown): {
  amount: number;
  category: string;
  currency: 'RSD';
  month: string | undefined;
} {
  if (
    !raw ||
    typeof raw !== 'object' ||
    !('amount' in raw) ||
    !('category' in raw) ||
    !('currency' in raw) ||
    typeof raw.amount !== 'number' ||
    typeof raw.category !== 'string' ||
    raw.currency !== 'RSD'
  )
    throw new Error('Unexpected owned budget input');
  return {
    amount: raw.amount,
    category: raw.category,
    currency: raw.currency,
    month: 'month' in raw && typeof raw.month === 'string' ? raw.month : undefined,
  };
}

test.each([
  ['lowercase after external change', 'food', true],
  ['spaces and case after external change', ' FOOD ', true],
  ['same spelling after external change control', 'Food', true],
  ['same spelling without external change control', 'Food', false],
] as const)('setter recovery respects the normalized category: %s', async (_label, retryCategory, changed) => {
  const manager = getBudgetManager();
  const writes: string[] = [];
  const receipts: string[] = [];
  mockExecuteTool.mockImplementation(async (name, raw) => {
    expect(name).toBe('set_budget');
    const item = budgetInput(raw);
    const month = item.month || format(new Date(), 'yyyy-MM');
    await manager.set({ groupId: 1, ...item, month });
    writes.push(item.category);
    const output = 'Budget set: Food = 100.00 RSD for 2026-11';
    receipts.push(output);
    return { success: true, output };
  });
  const input = { category: 'Food', amount: 100, currency: 'RSD', month: MONTH };
  mockToolCallRound('set_budget', JSON.stringify(input));
  interruption(() => {
    if (changed)
      manager.importFromSheet({
        groupId: 1,
        category: 'Food',
        month: MONTH,
        amount: 200,
        currency: 'RSD',
      });
  });
  mockToolCallRound('set_budget', JSON.stringify({ ...input, category: retryCategory }));
  const answer = await finish(
    'Установи бюджет Food 100 RSD за 2026-11. Не повторяй запись после восстановления.',
    () => receipts.join('\n\n'),
  );
  expectInterruption();
  expect(writes).toEqual(['Food']);
  expect(database.budgets.findByGroupCategoryMonth(1, 'Food', MONTH)?.limit_amount).toBe(
    changed ? 200 : 100,
  );
  expect(answer).toContain('Budget set: Food = 100.00 RSD for 2026-11');
});

test.each([
  true,
  false,
])('a corrected missing delete ID clears its actual rejected operation: %s', async (omitFirst) => {
  const saved = database.expenses.create({
    group_id: 1,
    user_id: 10,
    date: '2026-11-15',
    category: 'Taxi',
    amount: 20,
    currency: 'RSD',
    comment: '',
    eur_amount: 1,
  });
  let deletions = 0;
  let receipt = '';
  mockExecuteTool.mockImplementation(async (name, raw) => {
    expect(name).toBe('delete_expense');
    if (!raw || typeof raw !== 'object') throw new Error('Unexpected delete input');
    const id = 'expense_id' in raw ? raw.expense_id : undefined;
    if (id === undefined)
      return {
        success: false,
        error: 'expense_id is required',
        operationNotRun: true,
        dataChanged: false,
      };
    if (id !== saved.id) throw new Error('Unexpected owned expense target');
    expect(database.expenses.findById(saved.id)?.group_id).toBe(1);
    database.expenses.delete(saved.id);
    deletions++;
    receipt = `Expense ${saved.id} deleted (2026-11-15 | Taxi | 20 RSD).`;
    return { success: true, output: receipt };
  });
  if (omitFirst) mockToolCallRound('delete_expense', '{}');
  mockToolCallRound('delete_expense', JSON.stringify({ expense_id: saved.id }));
  const answer = await finish(`Удали запись ID ${saved.id}.`, () => receipt);
  expect(deletions).toBe(1);
  expect(database.expenses.findById(saved.id)).toBeNull();
  expect(answer).toContain(receipt);
  expect(answer).not.toContain('Операция не выполнена');
  expect(answer).not.toContain('Вызов инструмента отклонён');
  expect(answer).not.toContain('expense_id is required');
  expect(logMock.warn).not.toHaveBeenCalled();
});

test.each([
  ['omitted month', false, false],
  ['omitted batch months', false, true],
  ['explicit later month control', true, false],
  ['explicit later batch months control', true, true],
] as const)('the executed budget month is frozen before the sync await: %s', async (_label, explicit, batch) => {
  setSystemTime(new Date('2026-11-30T23:59:59Z'));
  const manager = getBudgetManager();
  const month = explicit ? '2026-12' : MONTH;
  const executed: { category: string; month: string | undefined }[] = [];
  const receipts: string[] = [];
  const save = async (raw: unknown): Promise<ToolResult> => {
    const item = budgetInput(raw);
    const actualMonth = item.month || format(new Date(), 'yyyy-MM');
    executed.push({ category: item.category, month: item.month });
    await manager.set({ groupId: 1, ...item, month: actualMonth });
    const output = `Budget set: ${item.category} = ${item.amount.toFixed(2)} RSD for ${actualMonth}`;
    receipts.push(output);
    return { success: true, output };
  };
  mockExecuteTool.mockImplementation(async (name, raw) => {
    expect(name).toBe('set_budget');
    // The real executor awaits pre-sync before consuming its date/month defaults.
    await Promise.resolve();
    setSystemTime(new Date('2026-12-01T00:00:01Z'));
    if (!raw || typeof raw !== 'object') throw new Error('Unexpected budget fixture input');
    return 'items' in raw && Array.isArray(raw.items)
      ? executeBatchItems(raw.items, 'set_budget', save)
      : save(raw);
  });
  const items = [
    { category: 'Food', amount: 100, currency: 'RSD', ...(explicit ? { month } : {}) },
    ...(batch
      ? [{ category: 'Taxi', amount: 200, currency: 'RSD', ...(explicit ? { month } : {}) }]
      : []),
  ];
  const first = batch ? { items } : items[0];
  mockToolCallRound('set_budget', JSON.stringify(first));
  interruption(() => {});
  const retryItems = items.map((item) => ({ ...item, month }));
  mockToolCallRound('set_budget', JSON.stringify(batch ? { items: retryItems } : retryItems[0]));
  const answer = await finish(
    (batch ? 'Установи бюджет Food 100 RSD и Taxi 200 RSD.' : 'Установи бюджет Food 100 RSD.') +
      ' Сохрани месяц исходной операции при восстановлении.',
    () => receipts.join('\n\n'),
  );
  expectInterruption();
  expect(executed).toEqual(items.map((item) => ({ category: item.category, month })));
  expect(mockExecuteTool).toHaveBeenCalledTimes(1);
  for (const item of items) {
    expect(database.budgets.findByGroupCategoryMonth(1, item.category, month)?.limit_amount).toBe(
      item.amount,
    );
    expect(
      database.budgets.findByGroupCategoryMonth(1, item.category, explicit ? MONTH : '2026-12'),
    ).toBeNull();
    expect(answer).toContain(
      `Budget set: ${item.category} = ${item.amount.toFixed(2)} RSD for ${month}`,
    );
  }
});

test.each([
  true,
  false,
])('an awaited display tool preserves external setter revisions: %s', async (changed) => {
  const manager = getBudgetManager();
  const writes: string[] = [];
  const receipts: string[] = [];
  let tables = 0;
  mockExecuteTool.mockImplementation(async (name, raw, context) => {
    if (name === 'render_table') {
      if (
        context &&
        typeof context === 'object' &&
        'tablePublicationGuard' in context &&
        typeof context.tablePublicationGuard === 'function'
      )
        expect(context.tablePublicationGuard()).toBe(true);
      // The send was eligible at its wire boundary; the external update happens before its ack.
      await Promise.resolve();
      if (changed)
        manager.importFromSheet({
          groupId: 1,
          category: 'Food',
          month: MONTH,
          amount: 200,
          currency: 'RSD',
        });
      tables++;
      return { success: true, output: 'Таблица отправлена в чат.', dataChanged: false };
    }
    expect(name).toBe('set_budget');
    const item = budgetInput(raw);
    await manager.set({ groupId: 1, ...item, month: item.month || MONTH });
    writes.push(item.category);
    const output = 'Budget set: Food = 100.00 RSD for 2026-11';
    receipts.push(output);
    const result: ToolResult = {
      success: true,
      output,
      financialFacts: [
        {
          value: '100',
          currency: 'RSD',
          role: 'limit',
          categories: ['Food'],
          periods: [MONTH],
          row: 'Food: 100.00 RSD',
        },
      ],
    };
    return result;
  });
  const input = { category: 'Food', amount: 100, currency: 'RSD', month: MONTH };
  mockToolCallRound('set_budget', JSON.stringify(input));
  mockToolCallRound(
    'render_table',
    JSON.stringify({
      title: 'Budgets',
      markdown: '| Category | Limit RSD |\n|---|---|\n| Food | 100.00 |',
    }),
  );
  interruption(() => {});
  mockToolCallRound('set_budget', JSON.stringify(input));
  const answer = await finish(
    'Установи бюджет Food 100 RSD за 2026-11 и покажи таблицу. Не повторяй запись после восстановления.',
    () => receipts.join('\n\n'),
  );
  expectInterruption();
  expect(tables).toBe(1);
  expect(writes).toEqual(['Food']);
  expect(database.budgets.findByGroupCategoryMonth(1, 'Food', MONTH)?.limit_amount).toBe(
    changed ? 200 : 100,
  );
  if (changed) expect(answer).toContain('Операция не выполнена');
  else expect(answer).not.toContain('Операция не выполнена');
  expect(answer).toContain('Budget set: Food = 100.00 RSD for 2026-11');
});
