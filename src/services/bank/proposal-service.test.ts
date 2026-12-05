// Real repository runtime checks; category/Telegram/Sheets transports remain offline.
import { afterAll, afterEach, beforeEach, expect, mock, setSystemTime, test } from 'bun:test';
import { createTestDb } from '../../test-utils/db';
import { createMockLogger } from '../../test-utils/mocks/logger';
import type { BankProposalCandidate, BankProposalInput } from './subscription-types';

const log = createMockLogger();
mock.module('../../utils/logger', () => ({ createLogger: () => log }));
let proposals: BankProposalCandidate[] = [];
let months: BankProposalCandidate[] = [];
let observed: BankProposalInput | undefined;
mock.module('./subscription-detection', () => ({
  analyzeBankProposals: (input: BankProposalInput) => {
    observed = input;
    return { subscriptions: proposals, monthly: months, diagnostics: [] };
  },
}));
const rank = mock(async () => ({
  candidates: [{ categoryId: 1, name: 'Tools', source: 'history' }],
  jevStatus: 'not_needed',
  lookupStatus: 'not_needed',
}));
mock.module('./category-ranking', () => ({ suggestMerchantCategories: rank }));
const send = mock(async (): Promise<{ message_id: number } | null> => ({ message_id: 900 }));
const edit = mock(async () => undefined);
const contexts: { chat: number; thread: number | null }[] = [];
mock.module('./telegram-sender', () => ({
  sendMessage: send,
  editMessageText: edit,
  withChatContext: async (chat: number, thread: number | null, run: () => Promise<unknown>) => {
    contexts.push({ chat, thread });
    return run();
  },
}));
mock.module('./proposal-fx', () => ({
  ensureBankProposalFxForMonth: async () => ({ status: 'ready', stored: 0, missingQuotes: 0 }),
  persistCurrentBankFx: () => 0,
}));
mock.module('./proposal-sheet-delivery', () => ({
  flushBankProposalSheetDelivery: async () => undefined,
}));

const { DatabaseService } = await import('../../database');
const raw = createTestDb();
const database = new DatabaseService(raw);
mock.module('../../database', () => ({ database }));
const { processBankProposals } = await import('./proposal-service');

beforeEach(() => {
  raw.exec('DELETE FROM groups');
  raw.exec(`INSERT INTO groups(id,telegram_group_id,active_topic_id) VALUES(1,-1001,7),(2,-1002,8);
    INSERT INTO categories(id,group_id,name) VALUES(1,1,'Tools');
    INSERT INTO bank_connections(id,group_id,bank_name,display_name,status,panel_message_thread_id)
      VALUES(1,1,'test','Test','active',7);
    INSERT INTO bank_transactions(id,connection_id,external_id,date,amount,currency,merchant,raw_data)
      VALUES(1,1,'late-settlement','2026-11-25',20,'USD','Example','{"hold":true}');`);
  proposals = [];
  months = [];
  observed = undefined;
  send.mockReset();
  send.mockResolvedValue({ message_id: 900 });
  edit.mockReset();
  rank.mockClear();
  contexts.length = 0;
  log.error.mockClear();
  log.warn.mockClear();
  setSystemTime(new Date('2026-12-04T10:00:00Z'));
});
afterEach(() => setSystemTime());
afterAll(() => raw.close());

function candidate(): BankProposalCandidate {
  return {
    key: 'charge:1:late-settlement',
    kind: 'subscription',
    connectionId: 1,
    accountId: 'card',
    merchantKey: 'example',
    merchantName: 'Example',
    date: '2026-11-25',
    transactionIds: [1],
    matchedTransactionIds: [],
    evidenceTransactionIds: [],
    refundTransactionIds: [],
    reviewRequired: false,
    possibleExpenseIds: [],
    possibleMatches: [],
    amount: 20,
    currency: 'USD',
    usdAmount: 20,
    eurAmount: 18,
    reason: '',
    mcc: null,
    seriesKey: 'monthly-example',
    anchorDay: 25,
    intervalMonths: 1,
  };
}

test('disabled proposals send nothing and do not call category models', async () => {
  proposals = [candidate()];
  await processBankProposals(1);
  expect(send).not.toHaveBeenCalled();
  expect(rank).not.toHaveBeenCalled();
  expect(log.error).not.toHaveBeenCalled();
});

test('a late hold settled after activation is offered exactly once even with an old row ID', async () => {
  database.bankProposals.setEnabled(1, true, 'Europe/Belgrade');
  proposals = [candidate()];
  await processBankProposals(1);
  expect(send).not.toHaveBeenCalled();
  raw.exec(`UPDATE bank_transactions SET booking_origin = 'live', booked_at = '2026-12-04T10:05:00.000Z',
    raw_data = '{"hold":false}' WHERE id = 1`);
  setSystemTime(new Date('2026-12-04T10:10:00Z'));
  await processBankProposals(1);
  await processBankProposals(1);
  expect(send).toHaveBeenCalledTimes(1);
  expect(contexts).toContainEqual({ chat: -1001, thread: 7 });
  expect(log.error).not.toHaveBeenCalled();
});

test('an uncertain send is not repeated by the next cycle', async () => {
  database.bankProposals.setEnabled(1, true, 'Europe/Belgrade');
  proposals = [candidate()];
  raw.exec(`UPDATE bank_transactions SET booking_origin = 'live', booked_at = '2026-12-04T10:05:00.000Z',
    raw_data = '{"hold":false}' WHERE id = 1`);
  send.mockResolvedValue(null);
  await processBankProposals(1, new Date('2026-12-04T10:10:00Z'));
  await processBankProposals(1, new Date('2026-12-04T10:15:00Z'));
  expect(send).toHaveBeenCalledTimes(1);
  expect(
    database.bankProposals.ensureBatch(1, 'live:charge:1:late-settlement', 7).delivery_state,
  ).toBe('unknown');
});

test('month-end selection uses the group calendar instead of the server UTC month', async () => {
  setSystemTime(new Date('2026-11-30T23:30:00Z'));
  database.bankProposals.setEnabled(1, true, 'Europe/Belgrade');
  months = [{ ...candidate(), key: 'monthly:2026-11:example', kind: 'monthly' }];
  raw.exec(
    `UPDATE bank_transactions SET booked_at = '2026-11-25T10:00:00.000Z', raw_data='{"hold":false}'`,
  );
  await processBankProposals(1);
  expect(observed?.asOf).toBe('2026-12-01');
  expect(observed?.month).toBe('2026-11');
  expect(send).toHaveBeenCalledTimes(1);
});

test('a candidate cannot use another group bank source', async () => {
  database.bankProposals.setEnabled(2, true, 'Europe/Belgrade');
  months = [{ ...candidate(), key: 'monthly:2026-11:foreign', kind: 'monthly' }];
  await processBankProposals(2);
  expect(send).not.toHaveBeenCalled();
});

test('a late monthly residual remains actionable after an earlier expense and updates the same card', async () => {
  database.bankProposals.setEnabled(1, true, 'Europe/Belgrade');
  raw.exec(`INSERT INTO users(id,telegram_id,group_id) VALUES(1,11,1);
    UPDATE bank_transactions SET booked_at='2026-11-25T10:00:00Z',raw_data='{"hold":false}' WHERE id=1;`);
  months = [{ ...candidate(), key: 'monthly:2026-11:example:sources:1', kind: 'monthly' }];
  await processBankProposals(1);
  const batch = database.bankProposals.ensureBatch(1, 'monthly:2026-11:topic:7', 7);
  const first = database.bankProposals.list(batch.id, 1)[0];
  if (!first) throw new Error('Expected first monthly card');
  database.bankProposals.confirm(
    first.id,
    1,
    first.revision,
    900,
    7,
    () => months[0] ?? null,
    (payload, category) =>
      database.expenses.create({
        group_id: 1,
        user_id: 1,
        date: payload.date,
        category,
        comment: 'Synthetic monthly expense',
        amount: 20,
        currency: 'USD',
        eur_amount: 18,
      }).id,
  );
  raw.exec(`INSERT INTO bank_transactions(id,connection_id,external_id,date,amount,currency,merchant,raw_data,booked_at)
    VALUES(2,1,'late-monthly','2026-11-30',15,'USD','Example','{"hold":false}','2026-12-04T10:05:00Z');`);
  months = [
    {
      ...candidate(),
      key: 'monthly:2026-11:example:sources:2',
      kind: 'monthly',
      date: '2026-11-30',
      transactionIds: [2],
      matchedTransactionIds: [1],
      amount: 15,
      usdAmount: 15,
      eurAmount: 13.5,
    },
  ];
  await processBankProposals(1);
  const items = database.bankProposals.list(batch.id, 1);
  expect(items.map((item) => item.status)).toEqual(['recorded', 'pending']);
  expect(items[1]?.payload.transactionIds).toEqual([2]);
  expect(send).toHaveBeenCalledTimes(1);
  expect(edit).toHaveBeenCalledTimes(1);
  expect(database.expenses.findByGroupId(1)).toHaveLength(1);
});
