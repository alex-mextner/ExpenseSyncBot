import { expect, test } from 'bun:test';
import { analyze, series, tx } from './subscription-test-fixtures';
import type { BankPaymentFeedback } from './subscription-types';

const manual: BankPaymentFeedback = {
  connectionId: 1,
  accountId: 'card-a',
  merchantKey: 'mobile topup',
  currency: 'USD',
  externalId: 'bank-1',
  sourceDate: '2026-01-03',
  observedAt: '2026-01-04T10:00:00Z',
  purpose: 'manual',
};
test('explicit manual top-ups remain expenses without being learned as subscription schedules', () => {
  const transactions = [
    tx(1, '2026-01-03', 12, { merchant: 'Mobile Topup', mcc: 4814 }),
    tx(2, '2026-02-17', 18, { merchant: 'Mobile Topup', mcc: 4814 }),
    tx(3, '2026-03-24', 21, { merchant: 'Mobile Topup', mcc: 4814 }),
    tx(4, '2026-03-25', 25, { merchant: 'Mobile Topup other', mcc: 4814 }),
  ];
  const result = analyze(transactions, { paymentFeedback: [manual] });
  expect(result.subscriptions.map((c) => [c.kind, c.transactionIds])).toEqual([
    ['manual_payment', [1]],
    ['manual_payment', [2]],
    ['manual_payment', [3]],
  ]);
  expect(result.monthly.find((c) => c.transactionIds.includes(3))?.amount).toBe(21);
  expect(result.subscriptions.every((c) => !c.purposeQuestion)).toBe(true);
});
test('manual scope does not leak across accounts, descriptors or dates before user confirmation', () => {
  const transactions = [
    tx(1, '2026-01-03', 12, { merchant: 'Mobile Topup', mcc: 4814 }),
    tx(2, '2026-02-17', 18, { merchant: 'Mobile Topup', mcc: 4814 }),
  ];
  const future = { ...manual, observedAt: '2026-03-01' };
  expect(
    analyze(transactions, { paymentFeedback: [future], asOf: '2026-02-20', month: '2026-02' })
      .subscriptions,
  ).toEqual([]);
  expect(
    analyze(transactions, { paymentFeedback: [{ ...manual, accountId: 'card-b' }] }).subscriptions,
  ).toEqual([]);
});
test('one-off decisions only apply to one payment; they do not suppress the merchant month-end total', () => {
  const transactions = [tx(1, '2026-03-01', 22), tx(2, '2026-03-23', 24)];
  const answer: BankPaymentFeedback = {
    ...manual,
    merchantKey: 'example software',
    sourceDate: '2026-03-01',
    observedAt: '2026-03-02',
    purpose: 'one_off',
  };
  const result = analyze(transactions, { paymentFeedback: [answer] });
  expect(result.subscriptions.map((c) => [c.kind, c.transactionIds])).toEqual([['one_off', [1]]]);
  expect(result.monthly[0]?.amount).toBe(46);
});
test('known subscription purpose supports the next regular charge without inventing a contract link', () => {
  const transactions = [tx(1, '2026-01-03'), tx(2, '2026-02-03')];
  const result = analyze(transactions, {
    paymentFeedback: [{ ...manual, merchantKey: 'example software', purpose: 'subscription' }],
  });
  expect(result.subscriptions.find((c) => c.transactionIds.includes(2))).toMatchObject({
    kind: 'subscription',
    recurrenceSource: 'calendar',
    purposeQuestion: true,
  });
});
test('a missed monthly cycle does not erase fixed-price evidence; off-phase purchases do not qualify', () => {
  const transactions = [tx(1, '2026-01-03'), tx(2, '2026-03-03'), tx(3, '2026-04-03')];
  const result = analyze(transactions);
  expect(result.subscriptions.find((c) => c.transactionIds.includes(3))).toMatchObject({
    kind: 'subscription',
    purposeQuestion: true,
  });
  const noisy = analyze([...transactions, tx(4, '2026-02-17')]);
  expect(noisy.subscriptions.some((c) => c.transactionIds.includes(3))).toBe(false);
});
test('generic provider metadata asks about plausible plan changes, not cheap API refills', () => {
  const transactions = [
    tx(1, '2026-01-03', 100, { merchant: 'ACME SOFTWARE SUB' }),
    tx(2, '2026-02-03', 100, { merchant: 'ACME SOFTWARE SUB' }),
    tx(3, '2026-02-15', 10, { merchant: 'ACME' }),
    tx(4, '2026-02-16', 10, { merchant: 'ACME' }),
    tx(5, '2026-02-17', 160, { merchant: 'ACME' }),
  ];
  const result = analyze(transactions);
  expect(
    result.subscriptions.some((c) => c.transactionIds.includes(3) || c.transactionIds.includes(4)),
  ).toBe(false);
  expect(result.subscriptions.find((c) => c.transactionIds.includes(5))).toMatchObject({
    kind: 'possible_subscription',
    purposeQuestion: true,
  });
  expect(result.subscriptions.find((c) => c.transactionIds.includes(5))?.seriesKey).toBeUndefined();
});
test('a period suffix on a digital service is an explicit question, not an asserted contract', () => {
  const result = analyze([tx(1, '2026-03-05', 21, { merchant: 'Example service 01M', mcc: 5818 })]);
  expect(result.subscriptions[0]).toMatchObject({
    kind: 'possible_subscription',
    purposeQuestion: true,
  });
  expect(result.subscriptions[0]?.intervalMonths).toBeUndefined();
});

test('feedback ordering uses real timestamps rather than timezone offset text', () => {
  const transactions = [
    tx(1, '2026-01-03', 12, { merchant: 'Mobile Topup' }),
    tx(2, '2026-02-03', 14, { merchant: 'Mobile Topup' }),
    tx(3, '2026-04-03', 16, { merchant: 'Mobile Topup' }),
  ];
  const result = analyze(transactions, {
    paymentFeedback: [
      { ...manual, observedAt: '2026-03-01T12:00:00Z' },
      {
        ...manual,
        externalId: 'bank-2',
        sourceDate: '2026-02-03',
        observedAt: '2026-03-01T13:00:00+02:00',
        purpose: 'subscription',
      },
    ],
  });
  expect(result.subscriptions.find((c) => c.transactionIds.includes(3))?.kind).toBe(
    'manual_payment',
  );
});
test('gapped monthly detection cannot borrow an annual subscription payment', () => {
  const result = analyze([tx(1, '2026-01-03'), tx(2, '2026-03-03'), tx(3, '2026-04-03')], {
    confirmedSeries: [
      {
        ...series,
        intervalMonths: 12,
        lastTransactionDate: '2026-01-03',
        sourceExternalId: 'bank-1',
      },
    ],
  });
  expect(
    result.subscriptions.some((c) => c.transactionIds.includes(3) && c.kind === 'subscription'),
  ).toBe(false);
});
