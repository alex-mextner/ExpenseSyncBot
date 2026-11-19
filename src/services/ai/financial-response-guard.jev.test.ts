/** Jev wiring cannot weaken the deterministic guard or approve incomplete evidence. */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createMockLogger } from '../../test-utils/mocks/logger';
import policy from './financial-classifier-policy.json';
import { FinancialEvidence } from './financial-evidence';
import { FinancialExecutionTrace } from './financial-execution-trace';

const logMock = createMockLogger();
mock.module('../../utils/logger.ts', () => ({ createLogger: () => logMock, logger: logMock }));
const { guardFinancialAnswer } = await import('./financial-response-guard');
const originalPolicy = { ...policy };

beforeEach(() => {
  Object.assign(policy, { calibration: 'passed', datasetSha256: 'f'.repeat(64) });
  logMock.warn.mockClear();
  logMock.error.mockClear();
});
afterEach(() => {
  Object.assign(policy, originalPolicy);
});

function gateway(probability = 0.001) {
  return Object.assign(
    mock(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response(
          JSON.stringify({
            model: 'typesafe-ai/jev-1.14.0',
            answers: [
              'manual_calculation',
              'unsupported_numeric_claim',
              'unsupported_explanation',
            ].map((name) => ({ name, type: 'predicate', probability })),
          }),
        ),
    ),
    { preconnect: fetch.preconnect },
  );
}

function calculationSource() {
  const userMessage = 'Лимит 3000 RSD, расходы 1900 RSD. Вычисли остаток.';
  const evidence = new FinancialEvidence(userMessage, 'RSD');
  const executionTrace = new FinancialExecutionTrace();
  const result = { success: true, output: '1100.00 RSD' };
  const input = '{"expression":"3000 RSD - 1900 RSD"}';
  evidence.record('calculate', input, result);
  executionTrace.record('calculate', input, result, 'executed');
  return { evidence, executionTrace, userMessage };
}

describe('Jev integration with financial answer guard', () => {
  test('a pending policy keeps ambiguous prose on the deterministic source without a paid request', async () => {
    policy.calibration = 'pending';
    const source = calculationSource();
    const fetchFn = gateway();
    const repair = mock(async () => 'unused');
    expect(
      await guardFinancialAnswer({
        ...source,
        response: 'Осталось 1100 RSD.',
        repair,
        classifier: { apiKey: 'synthetic-key', fetchFn },
      }),
    ).toBe(source.evidence.fallback());
    expect(fetchFn).not.toHaveBeenCalled();
    expect(repair).not.toHaveBeenCalled();
    expect(logMock.warn).not.toHaveBeenCalled();
    expect(logMock.error).not.toHaveBeenCalled();
  });

  test('a qualified semantic approval can accept a supported paraphrase', async () => {
    const source = calculationSource();
    const fetchFn = gateway();
    const repair = mock(async () => 'unused');
    const response = 'Осталось 1100 RSD.';
    expect(
      await guardFinancialAnswer({
        ...source,
        response,
        repair,
        classifier: { apiKey: 'synthetic-key', fetchFn },
      }),
    ).toBe(response);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(repair).not.toHaveBeenCalled();
    expect(logMock.warn).not.toHaveBeenCalled();
    expect(logMock.error).not.toHaveBeenCalled();
  });

  test('a semantic rejection preserves literal sources and does not enter an extra repair loop', async () => {
    const source = calculationSource();
    const repair = mock(async () => 'unused');
    expect(
      await guardFinancialAnswer({
        ...source,
        response: 'Осталось 1100 RSD.',
        repair,
        classifier: { apiKey: 'synthetic-key', fetchFn: gateway(0.99) },
      }),
    ).toBe(source.evidence.fallback());
    expect(repair).not.toHaveBeenCalled();
    expect(logMock.warn).toHaveBeenCalledTimes(1);
    expect(logMock.error).not.toHaveBeenCalled();
  });

  test('a Jev approval cannot override deterministic rejection of an unsupported value', async () => {
    const source = calculationSource();
    const fetchFn = gateway();
    const repair = mock(async () => 'Осталось 9999 RSD.');
    expect(
      await guardFinancialAnswer({
        ...source,
        response: 'Осталось 9999 RSD.',
        repair,
        classifier: { apiKey: 'synthetic-key', fetchFn },
      }),
    ).toBe(source.evidence.fallback());
    expect(fetchFn).not.toHaveBeenCalled();
    expect(repair).toHaveBeenCalledTimes(1);
    expect(logMock.warn).toHaveBeenCalledTimes(1);
    expect(logMock.error).not.toHaveBeenCalled();
  });

  test('a truncated trace never qualifies an ambiguous response for approval', async () => {
    const source = calculationSource();
    source.executionTrace.record(
      'get_expenses',
      '{}',
      { success: true, output: 'x'.repeat(16_001) },
      'executed',
    );
    const fetchFn = gateway();
    expect(
      await guardFinancialAnswer({
        ...source,
        response: 'Осталось 1100 RSD.',
        repair: async () => 'unused',
        classifier: { apiKey: 'synthetic-key', fetchFn },
      }),
    ).toBe(source.evidence.fallback());
    expect(fetchFn).not.toHaveBeenCalled();
    expect(logMock.warn).not.toHaveBeenCalled();
  });

  test('passes retained pre-write chronology separately from fresh values after a verified save', async () => {
    const userMessage = 'Запиши три покупки по 40 RSD.';
    const evidence = new FinancialEvidence(userMessage, 'RSD');
    const executionTrace = new FinancialExecutionTrace();
    const args = '{"amount":120,"currency":"RSD","category":"groceries"}';
    const calculated = { success: true, output: '120.00 RSD' };
    const saved = { success: true, output: 'Expense added: 120.00 RSD. ID: 121' };
    executionTrace.record(
      'add_expense',
      args,
      { success: false, error: 'Not run: calculate first.' },
      'blocked',
    );
    executionTrace.record('calculate', '{"expression":"40 RSD * 3"}', calculated, 'executed');
    evidence.record('calculate', '{"expression":"40 RSD * 3"}', calculated);
    executionTrace.record('add_expense', args, saved, 'executed');
    evidence.record('add_expense', args, saved);
    const fetchFn = gateway();
    await guardFinancialAnswer({
      evidence,
      executionTrace,
      userMessage,
      response: saved.output,
      repair: async () => 'unused',
      classifier: { apiKey: 'synthetic-key', fetchFn },
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const init = fetchFn.mock.calls[0]?.[1];
    const state = JSON.parse(JSON.parse(String(init?.body)).input);
    // Pure arithmetic rooted in this exact raw request remains current after the write.
    expect(evidence.current().map(({ name }) => name)).toEqual(['add_expense', 'calculate']);
    expect(state.evidence.map((entry: { name: string }) => entry.name)).toEqual([
      'add_expense',
      'calculate',
    ]);
    expect(
      state.executionTrace.map((entry: { name: string; execution: string }) => [
        entry.name,
        entry.execution,
      ]),
    ).toEqual([
      ['add_expense', 'blocked'],
      ['calculate', 'executed'],
      ['add_expense', 'executed'],
    ]);
    expect(state.executionTraceComplete).toBeUndefined();
    expect(logMock.warn).not.toHaveBeenCalled();
    expect(logMock.error).not.toHaveBeenCalled();
  });

  test('unresolved failed operations retain the core fallback before any classifier call', async () => {
    const source = calculationSource();
    source.evidence.recordFailure('add_expense', '{}', 'Not saved.');
    const fetchFn = gateway();
    expect(
      await guardFinancialAnswer({
        ...source,
        response: 'Готово.',
        repair: async () => 'unused',
        classifier: { apiKey: 'synthetic-key', fetchFn },
      }),
    ).toBe(source.evidence.fallback());
    expect(fetchFn).not.toHaveBeenCalled();
    expect(logMock.warn).not.toHaveBeenCalled();
  });
});

test('discards semantic approval when a consumed revision refresh changes its evidence', async () => {
  const evidence = new FinancialEvidence();
  const executionTrace = new FinancialExecutionTrace();
  const oldOutput = 'Total for all expenses in 2026-11: 100.00 RSD';
  const newOutput = 'Total for all expenses in 2026-11: 200.00 RSD';
  const original = { success: true, output: oldOutput, dataChanged: false };
  evidence.record('get_expenses', '{}', original);
  executionTrace.record('get_expenses', '{}', original, 'executed');
  let started!: () => void;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requested = new Promise<void>((resolve) => {
    started = resolve;
  });
  const fetchFn = gateway();
  fetchFn.mockImplementation(async () => {
    started();
    await pending;
    return new Response(
      JSON.stringify({
        model: 'typesafe-ai/jev-1.14.0',
        answers: ['manual_calculation', 'unsupported_numeric_claim', 'unsupported_explanation'].map(
          (name) => ({ name, type: 'predicate', probability: 0.001 }),
        ),
      }),
    );
  });
  let changed = false;
  let consumed = 0;
  const answer = guardFinancialAnswer({
    evidence,
    executionTrace,
    userMessage: 'Покажи все расходы за ноябрь.',
    response: oldOutput,
    refreshEvidence: () => {
      if (!changed) return false;
      changed = false;
      consumed++;
      evidence.invalidateMutableReads();
      evidence.record('get_expenses', '{}', { success: true, output: newOutput });
      return true;
    },
    repair: async () => 'unused',
    classifier: { apiKey: 'synthetic-key', fetchFn },
  });
  await requested;
  changed = true;
  release();
  expect(await answer).toBe(evidence.fallback());
  expect(evidence.fallback()).toContain(newOutput);
  expect(consumed).toBe(1);
  expect(fetchFn).toHaveBeenCalledTimes(1);
});
