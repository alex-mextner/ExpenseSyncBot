/** Advice keeps deterministic and ordinary QA checks around the optional qualified Jev pass. */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { createMockLogger } from '../../test-utils/mocks/logger';
import type { TriggerResult } from '../analytics/types';
import type {
  FinancialClassification,
  FinancialResponseInput,
} from './financial-response-classifier';
import type { StreamRoundOptions } from './streaming';

const logMock = createMockLogger();
mock.module('../../utils/logger.ts', () => ({ createLogger: () => logMock, logger: logMock }));
const classify = mock<(input: FinancialResponseInput) => Promise<FinancialClassification>>();
mock.module('./financial-response-classifier', () => ({ classifyFinancialResponse: classify }));
const qa = mock(async (_input: StreamRoundOptions) => ({
  text: 'APPROVE',
  providerUsed: 'mock-fast',
}));
mock.module('./streaming', () => ({ aiStreamRound: qa }));
const { validateAdvice } = await import('./advice-validator');

const trigger: TriggerResult = {
  type: 'budget_threshold',
  tier: 'alert',
  topic: 'budget_threshold:coffee',
  data: { category: 'coffee', spent: 1900, limit: 3000, currency: 'RSD' },
};
const input = {
  tier: 'alert' as const,
  trigger,
  advice: 'Осталось 1100 RSD.',
  snapshotText: 'Категория: coffee. Остаток: 1100.00 RSD.',
};

beforeEach(() => {
  classify.mockReset();
  classify.mockResolvedValue({ status: 'unavailable', reason: 'uncalibrated_policy' });
  qa.mockClear();
  logMock.warn.mockClear();
  logMock.error.mockClear();
});

describe('Jev advice wiring', () => {
  test('pending qualification cannot approve ambiguous advice', async () => {
    expect((await validateAdvice(input)).approved).toBe(false);
    expect(classify).toHaveBeenCalledTimes(1);
    expect(qa).not.toHaveBeenCalled();
    expect(logMock.error).not.toHaveBeenCalled();
  });

  test('qualified approval still runs ordinary QA with the complete analytics source', async () => {
    classify.mockResolvedValue({
      status: 'approve',
      model: 'typesafe-ai/jev-1.14.0',
      probabilities: {
        manual_calculation: 0,
        unsupported_numeric_claim: 0,
        unsupported_explanation: 0,
      },
    });
    expect((await validateAdvice(input)).approved).toBe(true);
    expect(classify.mock.calls[0]?.[0]).toMatchObject({
      evidence: [{ output: input.snapshotText, success: true }],
      evidenceComplete: true,
      executionTrace: [],
      executionTraceComplete: true,
    });
    expect(qa).toHaveBeenCalledTimes(1);
    expect(qa.mock.calls[0]?.[0].messages[1]?.content).toContain(input.snapshotText);
    expect(logMock.error).not.toHaveBeenCalled();
  });

  test('semantic rejection prevents advice delivery without treating the snapshot as tool execution', async () => {
    classify.mockResolvedValue({
      status: 'reject',
      reason: 'unsupported_explanation',
      issues: ['unsupported_explanation'],
      model: 'typesafe-ai/jev-1.14.0',
      probabilities: {
        manual_calculation: 0,
        unsupported_numeric_claim: 0,
        unsupported_explanation: 1,
      },
    });
    expect(await validateAdvice(input)).toEqual({
      approved: false,
      reason: 'unsupported_explanation',
    });
    expect(qa).not.toHaveBeenCalled();
    expect(logMock.error).not.toHaveBeenCalled();
  });

  test('unsupported numeric claims fail before Jev or ordinary QA can approve them', async () => {
    expect((await validateAdvice({ ...input, advice: 'Осталось 9999 RSD.' })).approved).toBe(false);
    expect(classify).not.toHaveBeenCalled();
    expect(qa).not.toHaveBeenCalled();
    expect(logMock.error).not.toHaveBeenCalled();
  });
});
