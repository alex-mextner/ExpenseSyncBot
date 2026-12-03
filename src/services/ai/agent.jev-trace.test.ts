/** Integration regressions for actual agent execution order sent to the semantic guard. */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { Bot } from 'gramio';
import type { FinancialResponseInput } from './financial-response-classifier';

const classify = mock(async (_input: FinancialResponseInput) => ({
  status: 'unavailable' as const,
  reason: 'mocked-policy-pending',
}));
mock.module('./financial-response-classifier', () => ({ classifyFinancialResponse: classify }));
const {
  ExpenseBotAgent,
  logMock,
  makeCtx,
  makeMockBot,
  mockExecuteTool,
  mockStreamReturn,
  mockToolCallRound,
  mockToolCallsRound,
  resetAgentMocks,
} = await import('./agent-test-harness');

const saved = 'Expense added: 120.00 RSD in groceries. ID: 121';
const args = '{"amount":120,"currency":"RSD","category":"groceries"}';
const calculation = '{"expression":"40 RSD * 3","target_currency":"RSD"}';

beforeEach(() => {
  resetAgentMocks();
  classify.mockClear();
  mockExecuteTool.mockReset();
  mockExecuteTool.mockImplementation(async (name) => ({
    success: true,
    output: name === 'calculate' ? '120.00 RSD' : saved,
  }));
});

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
    const input = await run('Запиши продукты: три покупки по 40 RSD.');
    expect(mockExecuteTool.mock.calls.map(([name]) => name)).toEqual(['calculate', 'add_expense']);
    expect(input.executionTraceComplete).toBe(true);
    expect(
      input.executionTrace.map(({ name, execution, success }) => [name, execution, success]),
    ).toEqual([
      ['add_expense', 'blocked', false],
      ['calculate', 'executed', true],
      ['add_expense', 'executed', true],
    ]);
    expect(input.evidence.map(({ name }) => name)).toEqual(['add_expense']);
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
