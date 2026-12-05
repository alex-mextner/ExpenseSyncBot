// Verifies category decisions preserve allowed identities, private context and honest fallbacks.
import { describe, expect, it, spyOn } from 'bun:test';
import { rankMerchantCategories } from './category-jev';

const categories = [
  { id: 11, name: 'Софт' },
  { id: 12, name: 'Работа' },
  { id: 13, name: 'Развлечения' },
  { id: 14, name: 'Продукты' },
];

function reply(probabilities: { value: string; probability: number }[], choice = '11') {
  return new Response(
    JSON.stringify({
      model: 'typesafe-ai/jev-1.14.0',
      answers: [{ type: 'choice', name: 'category', choice, confidence: 0.8, probabilities }],
      usage: { input_tokens: 100, output_tokens: 0, total_tokens: 100 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

const context = {
  merchant: 'Claude',
  mccLabel: 'Computer software',
  customPrompt: 'Софт учитываю отдельно',
  history: [{ categoryId: 11, merchantCount: 3, mccCount: 5, payerCount: 2 }],
};

describe('merchant category decision', () => {
  it('ranks three existing category IDs from native probabilities', async () => {
    const result = await rankMerchantCategories(context, categories, {
      apiKey: 'synthetic',
      fetchFn: async () =>
        reply([
          { value: '13', probability: 0.1 },
          { value: '11', probability: 0.6 },
          { value: '12', probability: 0.25 },
          { value: '14', probability: 0.04 },
          { value: 'unknown', probability: 0.01 },
        ]),
    });
    expect(result.status).toBe('ranked');
    if (result.status === 'ranked')
      expect(result.categories.map((c) => c.categoryId)).toEqual([11, 12, 13]);
  });

  it('rejects category IDs outside the offered group instead of letting model text create categories', async () => {
    const result = await rankMerchantCategories(context, categories, {
      apiKey: 'synthetic',
      fetchFn: async () => reply([{ value: '999', probability: 1 }], '999'),
    });
    expect(result).toMatchObject({ status: 'unavailable', reason: 'invalid_response' });
  });

  it('reports an unavailable provider without claiming a model decision', async () => {
    const result = await rankMerchantCategories(context, categories, {
      apiKey: 'synthetic',
      fetchFn: async () => new Response('private provider error', { status: 403 }),
    });
    expect(result).toMatchObject({ status: 'unavailable', reason: 'gateway_http_403' });
    expect(JSON.stringify(result)).not.toContain('private provider error');
  });
});

import { database } from '../../database';
import { getMerchantEvidence } from './merchant-lookup';

function lookupResponse() {
  return {
    model: 'claude-haiku-test',
    stop_reason: 'end_turn',
    content: [
      {
        type: 'server_tool_use',
        name: 'web_search',
        id: 'search-1',
        input: { query: 'public merchant' },
      },
      {
        type: 'web_search_tool_result',
        tool_use_id: 'search-1',
        content: [
          {
            type: 'web_search_result',
            url: 'https://example.com/service',
            title: 'Service',
            encrypted_content: 'opaque',
          },
        ],
      },
      {
        type: 'text',
        text: 'The merchant sells a software service.',
        citations: [
          {
            type: 'web_search_result_location',
            url: 'https://example.com/service',
            title: 'Service',
            cited_text: 'software',
          },
        ],
      },
    ],
  };
}

describe('public merchant lookup', () => {
  it('caches cited public evidence and never includes a private group prompt in search', async () => {
    database.exec(
      'CREATE TABLE IF NOT EXISTS merchant_lookup_cache (merchant_key TEXT PRIMARY KEY, evidence_json TEXT NOT NULL, expires_at TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)',
    );
    database.exec('DELETE FROM merchant_lookup_cache');
    const received: string[] = [];
    const request = async (input: {
      merchantName: string;
      mcc: number | null;
      country?: string;
    }) => {
      received.push(JSON.stringify(input));
      return lookupResponse();
    };
    const input = { merchantName: 'Public Software', mcc: 5734, country: 'US' };
    const first = await getMerchantEvidence(input, { request });
    const second = await getMerchantEvidence(input, { request });
    expect(first.status).toBe('researched');
    expect(first.evidence?.sources).toEqual(['https://example.com/service']);
    expect(second.status).toBe('cached');
    expect(received).toEqual(['{"merchantName":"Public Software","mcc":5734,"country":"US"}']);
  });

  it('does not count HTTP-successful server-tool errors as researched evidence', async () => {
    const result = await getMerchantEvidence(
      { merchantName: 'Failure vendor', mcc: null },
      {
        request: async () => ({
          model: 'test',
          stop_reason: 'end_turn',
          content: [
            {
              type: 'web_search_tool_result',
              content: { type: 'web_search_tool_result_error', error_code: 'unavailable' },
            },
            { type: 'text', text: 'Unsupported guess.' },
          ],
        }),
      },
    );
    expect(result).toMatchObject({ status: 'unavailable', reason: 'search_failed' });
    expect(result.evidence).toBeUndefined();
  });

  it('refuses private account and transaction descriptors before an external call', async () => {
    let calls = 0;
    const result = await getMerchantEvidence(
      { merchantName: 'card 1234567890123456 person@example.com', mcc: null },
      {
        request: async () => {
          calls++;
          return lookupResponse();
        },
      },
    );
    expect(result).toMatchObject({ status: 'unavailable', reason: 'private_or_invalid_merchant' });
    expect(calls).toBe(0);
  });
});

import { suggestMerchantCategories } from './category-ranking';

describe('group category candidates', () => {
  it('uses only this group confirmed history when Jev is unavailable', async () => {
    const group = database.groups.create({ telegram_group_id: -991001 });
    const user = database.users.create({ telegram_id: 991001, group_id: group.id });
    const software = database.categories.create({ group_id: group.id, name: 'софт' });
    database.categories.create({ group_id: group.id, name: 'еда' });
    const expense = database.expenses.create({
      group_id: group.id,
      user_id: user.id,
      date: '2026-11-03',
      category: 'софт',
      comment: 'Synthetic',
      amount: 20,
      currency: 'USD',
      eur_amount: 18,
    });
    const connection = database.bankConnections.create({
      group_id: group.id,
      bank_name: 'synthetic',
      display_name: 'Test',
    });
    const tx = database.bankTransactions.insertIgnore({
      connection_id: connection.id,
      external_id: 'synthetic-1',
      account_id: 'test-account',
      date: '2026-11-03',
      amount: 20,
      sign_type: 'debit',
      currency: 'USD',
      merchant: 'Claude',
      mcc: 5734,
      raw_data: '{}',
      status: 'confirmed',
    });
    expect(tx).not.toBeNull();
    if (!tx) throw new Error('Synthetic bank transaction was not inserted');
    database.exec(
      'UPDATE bank_transactions SET matched_expense_id = ? WHERE id = ?',
      expense.id,
      tx.id,
    );
    const result = await suggestMerchantCategories(
      { groupId: group.id, merchantKey: 'claude', merchantName: 'Claude', mcc: 5734 },
      {
        rank: async () => ({ status: 'unavailable', reason: 'gateway_http_403' }),
        lookup: async () => ({ status: 'unavailable', reason: 'search_failed' }),
      },
    );
    expect(result.jevStatus).toBe('unavailable');
    expect(result.candidates).toEqual([
      { categoryId: software.id, name: 'Софт', source: 'history' },
    ]);
  });

  it('passes custom prompt to Jev and filters foreign or deleted category IDs after async work', async () => {
    const group = database.groups.create({ telegram_group_id: -991002 });
    database.groups.update(group.telegram_group_id, { custom_prompt: 'PRIVATE_GROUP_PREFERENCE' });
    const category = database.categories.create({ group_id: group.id, name: 'софт' });
    database.categories.create({ group_id: group.id, name: 'еда' });
    const other = database.groups.create({ telegram_group_id: -991003 });
    const foreign = database.categories.create({ group_id: other.id, name: 'другая группа' });
    let sawPrompt = false;
    let publicOnly = false;
    const result = await suggestMerchantCategories(
      {
        groupId: group.id,
        merchantKey: 'vendor',
        merchantName: 'Public Vendor',
        mcc: 5734,
        payerName: 'Synthetic Person',
        accountHint: 'Business',
      },
      {
        lookup: async (input) => {
          publicOnly =
            !JSON.stringify(input).includes('PRIVATE_GROUP_PREFERENCE') &&
            !JSON.stringify(input).includes('Synthetic Person');
          return { status: 'unavailable', reason: 'search_failed' };
        },
        rank: async (context) => {
          sawPrompt = context.customPrompt === 'PRIVATE_GROUP_PREFERENCE';
          database.categories.delete(category.id);
          return {
            status: 'ranked',
            categories: [
              { categoryId: category.id, probability: 0.8 },
              { categoryId: foreign.id, probability: 0.2 },
            ],
            usage: {
              model: 'synthetic',
              inputTokens: 10,
              outputTokens: 0,
              durationMs: 1,
              httpStatus: 200,
            },
          };
        },
      },
    );
    expect(sawPrompt).toBe(true);
    expect(publicOnly).toBe(true);
    expect(result.candidates).toEqual([]);
  });
});

import { env } from '../../config/env';
import { resetClients } from '../ai/clients';
import { flushAiUsageRecording } from '../ai/usage-recorder';

it('native Claude lookup uses a bounded server search and records real reported usage', async () => {
  const oldToken = env.CLAUDE_API_TOKEN;
  const oldToken2 = env.CLAUDE_API_TOKEN2;
  const oldModel = env.CLAUDE_FAST_MODEL;
  env.CLAUDE_API_TOKEN = 'synthetic-public-lookup-key';
  env.CLAUDE_API_TOKEN2 = '';
  env.CLAUDE_FAST_MODEL = 'claude-haiku-test';
  resetClients();
  let sentBody = '';
  const network = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(
      async (...[request, init]: Parameters<typeof fetch>) => {
        sentBody = String(init?.body ?? (request instanceof Request ? await request.text() : ''));
        return new Response(
          JSON.stringify({
            ...lookupResponse(),
            usage: {
              input_tokens: 100,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
              output_tokens: 25,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
      { preconnect: () => undefined },
    ),
  );
  try {
    const result = await getMerchantEvidence({ merchantName: 'Native Test Vendor', mcc: 5734 });
    expect(result.status).toBe('researched');
    expect(sentBody).toContain('web_search_20250305');
    expect(sentBody).toContain('"max_uses":1');
    await flushAiUsageRecording();
    const rows = database.queryAll<{
      prompt_tokens: number;
      completion_tokens: number;
      purpose: string;
    }>(
      "SELECT prompt_tokens, completion_tokens, purpose FROM ai_usage_events WHERE purpose = 'merchant_lookup'",
    );
    expect(rows).toContainEqual({
      prompt_tokens: 100,
      completion_tokens: 25,
      purpose: 'merchant_lookup',
    });
  } finally {
    network.mockRestore();
    env.CLAUDE_API_TOKEN = oldToken;
    env.CLAUDE_API_TOKEN2 = oldToken2;
    env.CLAUDE_FAST_MODEL = oldModel;
    resetClients();
  }
});

it('does not pad one supported candidate with zero-probability categories', async () => {
  const result = await rankMerchantCategories(context, categories, {
    apiKey: 'synthetic',
    fetchFn: async () =>
      reply([
        { value: '11', probability: 1 },
        { value: '12', probability: 0 },
        { value: '13', probability: 0 },
        { value: '14', probability: 0 },
        { value: 'unknown', probability: 0 },
      ]),
  });
  expect(result.status).toBe('ranked');
  if (result.status === 'ranked')
    expect(result.categories).toEqual([{ categoryId: 11, probability: 1 }]);
});

it('abstains when unknown is most likely and rejects duplicate labels', async () => {
  const unknown = await rankMerchantCategories(context, categories, {
    apiKey: 'synthetic',
    fetchFn: async () =>
      reply(
        [
          { value: '11', probability: 0.1 },
          { value: '12', probability: 0.05 },
          { value: '13', probability: 0.02 },
          { value: '14', probability: 0.03 },
          { value: 'unknown', probability: 0.8 },
        ],
        'unknown',
      ),
  });
  expect(unknown.status).toBe('ranked');
  if (unknown.status === 'ranked') expect(unknown.categories).toEqual([]);
  const duplicate = await rankMerchantCategories(context, categories, {
    apiKey: 'synthetic',
    fetchFn: async () =>
      reply([
        { value: '11', probability: 0.6 },
        { value: '11', probability: 0.2 },
        { value: '13', probability: 0.1 },
        { value: '14', probability: 0.05 },
        { value: 'unknown', probability: 0.05 },
      ]),
  });
  expect(duplicate).toMatchObject({ status: 'unavailable', reason: 'invalid_response' });
});

it('keeps citations from a completed search when a second search hit max_uses', async () => {
  const response = lookupResponse();
  const result = await getMerchantEvidence(
    { merchantName: 'Partly Searched Vendor', mcc: null },
    {
      request: async () => ({
        ...response,
        content: [
          ...response.content,
          {
            type: 'web_search_tool_result',
            content: { type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' },
          },
          {
            type: 'text',
            text: 'An uncited extra claim.',
            citations: [{ url: 'https://invented.example/fake' }],
          },
        ],
      }),
    },
  );
  expect(result).toEqual({
    status: 'researched',
    evidence: {
      summary: 'The merchant sells a software service.',
      sources: ['https://example.com/service'],
    },
  });
});

it('coalesces concurrent lookups and refreshes expired evidence', async () => {
  let calls = 0;
  const request = async () => {
    calls++;
    await Promise.resolve();
    return lookupResponse();
  };
  const input = {
    merchantName: 'TTL Test Vendor',
    mcc: 5734,
    customPrompt: 'PRIVATE',
    accountId: 'PRIVATE_ACCOUNT',
  };
  const options = { request, now: () => new Date('2026-01-01T00:00:00Z') };
  const [first, concurrent] = await Promise.all([
    getMerchantEvidence(input, options),
    getMerchantEvidence(input, options),
  ]);
  expect(first.status).toBe('researched');
  expect(concurrent.evidence).toEqual(first.evidence);
  expect(calls).toBe(1);
  const refreshed = await getMerchantEvidence(input, {
    request,
    now: () => new Date('2026-02-02T00:00:00Z'),
  });
  expect(refreshed.status).toBe('researched');
  expect(calls).toBe(2);
});

it('reports missing Claude credentials without treating that as a failed web search', async () => {
  const old = [env.CLAUDE_API_TOKEN, env.CLAUDE_API_TOKEN2];
  env.CLAUDE_API_TOKEN = '';
  env.CLAUDE_API_TOKEN2 = '';
  try {
    const result = await getMerchantEvidence({ merchantName: 'No Credentials Vendor', mcc: null });
    expect(result).toEqual({ status: 'unavailable', reason: 'missing_claude_key' });
    const cached = await getMerchantEvidence({
      merchantName: 'Public Software',
      mcc: 5734,
      country: 'US',
    });
    expect(cached.status).toBe('cached');
  } finally {
    env.CLAUDE_API_TOKEN = old[0] ?? '';
    env.CLAUDE_API_TOKEN2 = old[1] ?? '';
  }
});

it.each([
  'person＠example.com',
  'DE02120300000000202051',
  'Карта ***123',
])('rejects normalized or embedded private descriptors before public lookup: %s', async (merchantName) => {
  let calls = 0;
  const result = await getMerchantEvidence(
    { merchantName, mcc: null },
    {
      request: async () => {
        calls++;
        return lookupResponse();
      },
    },
  );
  expect(result).toMatchObject({ status: 'unavailable', reason: 'private_or_invalid_merchant' });
  expect(calls).toBe(0);
});
