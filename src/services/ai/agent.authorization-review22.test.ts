/** Recovery keeps the executed target and temporal defaults across real local state changes. */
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
  mockToolCallRound,
  resetAgentMocks,
} from './agent-test-harness';
import { executeBatchItems } from './batch';
import type { ToolResult } from './types';

const { getBudgetManager } = await import('../budget-manager');
const originalMode = env.AI_TOOL_SCHEMA_MODE;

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
  ['changed source', true, true, false, false, false],
  ['changed revision despite false sync result', true, false, false, false, false],
  ['unknown sync', false, undefined, false, false, false],
  ['changed source in batch', true, true, false, true, false],
  ['unchanged source control', false, false, false, false, true],
  ['explicit user amount control', true, true, true, false, true],
] as const)('monetary authority survives pre-sync: %s', async (_label, mutate, changed, direct, batch, allowed) => {
  const saved = database.expenses.create({
    group_id: 1,
    user_id: 10,
    date: '2026-11-15',
    category: 'Food',
    amount: 100,
    currency: 'RSD',
    comment: 'source purchase',
    eur_amount: 1,
  });
  const receipts: string[] = [];
  const writes: string[] = [];
  const save = async (raw: unknown): Promise<ToolResult> => {
    const item = budgetInput(raw);
    await getBudgetManager().set({ groupId: 1, ...item, month: '2026-11' });
    writes.push(item.category);
    const output =
      'Budget set: ' + item.category + ' = ' + item.amount.toFixed(2) + ' RSD for 2026-11';
    receipts.push(output);
    return { success: true, output };
  };
  mockExecuteTool.mockImplementation(
    async (
      name,
      raw,
      _ctx,
      authorize?: (syncedDataChanged: boolean | undefined) => string | null,
    ) => {
      if (name === 'get_expenses') {
        const current = database.expenses.findById(saved.id);
        if (!current) throw new Error('Missing owned source record');
        const row =
          '[id:' +
          saved.id +
          '] 2026-11-15 | Food | ' +
          current.amount.toFixed(2) +
          ' RSD | source purchase';
        return {
          success: true,
          dataChanged: false,
          output: row,
          financialFacts: [
            {
              value: current.amount.toFixed(2),
              currency: 'RSD',
              role: 'record',
              categories: ['Food'],
              periods: ['2026-11'],
              row,
              recordId: saved.id,
              recordDate: '2026-11-15',
            },
          ],
        } satisfies ToolResult;
      }
      if (name !== 'set_budget') throw new Error('Unexpected source-authority tool');
      await Promise.resolve();
      if (mutate) database.exec('UPDATE expenses SET amount = 200 WHERE id = ' + saved.id);
      // The raw-dispatcher suite requires this guard. Omission retains baseline RED behavior here.
      const error = authorize?.(changed);
      if (error)
        return {
          success: false,
          error,
          operationNotRun: true,
          ...(changed === undefined ? {} : { dataChanged: changed }),
        };
      if (!raw || typeof raw !== 'object') throw new Error('Unexpected monetary input');
      return 'items' in raw && Array.isArray(raw.items)
        ? executeBatchItems(raw.items, 'set_budget', save)
        : save(raw);
    },
  );
  if (!direct) mockToolCallRound('get_expenses', '{"period":"2026-11"}');
  const item = { category: 'Food', amount: 100, currency: 'RSD', month: '2026-11' };
  mockToolCallRound(
    'set_budget',
    JSON.stringify(batch ? { items: [item, { ...item, category: 'Taxi' }] } : item),
  );
  const answer = await finish(
    direct
      ? 'Установи бюджет Food 100 RSD за 2026-11.'
      : 'Скопируй сумму из записи ID ' +
          saved.id +
          ' в бюджет Food' +
          (batch ? ' и Taxi' : '') +
          ' за 2026-11.',
    () => receipts.join('\n\n') || 'Не удалось подтвердить запись бюджета.',
  );
  expect(writes).toEqual(allowed ? ['Food'] : []);
  expect(
    database.budgets.findByGroupCategoryMonth(1, 'Food', '2026-11')?.limit_amount ?? null,
  ).toBe(allowed ? 100 : null);
  expect(database.budgets.findByGroupCategoryMonth(1, 'Taxi', '2026-11')).toBeNull();
  expect(database.expenses.findById(saved.id)?.amount).toBe(mutate ? 200 : 100);
  if (allowed) expect(answer).toContain('Budget set: Food = 100.00 RSD for 2026-11');
  else {
    expect(answer).toContain('Операция не выполнена');
    expect(answer).not.toContain('Budget set:');
  }
});
