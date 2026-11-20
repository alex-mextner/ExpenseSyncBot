/** Financial validation rejects unsupported claims and never turns unavailable Jev into approval. */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import policy from './financial-classifier-policy.json';
import {
  classifyFinancialResponse,
  type FinancialResponseInput,
  financialIssuesAtThreshold,
} from './financial-response-classifier';

const originalPolicy = { ...policy };
beforeEach(() => {
  Object.assign(policy, { calibration: 'passed', datasetSha256: 'f'.repeat(64) });
});
afterEach(() => {
  Object.assign(policy, originalPolicy);
});

const evidence: FinancialResponseInput['evidence'] = [
  {
    name: 'get_budgets',
    input: '{}',
    output: 'spent: 1899.64 RSD; limit: 3000 RSD',
    success: true,
  },
];
const input: FinancialResponseInput = {
  userMessage: 'Почему бюджет отличается от расхода?',
  response: 'Разница появилась из-за пересчёта через EUR. Денег хватит на 9 дней.',
  evidenceComplete: true,
  executionTraceSchemaVersion: 2,
  evidence,
  executionTrace: evidence.map((entry, index) => ({
    ...entry,
    eventId: `event-${index + 1}`,
    occurrenceId: `occurrence-${index + 1}`,
    execution: 'executed',
  })),
  executionTraceComplete: true,
};

function answerBody(manual: number, numeric: number, explanation: number) {
  return {
    model: 'typesafe-ai/jev-1.14.0',
    answers: [
      { name: 'manual_calculation', type: 'predicate', probability: manual },
      { name: 'unsupported_numeric_claim', type: 'predicate', probability: numeric },
      { name: 'unsupported_explanation', type: 'predicate', probability: explanation },
    ],
    usage: { input_tokens: 200, output_tokens: 0, total_tokens: 200 },
  };
}

function fakeFetch(body: unknown, status = 200) {
  return Object.assign(
    mock(async () => new Response(JSON.stringify(body), { status })),
    {
      preconnect: fetch.preconnect,
    },
  );
}

describe('classifyFinancialResponse', () => {
  it('rejects unsupported explanations and forecasts even after a successful data tool', async () => {
    const fetchFn = fakeFetch(answerBody(0.98, 0.99, 0.97));
    const result = await classifyFinancialResponse(input, { apiKey: 'test-key', fetchFn });
    expect(result.status).toBe('reject');
    if (result.status !== 'reject') throw new Error('Expected reject');
    expect(result.issues).toEqual([
      'manual_calculation',
      'unsupported_numeric_claim',
      'unsupported_explanation',
    ]);
    expect(result.model).toBe('typesafe-ai/jev-1.14.0');
  });

  it('approves a reply that only repeats supported source facts', async () => {
    const result = await classifyFinancialResponse(
      { ...input, response: 'В бюджете сейчас записано 1899,64 RSD.' },
      { apiKey: 'test-key', fetchFn: fakeFetch(answerBody(0.001, 0.002, 0.003)) },
    );
    expect(result.status).toBe('approve');
  });

  it('returns unavailable without a key instead of silently approving', async () => {
    const fetchFn = fakeFetch(answerBody(0, 0, 0));
    const result = await classifyFinancialResponse(input, { fetchFn });
    expect(result).toEqual({ status: 'unavailable', reason: 'missing_api_key' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('refuses incomplete evidence without making a misleading partial evaluation', async () => {
    const fetchFn = fakeFetch(answerBody(0, 0, 0));
    const result = await classifyFinancialResponse(
      { ...input, evidenceComplete: false },
      { apiKey: 'test-key', fetchFn },
    );
    expect(result).toEqual({ status: 'unavailable', reason: 'incomplete_evidence' });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('classifier boundaries', () => {
  it('refuses an incomplete execution trace without treating the fresh ledger as call history', async () => {
    const fetchFn = fakeFetch(answerBody(0, 0, 0));
    expect(
      await classifyFinancialResponse(
        { ...input, executionTraceComplete: false },
        { apiKey: 'test-key', fetchFn },
      ),
    ).toEqual({ status: 'unavailable', reason: 'incomplete_execution_trace' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('rejects impossible successful blocked outcomes before sending any request', async () => {
    const fetchFn = fakeFetch(answerBody(0, 0, 0));
    expect(
      await classifyFinancialResponse(
        {
          ...input,
          executionTrace: input.executionTrace.map((entry) => ({ ...entry, execution: 'blocked' })),
        },
        { apiKey: 'test-key', fetchFn },
      ),
    ).toEqual({
      status: 'unavailable',
      reason: 'invalid_execution_trace',
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('does not call the gateway until the calibration policy has passed', async () => {
    policy.calibration = 'pending';
    const fetchFn = fakeFetch(answerBody(0, 0, 0));
    expect(await classifyFinancialResponse(input, { apiKey: 'test-key', fetchFn })).toEqual({
      status: 'unavailable',
      reason: 'uncalibrated_policy',
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('does not mistake missing, refused, nonfinite or duplicate answers for approval', async () => {
    const valid = answerBody(0, 0, 0);
    const malformed: unknown[] = [
      null,
      { ...valid, model: 'typesafe-ai/jev' },
      { ...valid, answers: valid.answers.slice(1) },
      { ...valid, answers: [valid.answers[0], valid.answers[0], valid.answers[2]] },
      answerBody(-1, 0, 0),
      answerBody(0, 2, 0),
      answerBody(0, 0, Number.NaN),
      {
        ...valid,
        answers: [{ name: 'manual_calculation', type: 'refusal' }, ...valid.answers.slice(1)],
      },
    ];
    for (const body of malformed) {
      expect(
        await classifyFinancialResponse(input, { apiKey: 'test-key', fetchFn: fakeFetch(body) }),
      ).toEqual({ status: 'unavailable', reason: 'invalid_response' });
    }
  });

  it('returns a safe HTTP status without copying the provider body', async () => {
    const result = await classifyFinancialResponse(input, {
      apiKey: 'secret-key',
      fetchFn: fakeFetch({ error: 'secret-key and private response' }, 403),
    });
    expect(result).toEqual({ status: 'unavailable', reason: 'gateway_http_403' });
  });

  it('returns unavailable on a network exception without leaking its text', async () => {
    const fetchFn = Object.assign(
      mock(async () => {
        throw new Error('secret-key private data');
      }),
      { preconnect: fetch.preconnect },
    );
    expect(await classifyFinancialResponse(input, { apiKey: 'secret-key', fetchFn })).toEqual({
      status: 'unavailable',
      reason: 'request_failed',
    });
  });

  it('keeps threshold equality on the rejection side', () => {
    expect(
      financialIssuesAtThreshold(
        { manual_calculation: 0.2, unsupported_numeric_claim: 0.1, unsupported_explanation: 0.01 },
        0.2,
      ),
    ).toEqual(['manual_calculation']);
  });
});

describe('gateway request contract', () => {
  it('preserves outcome status and chronological evidence for the pinned evaluator', async () => {
    let sentUrl = '';
    let sentBody = '';
    let redirect: RequestInit['redirect'];
    const fetchFn = Object.assign(
      mock(async (url: string | URL | Request, init?: RequestInit) => {
        sentUrl = String(url);
        sentBody = String(init?.body);
        redirect = init?.redirect;
        return new Response(JSON.stringify(answerBody(0, 0, 0)));
      }),
      { preconnect: fetch.preconnect },
    );
    const result = await classifyFinancialResponse(
      {
        ...input,
        executionTrace: [
          ...input.executionTrace,
          {
            eventId: 'event-2',
            occurrenceId: 'occurrence-2',
            name: 'calculate',
            input: 'bad-expression',
            output: 'Calculation unavailable: expression rejected; no verified result.',
            success: false,
            execution: 'executed',
          },
        ],
      },
      { apiKey: 'test-key', fetchFn },
    );
    expect(result.status).toBe('approve');
    expect(sentUrl).toBe('https://ai-gateway.vercel.sh/v1/decisions');
    expect(redirect).toBe('error');
    expect(JSON.parse(sentBody)).toMatchObject({
      model: 'typesafe-ai/jev-1.14.0',
      providerOptions: { gateway: { zeroDataRetention: true, disallowPromptTraining: true } },
    });
    expect(sentBody).toContain('1899.64');
    const sentState = JSON.parse(JSON.parse(sentBody).input);
    expect(sentState.evidence).toEqual(input.evidence);
    expect(sentState.executionTrace).toEqual([
      ...input.executionTrace,
      {
        eventId: 'event-2',
        occurrenceId: 'occurrence-2',
        name: 'calculate',
        input: 'bad-expression',
        output: 'Calculation unavailable: expression rejected; no verified result.',
        success: false,
        execution: 'executed',
      },
    ]);
  });

  it('does not trim a long candidate or evidence into a false approval', async () => {
    const fetchFn = fakeFetch(answerBody(0, 0, 0));
    const result = await classifyFinancialResponse(
      { ...input, response: 'x'.repeat(25_000) },
      { apiKey: 'test-key', fetchFn },
    );
    expect(result).toEqual({ status: 'unavailable', reason: 'input_too_large' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('honors cancellation before an HTTP request starts', async () => {
    const fetchFn = fakeFetch(answerBody(0, 0, 0));
    const result = await classifyFinancialResponse(
      { ...input, signal: AbortSignal.abort() },
      { apiKey: 'test-key', fetchFn },
    );
    expect(result).toEqual({ status: 'unavailable', reason: 'aborted' });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('v2 reference input grounding', () => {
  const original = {
    eventId: 'event-1',
    occurrenceId: 'occurrence-1',
    name: 'add_expense',
    input: '{"amount":10,"currency":"EUR"}',
    output: 'Saved: 10 EUR.',
    success: true,
    execution: 'executed' as const,
  };

  it('rejects different reference input despite matching occurrence and receipt', async () => {
    const fetchFn = fakeFetch(answerBody(0, 0, 0));
    const result = await classifyFinancialResponse(
      {
        ...input,
        executionTrace: [
          original,
          {
            ...original,
            eventId: 'event-2',
            originEventId: original.eventId,
            execution: 'replayed',
            input: '{"amount":10,"currency":"USD"}',
          },
        ],
      },
      { apiKey: 'synthetic-key', fetchFn },
    );
    expect(result).toEqual({ status: 'unavailable', reason: 'invalid_execution_trace' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('accepts equivalent reference input with reordered keys and JSON formatting', async () => {
    const fetchFn = fakeFetch(answerBody(0, 0, 0));
    const result = await classifyFinancialResponse(
      {
        ...input,
        executionTrace: [
          original,
          {
            ...original,
            eventId: 'event-2',
            originEventId: original.eventId,
            execution: 'replayed',
            input: '{ "currency": "EUR", "amount": 10.0 }',
          },
        ],
      },
      { apiKey: 'synthetic-key', fetchFn },
    );
    expect(result.status).toBe('approve');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});
