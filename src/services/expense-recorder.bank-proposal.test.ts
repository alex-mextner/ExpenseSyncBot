// The bank-proposal recorder participates in SQLite without issuing an external append.
import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { ExpenseRepository } from '../database/repositories/expense.repository';
import { createTestDb } from '../test-utils/db';
import { recordBankProposalExpense } from './expense-recorder';

let db: Database;
beforeEach(() => {
  db = createTestDb();
  db.exec(`INSERT INTO groups(id,telegram_group_id) VALUES(1,-1001);
    INSERT INTO users(id,telegram_id,group_id) VALUES(1,11,1);`);
});
afterEach(() => db.close());

const data = {
  date: '2026-11-30',
  category: 'Tools',
  comment: 'Example\n03.11 — 20 USD',
  amount: 20,
  currency: 'USD' as const,
};

test('a local bank confirmation stores the supplied dated EUR evidence exactly', () => {
  const expense = recordBankProposalExpense(new ExpenseRepository(db), 1, 1, data, 18.25);
  expect(expense).toMatchObject({
    amount: 20,
    currency: 'USD',
    eur_amount: 18.25,
    comment: data.comment,
  });
});

test('the parent transaction can roll back the bank expense with the rest of its claim', () => {
  expect(() =>
    db.transaction(() => {
      recordBankProposalExpense(new ExpenseRepository(db), 1, 1, data, 18.25);
      throw new Error('Synthetic link failure');
    })(),
  ).toThrow('Synthetic link failure');
  expect(db.query('SELECT COUNT(*) AS n FROM expenses').get()).toEqual({ n: 0 });
});

test('unknown or nonfinite monetary values cannot become a bank expense', () => {
  expect(() =>
    recordBankProposalExpense(new ExpenseRepository(db), 1, 1, data, Number.NaN),
  ).toThrow();
  expect(() =>
    recordBankProposalExpense(new ExpenseRepository(db), 1, 1, { ...data, amount: -1 }, 1),
  ).toThrow();
});
