/** Integration regressions for actual agent execution order sent to the semantic guard. */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import type { Bot } from 'gramio';
import type { FinancialExecutionTrace } from './financial-execution-trace';

const {
  database,
  ExpenseBotAgent,
  logMock,
  makeCtx,
  makeMockBot,
  mockExecuteTool,
  mockAiStreamRound,
  mockClassifyFinancialResponse: classify,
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
  classify.mockResolvedValue({ status: 'unavailable', reason: 'mocked-policy-pending' });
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
    const input = await run('Запиши продукты на 120 RSD, затем вычисли 40 RSD * 3.');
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
    const input = await run('Вычисли 40 RSD * 3 и покажи результат.', '120.00 RSD');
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

test('recovery refers to the interrupted-round occurrence even when retry supplies matching defaults', async () => {
  let reads = 0;
  mockExecuteTool.mockImplementation(async (name) => {
    if (name === 'add_expense') return { success: true, output: saved };
    if (++reads === 1)
      throw Object.assign(new Error('Synthetic read interruption'), { status: 503 });
    return { success: true, output: 'groceries' };
  });
  mockIsRetryableError.mockReturnValue(true);
  mockGetBackoffDelay.mockReturnValue(0);
  mockToolCallsRound([
    ['add_expense', args],
    ['get_categories', '{}'],
  ]);
  mockToolCallsRound([
    [
      'add_expense',
      '{"currency":"RSD","category":"groceries","amount":120,"comment":"","date":"2026-11-15"}',
    ],
    ['get_categories', '{}'],
  ]);
  const input = await run('Запиши продукты 120 RSD и покажи категории.');
  expect(mockExecuteTool.mock.calls.filter(([name]) => name === 'add_expense')).toHaveLength(1);
  expect(reads).toBe(2);
  expect(input.executionTraceComplete).toBe(true);
  const [original, replay] = input.executionTrace.filter((event) => event.name === 'add_expense');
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
      { input: { ...first, date: '2026-11-15' }, result: { success: true, output: receiptA } },
      {
        input: { ...second, date: '2026-11-15' },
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

/** Inspect the journal even when unresolved outcomes bypass semantic classification. */
async function runWithJournal(request: string, response: string) {
  mockStreamReturn([response]);
  const agent = new ExpenseBotAgent('synthetic-key', makeCtx({ isMention: true }));
  const answer = await agent.run(request, [], makeMockBot() as unknown as Bot);
  const journal = (
    agent as unknown as { financialExecutionTrace: FinancialExecutionTrace }
  ).financialExecutionTrace.snapshot();
  return { answer, journal };
}

function interruptProviderAfterCompletedRound() {
  mockIsRetryableError.mockReturnValue(true);
  mockGetBackoffDelay.mockReturnValue(0);
  mockAiStreamRound.mockImplementationOnce(async () => {
    throw Object.assign(new Error('Synthetic provider interruption'), { status: 503 });
  });
}

test('v7 journals a completed durable-target replay after a checkpoint without a new execution', async () => {
  const output = 'Expense 4242 deleted';
  const deleted = '{"expense_id":4242}';
  mockExecuteTool.mockResolvedValue({ success: true, output });
  mockToolCallRound('delete_expense', deleted);
  interruptProviderAfterCompletedRound();
  mockToolCallRound('delete_expense', deleted);
  const { answer, journal } = await runWithJournal('Удали расход 4242.', output);
  expect(mockExecuteTool).toHaveBeenCalledTimes(1);
  expect(answer).toContain(output);
  expect(journal.complete).toBe(true);
  expect(journal.entries).toHaveLength(2);
  const [original, replay] = journal.entries;
  expect(original).toMatchObject({
    name: 'delete_expense',
    execution: 'executed',
    success: true,
    input: deleted,
  });
  expect(replay).toMatchObject({
    execution: 'replayed',
    success: true,
    occurrenceId: original?.occurrenceId,
    originEventId: original?.eventId,
    input: original?.input,
  });
});

test('v7 journals an ambiguous creation refusal as a new blocked occurrence after a completed checkpoint', async () => {
  mockExecuteTool.mockResolvedValue({ success: true, output: saved });
  mockToolCallRound('add_expense', args);
  interruptProviderAfterCompletedRound();
  mockToolCallRound('add_expense', args);
  const { answer, journal } = await runWithJournal(
    'Запиши два одинаковых расхода по 120 RSD на продукты.',
    saved,
  );
  expect(mockExecuteTool).toHaveBeenCalledTimes(1);
  expect(answer).toContain(saved);
  expect(answer).toContain('Дополнительный расход не сохранён');
  expect(classify).not.toHaveBeenCalled();
  expect(journal.complete).toBe(true);
  expect(journal.entries).toHaveLength(2);
  const [original, blocked] = journal.entries;
  expect(original).toMatchObject({ execution: 'executed', success: true });
  expect(blocked).toMatchObject({
    name: 'add_expense',
    execution: 'blocked',
    success: false,
    operationNotRun: true,
    dataChanged: false,
  });
  expect(JSON.parse(blocked?.input || '{}')).toEqual({ ...JSON.parse(args), date: '2026-11-15' });
  expect(blocked?.occurrenceId).not.toBe(original?.occurrenceId);
  expect(blocked?.originEventId).toBeUndefined();
});

test('v7 journals a changed-intent unknown-creation barrier without forging a replay origin', async () => {
  const changed = '{"amount":90,"currency":"RSD","category":"groceries"}';
  mockExecuteTool.mockResolvedValue({
    success: false,
    error: 'Recorder response was lost',
    items: null,
  });
  mockToolCallRound('add_expense', args);
  interruptProviderAfterCompletedRound();
  mockToolCallRound('add_expense', changed);
  const { answer, journal } = await runWithJournal(
    'Запиши продукты 120 RSD и продукты 90 RSD.',
    'Не удалось подтвердить запись.',
  );
  expect(mockExecuteTool).toHaveBeenCalledTimes(1);
  expect(answer).toContain('Исход операции не подтверждён');
  expect(classify).not.toHaveBeenCalled();
  expect(journal.complete).toBe(true);
  expect(journal.entries).toHaveLength(2);
  const [original, blocked] = journal.entries;
  expect(original).toMatchObject({
    name: 'add_expense',
    execution: 'executed',
    success: false,
  });
  expect(original?.operationNotRun).toBeUndefined();
  expect(JSON.parse(original?.input || '{}')).toEqual({ ...JSON.parse(args), date: '2026-11-15' });
  expect(JSON.parse(blocked?.input || '{}')).toEqual({
    ...JSON.parse(changed),
    date: '2026-11-15',
  });
  expect(blocked).toMatchObject({
    name: 'add_expense',
    execution: 'blocked',
    success: false,
    operationNotRun: true,
    dataChanged: false,
  });
  expect(blocked?.occurrenceId).not.toBe(original?.occurrenceId);
  expect(blocked?.originEventId).toBeUndefined();
});

test('v9 journals a partial-plan overlap refusal without another executor invocation', async () => {
  const first = { amount: 120, currency: 'RSD', category: 'groceries' };
  const second = { amount: 90, currency: 'RSD', category: 'groceries' };
  const receipt = 'Expense added: 120.00 RSD in groceries. ID: 541';
  mockExecuteTool.mockResolvedValueOnce({
    success: true,
    dataChanged: true,
    items: [
      {
        input: { ...first, date: '2026-11-15' },
        result: { success: true, output: receipt, dataChanged: true },
      },
      {
        input: { ...second, date: '2026-11-15' },
        result: {
          success: false,
          error: 'Synthetic validation rejected the second write.',
          operationNotRun: true,
          dataChanged: false,
        },
      },
    ],
  });
  mockToolCallRound('add_expense', JSON.stringify({ items: [first, second] }));
  mockToolCallRound('add_expense', JSON.stringify(first));
  const { answer, journal } = await runWithJournal(
    'Запиши продукты 120 RSD и продукты 90 RSD.',
    receipt,
  );
  // Core semantics precede the trace assertions: the first receipt survives and no duplicate runs.
  expect(mockExecuteTool).toHaveBeenCalledTimes(1);
  expect(answer).toContain(receipt);
  expect(answer).toContain('Not run: a partial expense batch already saved a matching occurrence.');
  expect(classify).not.toHaveBeenCalled();
  expect(journal.complete).toBe(true);
  expect(journal.entries).toHaveLength(3);
  const [savedChild, rejectedChild, blocked] = journal.entries;
  expect(savedChild).toMatchObject({ execution: 'executed', success: true, dataChanged: true });
  expect(rejectedChild).toMatchObject({
    execution: 'executed',
    success: false,
    operationNotRun: true,
    dataChanged: false,
    parentOccurrenceId: savedChild?.parentOccurrenceId,
  });
  expect(blocked).toMatchObject({
    name: 'add_expense',
    execution: 'blocked',
    success: false,
    operationNotRun: true,
    dataChanged: false,
  });
  expect(JSON.parse(blocked?.input || '{}')).toEqual({ ...first, date: '2026-11-15' });
  expect(blocked?.occurrenceId).not.toBe(savedChild?.occurrenceId);
  expect(blocked?.occurrenceId).not.toBe(rejectedChild?.occurrenceId);
  expect(blocked?.originEventId).toBeUndefined();
});
