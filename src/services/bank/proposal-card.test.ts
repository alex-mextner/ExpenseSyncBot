// Visible financial facts, navigation and compact category selection on one Telegram card.
import { expect, test } from 'bun:test';
import type { BankProposalItem } from '../../database/bank-proposals.types';
import type { Category } from '../../database/types';
import { makeBankTransaction } from '../../test-utils/fixtures';
import { formatAmount } from '../currency/converter';
import { buildBankProposalCard } from './proposal-card';

function item(overrides: Partial<BankProposalItem> = {}): BankProposalItem {
  return {
    id: 1,
    group_id: 1,
    batch_id: 1,
    candidate_key: 'month:example',
    merchant_key: 'example',
    payload: {
      key: 'month:example',
      kind: 'monthly',
      merchantKey: 'example',
      merchantName: 'Example & Co',
      date: '2026-11-30',
      transactionIds: [1, 2],
      matchedTransactionIds: [3],
      amount: 35,
      currency: 'USD',
      usdAmount: 35,
      eurAmount: 32,
      reason: '',
      mcc: null,
    },
    source_hash: 'synthetic',
    revision: 4,
    status: 'pending',
    category_id: 1,
    category_candidates: [1, 2, 3],
    expense_id: null,
    ...overrides,
  };
}
const categories = [1, 2, 3, 4].map((id) => ({
  id,
  group_id: 1,
  name: `Category ${id}`,
  emoji: null,
  created_at: '',
})) as Category[];

test('monthly card shows the amount to record, position and remaining total without aggregation jargon', () => {
  const current = item();
  const card = buildBankProposalCard({
    items: [current, item({ id: 2, merchant_key: 'other' })],
    itemId: 1,
    categories,
    transactions: [],
    displayCurrency: 'USD',
  });
  expect(card.text).toContain('Неучтённые списания');
  expect(card.text).toContain('ноябрь');
  expect(card.text).toContain('1 из 2');
  expect(card.text).toContain('Example &amp; Co');
  expect(card.text).toContain('35');
  expect(card.text).toContain('70');
  expect(card.text).not.toMatch(/агрегир|одной записью|в комментар/);
  expect(
    card.reply_markup.inline_keyboard
      .flat()
      .find((button) => button.callback_data.includes(':record:'))?.text,
  ).toContain('35');
});

test('category suggestions appear only when the selector is open', () => {
  const input = {
    items: [item()],
    itemId: 1,
    categories,
    transactions: [],
    displayCurrency: 'USD' as const,
  };
  const normal = buildBankProposalCard(input);
  expect(
    normal.reply_markup.inline_keyboard.flat().filter((b) => b.callback_data.includes(':choose:')),
  ).toHaveLength(0);
  const selector = buildBankProposalCard({ ...input, categoryPage: -1 });
  expect(
    selector.reply_markup.inline_keyboard
      .flat()
      .filter((b) => b.callback_data.includes(':choose:')),
  ).toHaveLength(3);
  expect(
    selector.reply_markup.inline_keyboard.flat().some((b) => b.text.includes('Все категории')),
  ).toBe(true);
});

test('recorded items remain navigable but are excluded from the remaining total', () => {
  const first = item({ status: 'recorded', expense_id: 50 });
  const card = buildBankProposalCard({
    items: [first, item({ id: 2 })],
    itemId: 1,
    categories,
    transactions: [],
    displayCurrency: 'USD',
  });
  expect(card.text).toContain('Записано');
  expect(card.text).not.toContain('70');
  expect(
    card.reply_markup.inline_keyboard.flat().some((b) => b.callback_data.includes(':record:')),
  ).toBe(false);
  expect(
    card.reply_markup.inline_keyboard.flat().some((b) => b.callback_data.includes(':view:2:')),
  ).toBe(true);
});

test('all callbacks carry numeric IDs and revisions, not category or merchant names', () => {
  const card = buildBankProposalCard({
    items: [item()],
    itemId: 1,
    categories,
    transactions: [],
    displayCurrency: 'USD',
    categoryPage: 0,
  });
  for (const b of card.reply_markup.inline_keyboard.flat()) {
    expect(Buffer.byteLength(b.callback_data)).toBeLessThanOrEqual(64);
    expect(b.callback_data).not.toMatch(/Category|Example/);
  }
});

test('an amount change is expressed as evidence rather than a certain upgrade', () => {
  const current = item();
  current.payload.kind = 'amount_change';
  current.payload.reason = 'Раньше 20 USD, сейчас 10 USD';
  current.payload.amount = 10;
  const card = buildBankProposalCard({
    items: [current],
    itemId: 1,
    categories,
    transactions: [],
    displayCurrency: 'USD',
  });
  expect(card.text).toContain('Раньше 20 USD, сейчас 10 USD');
  expect(card.text).not.toMatch(/даунгрейд|апгрейд/);
});

test('refund detail explains the net amount without adding the credit to the expense claim', () => {
  const current = item();
  current.payload = {
    ...current.payload,
    transactionIds: [1],
    matchedTransactionIds: [],
    refundTransactionIds: [2],
    amount: 70,
    usdAmount: 70,
    eurAmount: 63,
  };
  const card = buildBankProposalCard({
    items: [current],
    itemId: 1,
    categories,
    displayCurrency: 'USD',
    transactions: [
      makeBankTransaction({ id: 1, date: '2026-11-03', amount: 100, currency: 'USD' }),
      makeBankTransaction({
        id: 2,
        date: '2026-11-05',
        amount: 30,
        currency: 'USD',
        sign_type: 'credit',
      }),
    ],
  });
  expect(card.text).toContain('70');
  expect(card.text).toContain('05.11 · −30.00 $ · возврат');
  expect(current.payload.transactionIds).toEqual([1]);
});

test('possible matches have a separate total and no Record button until reviewed', () => {
  const current = item();
  current.payload = {
    ...current.payload,
    reviewRequired: true,
    possibleMatches: [{ transactionId: 1, expenseIds: [] }],
  };
  const card = buildBankProposalCard({
    items: [current],
    itemId: 1,
    categories,
    transactions: [],
    displayCurrency: 'USD',
  });
  expect(card.text).toContain('Нужно сверить: 1 карточка · 35.00 $');
  expect(card.text).toContain('Осталось к записи: 0 мерчантов · 0.00 $');
  expect(
    card.reply_markup.inline_keyboard
      .flat()
      .some((button) => button.callback_data.includes(':record:')),
  ).toBe(false);
});

test('blocked mixed-currency evidence is visible without a fabricated total', () => {
  const current = item();
  current.payload = {
    ...current.payload,
    amount: null,
    eurAmount: null,
    usdAmount: null,
    reviewRequired: true,
    possibleMatches: [],
    nativeAmounts: [
      { currency: 'USD', amount: 10 },
      { currency: 'RSD', amount: 1000 },
    ],
  };
  const card = buildBankProposalCard({
    items: [current],
    itemId: 1,
    categories,
    transactions: [],
    displayCurrency: 'EUR',
  });
  expect(card.text).toContain('10.00 $ + 1000.00 RSD');
  expect(card.text).toContain('подтверждённый курс');
  expect(card.text).not.toContain('NaN');
  expect(
    card.reply_markup.inline_keyboard
      .flat()
      .some((button) => button.callback_data.includes(':record:')),
  ).toBe(false);
});

test('a first descriptor cue does not assert a known recurring schedule', () => {
  const current = item();
  current.payload = { ...current.payload, kind: 'subscription', recurrenceSource: 'descriptor' };
  const card = buildBankProposalCard({
    items: [current],
    itemId: 1,
    categories,
    transactions: [],
    displayCurrency: 'USD',
  });
  expect(card.text).toContain('Похоже на подписку');
  expect(card.text).not.toContain('Обычно');
});

test('refund totals do not pretend the subscription price changed and invoice pairs stay together', () => {
  const current = item();
  current.payload = {
    ...current.payload,
    kind: 'subscription',
    transactionIds: [1],
    matchedTransactionIds: [],
    amount: 70,
    grossAmount: 100,
    expectedAmount: 100,
    refundTransactionIds: [2],
  };
  const card = buildBankProposalCard({
    items: [current],
    itemId: 1,
    categories,
    displayCurrency: 'USD',
    transactions: [
      makeBankTransaction({
        id: 1,
        amount: 100,
        currency: 'USD',
        invoice_amount: null,
        invoice_currency: 'EUR',
        raw_data: '{"invoice_sum":3000,"invoice_currency":"RSD"}',
      }),
      makeBankTransaction({
        id: 2,
        amount: 30,
        currency: 'USD',
        sign_type: 'credit',
        invoice_amount: null,
        invoice_currency: null,
      }),
    ],
  });
  expect(card.text).not.toContain('Обычно:');
  expect(card.text).toContain(formatAmount(3000, 'RSD'));
  expect(card.text).not.toContain(formatAmount(3000, 'EUR'));
  expect(card.text).toContain('возврат');
  expect(
    card.reply_markup.inline_keyboard
      .flat()
      .find((button) => button.callback_data.includes(':record:'))?.text,
  ).toContain('70');
});

test('uncertain purpose is clarified inside the card independently of expense confirmation', () => {
  const current = item();
  current.payload = {
    ...current.payload,
    kind: 'possible_subscription',
    purposeQuestion: true,
    transactionIds: [1],
  };
  const card = buildBankProposalCard({
    items: [current],
    itemId: current.id,
    categories,
    transactions: [],
    displayCurrency: 'USD',
  });
  expect(card.text).toContain('Возможная подписка');
  expect(card.text).toContain('Что это за платёж?');
  const keys = card.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  for (const action of [
    'purpose_sub',
    'purpose_manual',
    'purpose_once',
    'purpose_unknown',
    'record',
  ])
    expect(keys.some((key) => key.includes(`:${action}:`))).toBe(true);
});
