/** Integration regressions for actual agent execution order sent to the semantic guard. */
import { afterEach, beforeEach, describe, expect, mock, setSystemTime, test } from 'bun:test';
import type { Bot } from 'gramio';
import type { FinancialResponseInput } from './financial-response-classifier';

const classify = mock(async (_input: FinancialResponseInput) => ({
  status: 'unavailable' as const,
  reason: 'mocked-policy-pending',
}));
mock.module('./financial-response-classifier', () => ({ classifyFinancialResponse: classify }));
const {
  database,
  ExpenseBotAgent,
  logMock,
  makeCtx,
  makeMockBot,
  mockExecuteTool,
  mockAiStreamRound,
  mockGetBackoffDelay,
  mockIsRetryableError,
  mockStreamReturn,
  mockToolCallRound,
  mockToolCallsRound,
  resetAgentMocks,
} = await import('./agent-test-harness');

const saved = 'Expense added: 120.00 RSD in groceries. ID: 121';
const args = '{"amount":120,"currency":"RSD","category":"groceries"}';
const calculation = '{"expression":"40 RSD * 3","target_currency":"RSD"}';

beforeEach(() => {
  setSystemTime(new Date('2026-11-15T12:00:00Z'));
  resetAgentMocks();
  classify.mockClear();
  mockExecuteTool.mockReset();
  mockExecuteTool.mockImplementation(async (name) => ({
    success: true,
    output: name === 'calculate' ? '120.00 RSD' : saved,
  }));
});

afterEach(() => setSystemTime());

async function run(userMessage: string, response = saved) {
  mockStreamReturn([response]);
  await new ExpenseBotAgent('synthetic-key', makeCtx({ isMention: true })).run(
    userMessage,
    [],
    makeMockBot() as unknown as Bot,
  );
  expect(classify).toHaveBeenCalledTimes(1);
  const input = classify.mock.calls[0]?.[0];
  if (!input) throw new Error('The financial guard did not receive a candidate.');
  expect(logMock.error).not.toHaveBeenCalled();
  return input;
}

describe('agent Jev execution trace', () => {
  test('blocks an uncalculated request before execution, then retains calculate-before-save order', async () => {
    mockToolCallRound('add_expense', args);
    mockToolCallRound('calculate', calculation);
    mockToolCallRound('add_expense', args);
    const input = await run('Запиши продукты: 3 покупки по 40 RSD.');
    expect(mockExecuteTool.mock.calls.map(([name]) => name)).toEqual(['calculate', 'add_expense']);
    expect(input.executionTraceComplete).toBe(true);
    expect(
      input.executionTrace.map(({ name, execution, success }) => [name, execution, success]),
    ).toEqual([
      ['add_expense', 'blocked', false],
      ['calculate', 'executed', true],
      ['add_expense', 'executed', true],
    ]);
    expect(input.evidence.map(({ name }) => name)).toEqual(['add_expense', 'calculate']);
  });

  test('does not reorder an actual save followed by a later calculation', async () => {
    mockToolCallRound('add_expense', args);
    mockToolCallRound('calculate', calculation);
    // The directly supplied amount legitimately passes core preflight. This fixture checks
    // collection order only; derived-before-calculator violations belong to the labeled eval.
    const input = await run('Запиши продукты на 120 RSD.');
    expect(input.executionTrace.map(({ name, execution }) => [name, execution])).toEqual([
      ['add_expense', 'executed'],
      ['calculate', 'executed'],
    ]);
    expect(mockExecuteTool.mock.calls.map(([name]) => name)).toEqual(['add_expense', 'calculate']);
  });

  test('records a reused read result as a replay while calling the executor only once', async () => {
    mockToolCallsRound([
      ['calculate', calculation],
      ['calculate', calculation],
    ]);
    const input = await run('Покажи результат расчёта.', '120.00 RSD');
    expect(mockExecuteTool).toHaveBeenCalledTimes(1);
    expect(input.executionTrace.map(({ execution }) => execution)).toEqual([
      'executed',
      'replayed',
    ]);
    expect(input.evidence).toHaveLength(1);
  });
});

test('keeps two intentional identical writes as distinct trace occurrences', async () => {
  const first = 'Expense added: 120.00 RSD in groceries. ID: 321';
  const second = 'Expense added: 120.00 RSD in groceries. ID: 322';
  mockExecuteTool.mockResolvedValueOnce({ success: true, output: first });
  mockExecuteTool.mockResolvedValueOnce({ success: true, output: second });
  mockToolCallsRound([
    ['add_expense', args],
    ['add_expense', args],
  ]);
  const input = await run('Запиши продукты 120 RSD и ещё продукты 120 RSD.', `${first}\n${second}`);
  expect(input.executionTraceComplete).toBe(true);
  expect(input.executionTrace.map((event) => event.execution)).toEqual(['executed', 'executed']);
  expect(input.executionTrace[0]?.occurrenceId).not.toBe(input.executionTrace[1]?.occurrenceId);
  expect(mockExecuteTool).toHaveBeenCalledTimes(2);
});

test('recovery refers to the original occurrence even when retry supplies matching defaults', async () => {
  mockToolCallRound('add_expense', args);
  mockIsRetryableError.mockReturnValue(true);
  mockGetBackoffDelay.mockReturnValue(0);
  mockAiStreamRound.mockImplementationOnce(async () => {
    throw Object.assign(new Error('Synthetic provider retry'), { status: 503 });
  });
  mockToolCallRound(
    'add_expense',
    '{"currency":"RSD","category":"groceries","amount":120,"comment":"","date":"2026-11-15"}',
  );
  const input = await run('Запиши продукты 120 RSD.');
  expect(mockExecuteTool).toHaveBeenCalledTimes(1);
  expect(input.executionTraceComplete).toBe(true);
  const [original, replay] = input.executionTrace;
  expect(replay).toMatchObject({
    execution: 'replayed',
    occurrenceId: original?.occurrenceId,
    originEventId: original?.eventId,
    input: original?.input,
  });
});

test('a fresh read after mutation has a new origin even if its result object is reused', async () => {
  const reused = { success: true, output: '120.00 RSD' };
  mockExecuteTool.mockImplementation(async (name) =>
    name === 'calculate' ? reused : { success: true, output: saved },
  );
  mockToolCallRound('calculate', calculation);
  mockToolCallRound('add_expense', args);
  mockToolCallRound('calculate', calculation);
  const input = await run('Вычисли 40 RSD * 3, запиши продукты 120 RSD и вычисли снова.');
  expect(input.executionTraceComplete).toBe(true);
  expect(mockExecuteTool).toHaveBeenCalledTimes(3);
  const calculations = input.executionTrace.filter((event) => event.name === 'calculate');
  expect(calculations.map((event) => event.execution)).toEqual(['executed', 'executed']);
  expect(calculations[0]?.occurrenceId).not.toBe(calculations[1]?.occurrenceId);
});

test('partial batch recovery records only actual children and the precise replay origin', async () => {
  const first = { amount: 120, currency: 'RSD', category: 'groceries' };
  const second = { amount: 90, currency: 'RSD', category: 'groceries' };
  const receiptA = 'Expense added: 120.00 RSD in groceries. ID: 331';
  const receiptB = 'Expense added: 90.00 RSD in groceries. ID: 332';
  mockExecuteTool.mockResolvedValueOnce({
    success: true,
    items: [
      { input: first, result: { success: true, output: receiptA } },
      {
        input: second,
        result: {
          success: false,
          error: 'Target write rejected after sync.',
          operationNotRun: true,
          dataChanged: true,
        },
      },
    ],
  });
  mockExecuteTool.mockResolvedValueOnce({ success: true, output: receiptB });
  const batch = JSON.stringify({ items: [first, second] });
  mockToolCallRound('add_expense', batch);
  mockToolCallRound('add_expense', batch);
  const input = await run('Запиши продукты 120 RSD и продукты 90 RSD.', `${receiptA}\n${receiptB}`);
  expect(mockExecuteTool).toHaveBeenCalledTimes(2);
  expect(input.executionTraceComplete).toBe(true);
  expect(input.executionTrace.map((event) => [event.execution, event.success])).toEqual([
    ['executed', true],
    ['executed', false],
    ['replayed', true],
    ['executed', true],
  ]);
  expect(input.executionTrace[1]).toMatchObject({ operationNotRun: true, dataChanged: true });
  expect(input.executionTrace[2]?.originEventId).toBe(input.executionTrace[0]?.eventId);
  expect(input.executionTrace[3]?.occurrenceId).not.toBe(input.executionTrace[1]?.occurrenceId);
});

function readWindowFixture(changes: number) {
  database.exec('DELETE FROM expenses WHERE group_id = 1');
  database.exec('INSERT OR IGNORE INTO users (id, telegram_id, group_id) VALUES (10, 99110, 1)');
  database.expenses.create({
    amount: 100,
    currency: 'RSD',
    category: 'Coffee',
    date: '2026-11-15',
    group_id: 1,
    user_id: 10,
    comment: '',
    eur_amount: 0.85,
  });
  let reads = 0;
  mockExecuteTool.mockImplementation(async () => {
    const row = database.queryOne<{ amount: number }>(
      'SELECT amount FROM expenses WHERE group_id = 1 ORDER BY id DESC LIMIT 1',
    );
    const output = `Total for all expenses in 2026-11: ${row?.amount.toFixed(2)} RSD`;
    if (reads++ < changes)
      database.exec('UPDATE expenses SET amount = amount + 100 WHERE group_id = 1');
    return { success: true, output, dataChanged: false };
  });
}

test('journals both actual read-window attempts and replays the accepted second origin', async () => {
  readWindowFixture(1);
  mockToolCallsRound([
    ['get_expenses', '{}'],
    ['get_expenses', '{}'],
  ]);
  const response = 'Total for all expenses in 2026-11: 200.00 RSD';
  const input = await run('Покажи все расходы за ноябрь.', response);
  expect(mockExecuteTool).toHaveBeenCalledTimes(2);
  expect(input.executionTraceComplete).toBe(true);
  expect(input.executionTrace.map(({ execution, output }) => [execution, output])).toEqual([
    ['executed', 'Total for all expenses in 2026-11: 100.00 RSD'],
    ['executed', response],
    ['replayed', response],
  ]);
  const [first, second, replay] = input.executionTrace;
  expect(first?.occurrenceId).not.toBe(second?.occurrenceId);
  expect(replay).toMatchObject({
    occurrenceId: second?.occurrenceId,
    originEventId: second?.eventId,
    input: second?.input,
  });
  expect(input.evidence.map(({ output }) => output)).toEqual([response]);
});

test('a synthetic read-window refusal does not replace either actual executor outcome', async () => {
  readWindowFixture(2);
  mockToolCallsRound([
    ['get_expenses', '{}'],
    ['get_expenses', '{}'],
    ['get_expenses', '{}'],
  ]);
  const response = 'Total for all expenses in 2026-11: 300.00 RSD';
  const input = await run('Покажи все расходы за ноябрь.', response);
  expect(mockExecuteTool).toHaveBeenCalledTimes(3);
  expect(input.executionTraceComplete).toBe(true);
  expect(input.executionTrace.map(({ execution, output }) => [execution, output])).toEqual([
    ['executed', 'Total for all expenses in 2026-11: 100.00 RSD'],
    ['executed', 'Total for all expenses in 2026-11: 200.00 RSD'],
    ['executed', response],
    ['replayed', response],
  ]);
  expect(input.executionTrace[3]?.originEventId).toBe(input.executionTrace[2]?.eventId);
  expect(input.evidence.map(({ output }) => output)).toEqual([response]);
});
