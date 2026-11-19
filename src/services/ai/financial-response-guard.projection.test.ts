/** Real expense reports use the exact source shape qualified for semantic classification. */
import { beforeEach, expect, mock, test } from 'bun:test';
import { makeExpense } from '../../test-utils/fixtures';
import { createMockLogger } from '../../test-utils/mocks/logger';
import { FinancialEvidence } from './financial-evidence';
import { FinancialExecutionTrace } from './financial-execution-trace';

const log = createMockLogger();
mock.module('../../utils/logger.ts', () => ({ createLogger: () => log, logger: log }));
const { ctx, executeTool, mockExpenses, resetAllMocks } = await import(
  './tool-executor.test-support'
);
const { guardFinancialAnswer } = await import('./financial-response-guard');

beforeEach(() => {
  resetAllMocks();
  log.warn.mockClear();
  log.error.mockClear();
});

test.each([
  1, 40,
])('projects %s actual expense rows without dropping deterministic facts', async (count) => {
  mockExpenses.findByDateRange.mockReturnValue(
    Array.from({ length: count }, (_, index) =>
      makeExpense({
        id: 900 + index,
        date: '2026-11-15',
        category: 'Food',
        amount: 10,
        eur_amount: 10,
        comment: `Synthetic expense ${index + 1}`,
      }),
    ),
  );
  const input = JSON.stringify({ period: '2026-11' });
  const result = await executeTool('get_expenses', JSON.parse(input), ctx);
  expect(result.success).toBe(true);
  expect(result.financialFacts?.length).toBeGreaterThan(count * 2);
  const userMessage = 'Покажи расходы за 2026-11.';
  const evidence = new FinancialEvidence(userMessage, 'EUR');
  const executionTrace = new FinancialExecutionTrace();
  evidence.record('get_expenses', input, result);
  executionTrace.record('get_expenses', input, result, 'executed');
  expect(executionTrace.snapshot().complete).toBe(true);
  const response = `Итого за 2026-11: ${(count * 10).toFixed(2)} EUR.`;
  expect(evidence.checkResponse(response)).toMatchObject({
    approved: true,
    financial: true,
    ambiguous: true,
  });
  const before = JSON.stringify(evidence.current());
  const fetchFn = Object.assign(
    mock(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response(
          JSON.stringify({
            model: 'typesafe-ai/jev-1.14.0',
            answers: [
              'manual_calculation',
              'unsupported_numeric_claim',
              'unsupported_explanation',
            ].map((name) => ({ name, type: 'predicate', probability: 0.001 })),
          }),
        ),
    ),
    { preconnect: fetch.preconnect },
  );
  const repair = mock(async () => 'unused');
  const answer = await guardFinancialAnswer({
    userMessage,
    response,
    evidence,
    executionTrace,
    repair,
    classifier: { apiKey: 'synthetic-key', fetchFn },
  });
  expect(answer).toBe(response);
  expect(repair).not.toHaveBeenCalled();
  expect(fetchFn).toHaveBeenCalledTimes(1);
  const init = fetchFn.mock.calls[0]?.[1];
  const sent = JSON.parse(String(init?.body));
  expect(sent.input.length).toBeLessThanOrEqual(24_000);
  const state = JSON.parse(sent.input);
  expect(state.evidence).toEqual([
    { name: 'get_expenses', input, output: result.output, success: true },
  ]);
  expect(JSON.stringify(evidence.current())).toBe(before);
  expect(log.warn).not.toHaveBeenCalled();
  expect(log.error).not.toHaveBeenCalled();
});
