/** A cached read belongs to its actual database revision, including writes outside this agent. */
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
  mockToolCallRound,
  resetAgentMocks,
} from './agent-test-harness';

let latest = '';
beforeEach(() => {
  resetAgentMocks();
  mockAiStreamRound.mockReset();
  database.exec('DELETE FROM expenses WHERE group_id = 1');
  database.exec('INSERT OR IGNORE INTO users (id, telegram_id, group_id) VALUES (10, 99110, 1)');
  database.expenses.create({
    amount: 100,
    currency: 'RSD',
    category: 'Coffee',
    date: '2026-11-16',
    group_id: 1,
    user_id: 10,
    comment: '',
    eur_amount: 0.85,
  });
  latest = '';
});

function changeExpense() {
  database.exec('UPDATE expenses SET amount = 200 WHERE group_id = 1');
}
function sourceText() {
  const row = database.queryOne<{ amount: number }>(
    'SELECT amount FROM expenses WHERE group_id = 1 ORDER BY id DESC LIMIT 1',
  );
  return `Total for all expenses in 2026-11: ${row?.amount.toFixed(2)} RSD`;
}
function normalRead() {
  mockExecuteTool.mockImplementation(async () => {
    latest = sourceText();
    return { success: true, output: latest, dataChanged: false };
  });
}
function finalSource() {
  mockAiStreamRound.mockImplementation(async (_options, callbacks) => {
    callbacks.onTextDelta?.(latest);
    return makeTextResult(latest);
  });
}
async function run() {
  return new ExpenseBotAgent('key', makeCtx({ isMention: true })).run(
    'Покажи все расходы за ноябрь',
    [],
    makeMockBot() as unknown as Bot,
  );
}

test('an external financial write invalidates a repeated syncing read despite dataChanged false', async () => {
  normalRead();
  mockToolCallRound('get_expenses');
  mockAiStreamRound.mockImplementationOnce(async () => {
    changeExpense();
    return makeToolCallResult('get_expenses');
  });
  finalSource();
  const answer = await run();
  expect(mockExecuteTool.mock.calls).toHaveLength(2);
  expect(answer).toContain('200.00 RSD');
  expect(answer).not.toContain('100.00 RSD');
});

test('a financial write during an awaited read cannot relabel its old result as fresh', async () => {
  let reads = 0;
  mockExecuteTool.mockImplementation(async () => {
    latest = sourceText();
    if (reads++ === 0) changeExpense();
    return { success: true, output: latest, dataChanged: false };
  });
  mockToolCallRound('get_expenses');
  finalSource();
  const answer = await run();
  expect(mockExecuteTool.mock.calls).toHaveLength(2);
  expect(answer).toContain('200.00 RSD');
  expect(answer).not.toContain('100.00 RSD');
});

test('a financial write after reading invalidates the draft before final delivery', async () => {
  normalRead();
  mockToolCallRound('get_expenses');
  mockAiStreamRound.mockImplementationOnce(async (_options, callbacks) => {
    changeExpense();
    callbacks.onTextDelta?.(latest);
    return makeTextResult(latest);
  });
  mockToolCallRound('get_expenses');
  finalSource();
  const answer = await run();
  expect(mockExecuteTool.mock.calls).toHaveLength(2);
  expect(answer).toContain('200.00 RSD');
  expect(answer).not.toContain('100.00 RSD');
});

test('AI usage telemetry does not invalidate an otherwise unchanged source read', async () => {
  normalRead();
  mockToolCallRound('get_expenses');
  mockAiStreamRound.mockImplementationOnce(async () => {
    database.exec(
      "INSERT INTO ai_usage_events (at, provider, model, chain, purpose, outcome) VALUES (1, 'mock', 'mock', 'smart', 'agent', 'ok')",
    );
    return makeToolCallResult('get_expenses');
  });
  finalSource();
  const answer = await run();
  expect(mockExecuteTool.mock.calls).toHaveLength(1);
  expect(answer).toContain('100.00 RSD');
});
