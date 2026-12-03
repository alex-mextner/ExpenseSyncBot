/** Historical receipts retain operation provenance without becoming current semantic facts. */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { createMockLogger } from '../../test-utils/mocks/logger';
import { FinancialEvidence } from './financial-evidence';
import { FinancialExecutionTrace } from './financial-execution-trace';
import type { FinancialClassification } from './financial-response-classifier';
import type { FinancialSourceFact } from './types';

const log = createMockLogger();
function approval(): FinancialClassification {
  return {
    status: 'approve',
    model: 'synthetic-classifier',
    probabilities: {
      manual_calculation: 0,
      unsupported_numeric_claim: 0,
      unsupported_explanation: 0,
    },
  };
}
const classify = mock<typeof import('./financial-response-classifier').classifyFinancialResponse>(
  async () => approval(),
);
mock.module('../../utils/logger.ts', () => ({ createLogger: () => log, logger: log }));
mock.module('./financial-response-classifier', () => ({ classifyFinancialResponse: classify }));
const { guardFinancialAnswer } = await import('./financial-response-guard');

beforeEach(() => {
  classify.mockReset();
  classify.mockImplementation(async () => approval());
  log.warn.mockClear();
  log.error.mockClear();
});
afterEach(() => expect(log.error).not.toHaveBeenCalled());

const saved = 'Budget set: Food = 100.00 EUR for 2026-11';
const currentBudget = 'Food: 0.00 EUR/200.00 EUR';
const currentSpending = 'Food spending: 100.00 EUR for 2026-11';
const userMessage = 'Покажи текущий лимит бюджета Food.';

function fact(value: string, role: FinancialSourceFact['role']): FinancialSourceFact {
  return { value, currency: 'EUR', role, categories: ['Food'], periods: ['2026-11'] };
}
function source() {
  const evidence = new FinancialEvidence(userMessage, 'EUR');
  const executionTrace = new FinancialExecutionTrace();
  const originalInput = '{"category":"Food","amount":100,"currency":"EUR","month":"2026-11"}';
  const original = { success: true, output: saved, financialFacts: [fact('100', 'limit')] };
  evidence.record('set_budget', originalInput, original);
  executionTrace.record('set_budget', originalInput, original, 'executed');
  const budgetInput = '{"month":"2026-11"}';
  const budget = {
    success: true,
    output: currentBudget,
    financialFacts: [fact('200', 'limit')],
    dataChanged: true,
  };
  evidence.record('get_budgets', budgetInput, budget);
  executionTrace.record('get_budgets', budgetInput, budget, 'executed');
  const expenseInput = '{"period":"2026-11"}';
  const expenses = {
    success: true,
    output: currentSpending,
    financialFacts: [fact('100', 'spent')],
    dataChanged: false,
  };
  evidence.record('get_expenses', expenseInput, expenses);
  executionTrace.record('get_expenses', expenseInput, expenses, 'executed');
  return { evidence, executionTrace };
}
function classifiedInput() {
  expect(classify).toHaveBeenCalledTimes(1);
  const input = classify.mock.calls[0]?.[0];
  if (!input) throw new Error('Missing mocked classifier input');
  return input;
}
function expectFreshProjection(input: ReturnType<typeof classifiedInput>) {
  expect(input.evidence).toEqual([
    { name: 'get_budgets', input: '{"month":"2026-11"}', output: currentBudget, success: true },
    { name: 'get_expenses', input: '{"period":"2026-11"}', output: currentSpending, success: true },
  ]);
  expect(input.evidenceComplete).toBe(true);
  expect(input.executionTraceComplete).toBe(true);
}

test('an ambiguous copied amount cannot receive semantic support from a superseded budget receipt', async () => {
  const sources = source();
  const candidate = 'Food: 100 EUR.';
  expect(sources.evidence.checkResponse(candidate, userMessage)).toMatchObject({
    approved: true,
    financial: true,
    ambiguous: true,
  });
  classify.mockImplementation(async (input) => {
    // Simulate approval only when the obsolete budget is presented as a current source.
    if (input.evidence.some((entry) => entry.name === 'set_budget' && entry.output === saved))
      return approval();
    return {
      status: 'reject',
      reason: 'unsupported_numeric_claim',
      issues: ['unsupported_numeric_claim'],
      model: 'synthetic-classifier',
      probabilities: {
        manual_calculation: 0,
        unsupported_numeric_claim: 1,
        unsupported_explanation: 0,
      },
    };
  });
  const trace = sources.executionTrace.snapshot();
  const repair = mock(async () => 'unused');
  const answer = await guardFinancialAnswer({
    ...sources,
    userMessage,
    response: candidate,
    repair,
  });
  expect(answer).toBe(sources.evidence.fallback());
  expect(answer.split('\n')).not.toContain(candidate);
  expect(answer).toContain(saved);
  expect(answer).toContain(currentBudget);
  const sent = classifiedInput();
  expectFreshProjection(sent);
  expect(sent.executionTrace).toEqual(trace.entries);
  expect(repair).not.toHaveBeenCalled();
  expect(log.warn).toHaveBeenCalledTimes(1);
});

test('the fresh current limit still qualifies while complete historical provenance remains unchanged', async () => {
  const sources = source();
  const candidate = 'Текущий лимит Food: 200 EUR.';
  expect(sources.evidence.checkResponse(candidate, userMessage)).toMatchObject({
    approved: true,
    financial: true,
    ambiguous: true,
  });
  const before = JSON.stringify(sources.evidence.current());
  const trace = sources.executionTrace.snapshot();
  const repair = mock(async () => 'unused');
  const answer = await guardFinancialAnswer({
    ...sources,
    userMessage,
    response: candidate,
    repair,
  });
  expect(answer).toBe(sources.evidence.withReceipts(candidate));
  expect(answer).toContain(saved);
  expect(answer).toContain(candidate);
  const sent = classifiedInput();
  expectFreshProjection(sent);
  expect(sent.executionTrace).toEqual(trace.entries);
  expect(sent.executionTrace[0]).toMatchObject({
    name: 'set_budget',
    output: saved,
    execution: 'executed',
  });
  expect(JSON.stringify(sources.evidence.current())).toBe(before);
  expect(repair).not.toHaveBeenCalled();
  expect(log.warn).not.toHaveBeenCalled();
});

test('the exact historical receipt remains publishable without current-value authority', async () => {
  const sources = source();
  const request = 'Покажи сохранённые операции.';
  expect(sources.evidence.checkResponse(saved, request)).toMatchObject({
    approved: true,
    financial: true,
    ambiguous: false,
  });
  const trace = sources.executionTrace.snapshot();
  const repair = mock(async () => 'unused');
  expect(
    await guardFinancialAnswer({ ...sources, userMessage: request, response: saved, repair }),
  ).toBe(saved);
  const sent = classifiedInput();
  expectFreshProjection(sent);
  expect(sent.executionTrace).toEqual(trace.entries);
  expect(sources.evidence.fallback()).toContain(saved);
  expect(repair).not.toHaveBeenCalled();
  expect(log.warn).not.toHaveBeenCalled();
});
