// Callback authorization and atomic financial behavior, with network transports stubbed.

import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import assert from 'node:assert/strict';
import type { BankProposalPayload } from '../../../database/bank-proposals.types';
import { formatAmount } from '../../../services/currency/converter';
import { createTestDb } from '../../../test-utils/db';
import { createMockLogger } from '../../../test-utils/mocks/logger';

const log = createMockLogger();
mock.module('../../../utils/logger', () => ({ createLogger: () => log }));
let current: BankProposalPayload;
const refreshCard = mock(async () => undefined);
const flush = mock(async () => undefined);
mock.module('../../../services/bank/proposal-service', () => ({
  refreshBankProposal: () => current,
  refreshBankProposalCard: refreshCard,
}));
mock.module('../../../services/bank/proposal-sheet-delivery', () => ({
  flushBankProposalSheetDelivery: flush,
}));
const { DatabaseService } = await import('../../../database');
const raw = createTestDb();
const database = new DatabaseService(raw);
mock.module('../../../database', () => ({ database }));
const { handleBankProposalCallback } = await import('./proposal-callbacks');

beforeEach(() => {
  raw.exec('DELETE FROM groups');
  raw.exec(`INSERT INTO groups(id,telegram_group_id,active_topic_id) VALUES(1,-1001,7),(2,-1002,8);
    INSERT OR REPLACE INTO users(id,telegram_id,group_id) VALUES(1,11,1),(2,22,2);
    INSERT INTO categories(id,group_id,name) VALUES(1,1,'Tools'),(2,2,'Other group');
    INSERT INTO bank_connections(id,group_id,bank_name,display_name) VALUES(1,1,'test','Test');
    INSERT INTO bank_transactions(id,connection_id,external_id,date,amount,currency,merchant,raw_data)
      VALUES(1,1,'charge-a','2026-11-03',20,'USD','Example','{"hold":false}'),
        (2,1,'charge-b','2026-11-17',15,'USD','Example','{"hold":false}');`);
  current = {
    key: 'month:example',
    kind: 'monthly',
    merchantKey: 'example',
    merchantName: 'Example',
    date: '2026-11-30',
    transactionIds: [1, 2],
    matchedTransactionIds: [],
    amount: 35,
    currency: 'USD',
    usdAmount: 35,
    eurAmount: 32,
    reason: '',
    mcc: null,
    reviewRequired: false,
    possibleMatches: [],
  };
  refreshCard.mockClear();
  flush.mockClear();
});
afterAll(() => raw.close());

function prepare() {
  const batch = database.bankProposals.ensureBatch(1, 'monthly:2026-11', 7);
  database.bankProposals.bindMessage(batch.id, 1, 900);
  const item = database.bankProposals.upsert(1, batch.id, current);
  assert(item);
  database.bankProposals.setCategories(item.id, 1, [1]);
  const found = database.bankProposals.find(item.id, 1);
  assert(found);
  return found;
}
function request(action: string, id: number, revision: number, extras: number[] = []) {
  return {
    params: [action, String(id), String(revision), ...extras.map(String)],
    chatId: -1001,
    telegramId: 11,
    messageId: 900,
    threadId: 7,
    answer: mock(async (_text?: string) => undefined),
  };
}

test('one Record click saves dated components and a repeat cannot create another expense', async () => {
  const item = prepare();
  const req = request('record', item.id, item.revision);
  await handleBankProposalCallback(req);
  await handleBankProposalCallback(req);
  const expenses = database.expenses.findByGroupId(1);
  expect(expenses).toHaveLength(1);
  expect(expenses[0]).toMatchObject({ amount: 35, currency: 'USD', eur_amount: 32, user_id: 1 });
  expect(expenses[0]?.comment).toContain('2026-11-03');
  expect(expenses[0]?.comment).toContain('2026-11-17');
  expect(
    database.bankProposals
      .sources(1, [1, 2])
      .every((tx) => tx.matched_expense_id === expenses[0]?.id),
  ).toBe(true);
});

test('foreign group, member, message and topic cannot use a financial callback', async () => {
  const item = prepare();
  const base = request('record', item.id, item.revision);
  for (const override of [
    { chatId: -1002 },
    { telegramId: 22 },
    { messageId: 901 },
    { threadId: 8 },
  ]) {
    await handleBankProposalCallback({ ...base, ...override });
  }
  expect(database.expenses.findByGroupId(1)).toHaveLength(0);
  expect(flush).not.toHaveBeenCalled();
});

test('a changed amount requires another deliberate Record click', async () => {
  const item = prepare();
  current = { ...current, amount: 34, usdAmount: 34, eurAmount: 31 };
  const req = request('record', item.id, item.revision);
  await handleBankProposalCallback(req);
  expect(database.expenses.findByGroupId(1)).toHaveLength(0);
  expect(req.answer).toHaveBeenCalledWith('Данные изменились. Проверь сумму и нажми ещё раз.');
  const refreshed = database.bankProposals.find(item.id, 1);
  assert(refreshed);
  await handleBankProposalCallback(request('record', item.id, refreshed.revision));
  expect(database.expenses.findByGroupId(1)[0]?.amount).toBe(34);
});

test('foreign categories and malformed numeric callback IDs are rejected', async () => {
  const item = prepare();
  await handleBankProposalCallback(request('choose', item.id, item.revision, [2]));
  const malformed = request('record', item.id, item.revision);
  malformed.params[1] = '1e2';
  await handleBankProposalCallback(malformed);
  expect(database.bankProposals.find(item.id, 1)?.category_id).toBe(1);
  expect(database.expenses.findByGroupId(1)).toHaveLength(0);
});

test('a possible match blocks Record and explicit linking claims only its selected source', async () => {
  const existing = database.expenses.create({
    group_id: 1,
    user_id: 1,
    date: '2026-11-03',
    category: 'Tools',
    comment: 'Already saved',
    amount: 20,
    currency: 'USD',
    eur_amount: 18,
  });
  current = {
    ...current,
    reviewRequired: true,
    possibleExpenseIds: [existing.id],
    possibleMatches: [{ transactionId: 1, expenseIds: [existing.id] }],
  };
  const item = prepare();
  await handleBankProposalCallback(request('record', item.id, item.revision));
  expect(database.expenses.findByGroupId(1)).toHaveLength(1);
  await handleBankProposalCallback(request('link', item.id, item.revision, [1, existing.id]));
  expect(database.bankProposals.sources(1, [1, 2]).map((tx) => tx.matched_expense_id)).toEqual([
    existing.id,
    null,
  ]);
  expect(database.expenses.findByGroupId(1)).toHaveLength(1);
});

test('explicit new-expense review persists a per-source decision without recording automatically', async () => {
  current = {
    ...current,
    reviewRequired: true,
    possibleMatches: [{ transactionId: 1, expenseIds: [] }],
  };
  const item = prepare();
  await handleBankProposalCallback(request('newexpense', item.id, item.revision, [1]));
  expect(database.bankProposals.reconciliationHints(1)[0]).toMatchObject({
    externalId: 'charge-a',
    resolution: 'new',
  });
  expect(database.expenses.findByGroupId(1)).toHaveLength(0);
});

test('a relation choice is optional after saving and creates a separate series only on explicit new', async () => {
  current = {
    ...current,
    kind: 'off_cycle',
    connectionId: 1,
    accountId: 'card',
    seriesKey: 'older-series',
    date: '2026-11-17',
    anchorDay: 3,
    intervalMonths: 1,
  };
  const item = prepare();
  await handleBankProposalCallback(request('record', item.id, item.revision));
  expect(database.bankProposals.confirmedSeries(1)).toHaveLength(0);
  const saved = database.bankProposals.find(item.id, 1);
  assert(saved);
  expect(saved.relation_state).toBe('pending');
  await handleBankProposalCallback(request('rel_new', item.id, saved.revision));
  const savedSeries = raw
    .query<{ payload_json: string }, []>('SELECT payload_json FROM bank_subscription_series')
    .get();
  expect(JSON.parse(savedSeries?.payload_json ?? '{}')).toMatchObject({
    key: `confirmed:${item.id}`,
    anchorDay: 17,
    intervalMonths: null,
  });
  expect(database.bankProposals.confirmedSeries(1)).toHaveLength(0);
  expect(database.expenses.findByGroupId(1)).toHaveLength(1);
});

test('saved source comments use a complete original amount and currency pair', async () => {
  raw
    .query(`UPDATE bank_transactions SET invoice_amount = NULL, invoice_currency = 'EUR',
    raw_data = '{"hold":false,"invoice_sum":3000,"invoice_currency":"RSD"}' WHERE id = 1`)
    .run();
  const item = prepare();
  await handleBankProposalCallback(request('record', item.id, item.revision));
  const comment = database.expenses.findByGroupId(1)[0]?.comment ?? '';
  expect(comment).toContain(formatAmount(3000, 'RSD'));
  expect(comment).not.toContain(formatAmount(3000, 'EUR'));
});

test('an ambiguous payment can be classified as manual without creating an expense', async () => {
  raw.query("UPDATE bank_transactions SET account_id='card' WHERE id=1").run();
  current = {
    ...current,
    kind: 'possible_subscription',
    connectionId: 1,
    accountId: 'card',
    transactionIds: [1],
    amount: 20,
    usdAmount: 20,
    eurAmount: 18,
    date: '2026-11-03',
    purposeQuestion: true,
  };
  const item = prepare();
  await handleBankProposalCallback(request('purpose_manual', item.id, item.revision));
  expect(database.expenses.findByGroupId(1)).toHaveLength(0);
  expect(database.bankProposals.paymentFeedback(1)).toMatchObject([
    { externalId: 'charge-a', accountId: 'card', purpose: 'manual' },
  ]);
  expect(database.bankProposals.paymentFeedback(2)).toEqual([]);
  await handleBankProposalCallback(request('purpose_sub', item.id, item.revision));
  expect(database.bankProposals.paymentFeedback(1)[0]?.purpose).toBe('manual');
});
test('recording an uncertain charge does not confirm its subscription; purpose can be answered afterwards', async () => {
  raw.query("UPDATE bank_transactions SET account_id='card' WHERE id=1").run();
  current = {
    ...current,
    kind: 'possible_subscription',
    connectionId: 1,
    accountId: 'card',
    transactionIds: [1],
    amount: 20,
    usdAmount: 20,
    eurAmount: 18,
    date: '2026-11-03',
    purposeQuestion: true,
  };
  const item = prepare();
  await handleBankProposalCallback(request('record', item.id, item.revision));
  const recorded = database.bankProposals.find(item.id, 1);
  assert(recorded);
  expect(recorded.relation_state).toBe('pending');
  expect(database.bankProposals.confirmedSeries(1)).toEqual([]);
  await handleBankProposalCallback(request('purpose_once', item.id, recorded.revision));
  expect(database.expenses.findByGroupId(1)).toHaveLength(1);
  expect(database.bankProposals.paymentFeedback(1)[0]?.purpose).toBe('one_off');
  expect(database.bankProposals.find(item.id, 1)?.payload.kind).toBe('one_off');
});
