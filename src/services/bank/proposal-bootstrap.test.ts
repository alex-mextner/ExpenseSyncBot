// Private baseline import has a read-only preview and preserves existing expense links.
import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createTestDb } from '../../test-utils/db';
import { bootstrapBankProposals } from './proposal-bootstrap';

let db: Database;
beforeEach(() => {
  db = createTestDb();
  db.exec(`INSERT INTO groups(id,telegram_group_id)VALUES(1,-1001),(2,-1002);
    INSERT INTO users(id,telegram_id,group_id)VALUES(1,11,1);
    INSERT INTO bank_connections(id,group_id,bank_name,display_name)VALUES(1,1,'test','Test');
    INSERT INTO bank_accounts(connection_id,account_id,title,currency,balance)VALUES(1,'card','Card','USD',100);`);
});
afterEach(() => db.close());
function input() {
  return {
    version: 1,
    groupId: 1,
    telegramGroupId: -1001,
    sourceConnectionId: 1,
    observedAt: '2026-11-30T12:00:00Z',
    historyFrom: '2026-09-01',
    transactions: [
      {
        id: 999,
        connection_id: 1,
        external_id: 'synthetic',
        account_id: 'card',
        date: '2026-11-03',
        amount: 20,
        currency: 'USD',
        sign_type: 'debit',
        raw_data: '{"hold":false}',
        matched_expense_id: 999,
        status: 'confirmed',
      },
    ],
    confirmedSeries: [],
    reconciliationHints: [],
    rates: [],
  };
}
test('dry-run produces counts without creating history, settings or expenses', () => {
  expect(bootstrapBankProposals(db, input())).toMatchObject({
    mode: 'dry-run',
    newTransactions: 1,
    notificationsEnabled: false,
  });
  for (const table of ['bank_transactions', 'bank_proposal_settings', 'expenses']) {
    expect(db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n).toBe(0);
  }
});
test('apply imports only historical evidence and ignores supplied accounting claims and IDs', () => {
  bootstrapBankProposals(db, input(), true);
  expect(
    db.query('SELECT id,status,booking_origin,matched_expense_id FROM bank_transactions').get(),
  ).toEqual({ id: 1, status: 'pending', booking_origin: 'historical', matched_expense_id: null });
  expect(db.query('SELECT COUNT(*) AS n FROM expenses').get()).toEqual({ n: 0 });
});
test('scope mismatch and foreign expense references fail before any mutation', () => {
  expect(() => bootstrapBankProposals(db, { ...input(), telegramGroupId: -1002 }, true)).toThrow(
    'target group',
  );
  expect(() =>
    bootstrapBankProposals(
      db,
      {
        ...input(),
        reconciliationHints: [
          {
            connectionId: 1,
            externalId: 'synthetic',
            possibleExpenseIds: [999],
            evidenceAt: '2026-11-30',
            source: 'audit',
          },
        ],
      },
      true,
    ),
  ).toThrow('outside its group');
  expect(db.query('SELECT COUNT(*) AS n FROM bank_transactions').get()).toEqual({ n: 0 });
});
test('reviewed metadata preserves a recorded expense and bank identity', () => {
  db.exec(`INSERT INTO expenses(id,group_id,user_id,date,category,comment,amount,currency,eur_amount)
    VALUES(1,1,1,'2026-11-03','Tools','Existing',20,'USD',18);
    INSERT INTO bank_transactions(id,connection_id,external_id,account_id,date,amount,currency,raw_data,status,matched_expense_id)
    VALUES(8,1,'synthetic','card','2026-11-03',20,'USD','{}','confirmed',1);`);
  bootstrapBankProposals(db, input(), true);
  expect(
    db.query('SELECT id,status,matched_expense_id,raw_data FROM bank_transactions').get(),
  ).toEqual({ id: 8, status: 'confirmed', matched_expense_id: 1, raw_data: '{"hold":false}' });
});

test('owner-confirmed manual payment feedback is scoped, previewed and imported without changing expenses', () => {
  const base = input();
  const reviewed = {
    ...base,
    transactions: base.transactions.map((tx) => ({ ...tx, merchant: 'Mobile Topup' })),
    paymentFeedback: [
      {
        connectionId: 1,
        accountId: 'card',
        merchantKey: 'mobile topup',
        currency: 'USD',
        externalId: 'synthetic',
        sourceDate: '2026-11-03',
        observedAt: '2026-11-29T12:00:00Z',
        purpose: 'manual',
      },
    ],
  };
  expect(bootstrapBankProposals(db, reviewed)).toMatchObject({
    paymentFeedback: 1,
    notificationsEnabled: false,
  });
  expect(db.query('SELECT COUNT(*) AS n FROM bank_payment_feedback').get()).toEqual({ n: 0 });
  expect(() =>
    bootstrapBankProposals(
      db,
      {
        ...reviewed,
        paymentFeedback: reviewed.paymentFeedback.map((a) => ({ ...a, accountId: 'foreign' })),
      },
      true,
    ),
  ).toThrow('feedback source');
  bootstrapBankProposals(db, reviewed, true);
  expect(db.query('SELECT COUNT(*) AS n FROM bank_payment_feedback').get()).toEqual({ n: 1 });
  expect(db.query('SELECT COUNT(*) AS n FROM expenses').get()).toEqual({ n: 0 });
});

test('older feedback with a different timezone offset cannot replace a newer decision', () => {
  const base = input();
  const reviewed = {
    ...base,
    transactions: base.transactions.map((tx) => ({ ...tx, merchant: 'Mobile Topup' })),
  };
  const answer = {
    connectionId: 1,
    accountId: 'card',
    merchantKey: 'mobile topup',
    currency: 'USD',
    externalId: 'synthetic',
    sourceDate: '2026-11-03',
    observedAt: '2026-11-29T12:00:00Z',
    purpose: 'subscription',
  };
  bootstrapBankProposals(db, { ...reviewed, paymentFeedback: [answer] }, true);
  bootstrapBankProposals(
    db,
    {
      ...reviewed,
      paymentFeedback: [{ ...answer, observedAt: '2026-11-29T13:00:00+02:00', purpose: 'manual' }],
    },
    true,
  );
  expect(
    db
      .query("SELECT json_extract(payload_json,'$.purpose') AS purpose FROM bank_payment_feedback")
      .get(),
  ).toEqual({ purpose: 'subscription' });
});
