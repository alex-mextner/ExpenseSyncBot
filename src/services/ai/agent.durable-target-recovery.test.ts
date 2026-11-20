import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import type { Bot } from 'gramio';
import {
  database,
  ExpenseBotAgent,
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

beforeEach(() => {
  resetAgentMocks();
  mockAiStreamRound.mockReset();
  mockExecuteTool.mockReset();
  setSystemTime(new Date(2026, 10, 19, 12));
  database.exec('DELETE FROM expenses WHERE group_id = 1');
  database.exec('INSERT OR IGNORE INTO users (id, telegram_id, group_id) VALUES (10, 99110, 1)');
  database.exec("UPDATE groups SET default_currency = 'RSD' WHERE id = 1");
});
afterEach(() => setSystemTime());

test.each([
  'string-to-number-batch',
  'number-to-string-batch',
  'ignored-field-batch',
  'exact-batch-control',
  'equivalent-leaf-control',
  'different-target-control',
] as const)('unknown durable deletion cannot be repeated through %s', async (shape) => {
  const rows = [0, 1].map(() =>
    database.expenses.create({
      group_id: 1,
      user_id: 10,
      date: '2026-11-19',
      category: 'Synthetic',
      amount: 150,
      currency: 'RSD',
      eur_amount: 1.28,
      comment: 'identical remote match',
    }),
  );
  const [first, second] = rows;
  if (!first || !second) throw new Error('Expected two owned synthetic expenses');
  // A Sheet delete can remove a matching row while its acknowledgement is lost.
  // The preserved DB row still resolves by either numeric or string SQLite ID.
  const remoteRows = rows.map((row) => row.id);
  const deleteAttempts: number[] = [];
  const deleteOne = async (id: unknown): Promise<ToolResult> => {
    if (typeof id !== 'number' && typeof id !== 'string')
      throw new Error('Expected a scalar synthetic ID');
    const row = database
      .getDb()
      .query<{ id: number }, [number | string]>(
        'SELECT id FROM expenses WHERE id = ? AND group_id = 1',
      )
      .get(id);
    if (!row)
      return {
        success: false,
        error: 'Missing owned expense',
        operationNotRun: true,
        dataChanged: false,
      };
    deleteAttempts.push(row.id);
    remoteRows.shift();
    if (deleteAttempts.length === 1) {
      return { success: false, error: 'Synthetic ambiguous Sheet deletion: acknowledgement lost' };
    }
    database.expenses.delete(row.id);
    return {
      success: true,
      output: `Expense ${row.id} deleted (2026-11-19 | Synthetic | 150 RSD).`,
      dataChanged: true,
    };
  };
  mockExecuteTool.mockImplementation(async (name, raw) => {
    if (name !== 'delete_expense' || !raw || typeof raw !== 'object' || !('expense_id' in raw))
      throw new Error('Expected synthetic delete input');
    return Array.isArray(raw.expense_id)
      ? executeBatchItems(raw.expense_id, name, deleteOne)
      : deleteOne(raw.expense_id);
  });
  const firstId =
    shape === 'string-to-number-batch' || shape === 'equivalent-leaf-control'
      ? String(first.id)
      : first.id;
  const nextId =
    shape === 'different-target-control'
      ? second.id
      : shape === 'number-to-string-batch'
        ? String(first.id)
        : first.id;
  mockToolCallRound('delete_expense', JSON.stringify({ expense_id: firstId }));
  mockToolCallRound(
    'delete_expense',
    JSON.stringify({
      expense_id: shape === 'equivalent-leaf-control' ? nextId : [nextId],
      ...(shape === 'ignored-field-batch' ? { reason: 'synthetic retry' } : {}),
    }),
  );
  mockAiStreamRound.mockImplementation(async (_options, callbacks) => {
    const text = 'Не удалось подтвердить удаление.';
    callbacks.onTextDelta?.(text);
    return makeTextResult(text);
  });

  const answer = await new ExpenseBotAgent('synthetic-key', makeCtx({ isMention: true })).run(
    `Удали расходы с ID ${first.id} и ${second.id}.`,
    [],
    makeMockBot() as unknown as Bot,
  );

  const distinct = shape === 'different-target-control';
  expect(deleteAttempts).toEqual(distinct ? [first.id, second.id] : [first.id]);
  expect(remoteRows).toEqual(distinct ? [] : [second.id]);
  expect(
    database.expenses
      .findByGroupId(1, -1)
      .map((row) => row.id)
      .sort((a, b) => a - b),
  ).toEqual(distinct ? [first.id] : [first.id, second.id]);
  expect(answer).toContain('Исход операции не подтверждён');
});
