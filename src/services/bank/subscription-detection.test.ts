// Deterministic subscription and reconciliation tests; all merchants and money are synthetic.
import { describe, expect, it } from 'bun:test';
import { account, analyze, expense, series, tx } from './subscription-test-fixtures';

describe('analyzeBankProposals', () => {
  it('discovers two independent monthly series at the same provider', () => {
    const result = analyze([
      tx(1, '2026-01-03'),
      tx(2, '2026-01-17', 49),
      tx(3, '2026-02-03'),
      tx(4, '2026-02-17', 49),
      tx(5, '2026-03-03'),
      tx(6, '2026-03-17', 49),
    ]);
    expect(result.subscriptions.map((x) => x.transactionIds)).toEqual([[5], [6]]);
    expect(new Set(result.subscriptions.map((x) => x.seriesKey)).size).toBe(2);
  });

  it('uses original invoice currency so exchange rates do not create price changes', () => {
    const result = analyze([
      tx(1, '2026-01-14', 7.1, { invoice_amount: 720, invoice_currency: 'RSD' }),
      tx(2, '2026-02-14', 6.9, { invoice_amount: 720, invoice_currency: 'RSD' }),
      tx(3, '2026-03-14', 7.5, { invoice_amount: 720, invoice_currency: 'RSD' }),
    ]);
    expect(result.subscriptions[0]).toMatchObject({
      kind: 'subscription',
      amount: 720,
      currency: 'RSD',
      usdAmount: 7.5,
    });
  });

  it('finds a subscription inside a merchant with frequent unrelated purchases', () => {
    const result = analyze([
      tx(1, '2026-01-24', 4, { merchant: 'Example Delivery' }),
      tx(2, '2026-02-24', 4, { merchant: 'Example Delivery' }),
      tx(3, '2026-03-24', 4, { merchant: 'Example Delivery' }),
      ...[8, 10, 16].map((d, i) =>
        tx(10 + i, `2026-03-${d.toString().padStart(2, '0')}`, 12 + i * 7, {
          merchant: 'Example Delivery',
        }),
      ),
    ]);
    expect(result.subscriptions.map((x) => x.transactionIds)).toEqual([[3]]);
  });

  it('ignores holds, unknown settlement, transfers, excluded accounts and future payments', () => {
    const result = analyze(
      [
        tx(1, '2026-03-01', 30, { raw_data: '{"hold":true}' }),
        tx(2, '2026-03-02', 30, { raw_data: '{}' }),
        tx(3, '2026-03-03', 30, { raw_data: '{"hold":false,"own_transfer":{}}' }),
        tx(4, '2026-03-04', 30, { account_id: 'excluded' }),
        tx(5, '2026-05-01', 30),
      ],
      { accounts: [account, { ...account, id: 2, account_id: 'excluded', is_excluded: 1 }] },
    );
    expect(result.subscriptions).toEqual([]);
    expect(result.monthly).toEqual([]);
    expect(result.diagnostics.some((x) => x.code === 'unknown_settlement')).toBe(true);
  });

  it('does not infer a series from future transactions', () => {
    const history = [tx(1, '2026-01-03'), tx(2, '2026-02-03'), tx(3, '2026-03-03')];
    expect(analyze(history, { asOf: '2026-02-03', month: '2026-01' }).subscriptions).toEqual([]);
    expect(analyze(history).subscriptions.map((x) => x.transactionIds)).toEqual([[3]]);
  });

  it('handles calendar month ends including February', () => {
    const result = analyze([tx(1, '2026-01-31'), tx(2, '2026-02-28'), tx(3, '2026-03-31')]);
    expect(result.subscriptions.map((x) => x.transactionIds)).toEqual([[3]]);
  });

  it('reports changed amounts factually and keeps off-cycle charges separate', () => {
    const result = analyze([tx(1, '2026-03-03', 12), tx(2, '2026-03-17', 37)], {
      confirmedSeries: [series],
    });
    expect(result.subscriptions.map((x) => x.kind)).toEqual(['amount_change', 'off_cycle']);
    expect(result.subscriptions[0]?.reason).not.toMatch(/downgrade|upgrade|даунгрейд|апгрейд/i);
  });

  it('never uses a confirmed series before its evidence was available', () => {
    const result = analyze([tx(1, '2026-01-03')], {
      asOf: '2026-01-03',
      month: '2025-12',
      confirmedSeries: [{ ...series, confirmedAt: '2026-02-01' }],
    });
    expect(result.subscriptions).toEqual([]);
  });

  it('excludes existing matches, deduplicates source IDs and uses only residual monthly charges', () => {
    const result = analyze(
      [
        tx(1, '2026-03-04', 16, { matched_expense_id: 101, status: 'confirmed' }),
        tx(2, '2026-03-10', 8),
        tx(3, '2026-03-18', 7),
        tx(4, '2026-03-18', 7, { external_id: 'bank-3' }),
      ],
      { expenses: [expense(101, 16, '2026-03-04', 'Example Software')] },
    );
    expect(result.monthly).toHaveLength(1);
    expect(result.monthly[0]).toMatchObject({
      amount: 15,
      usdAmount: 15,
      transactionIds: [2, 3],
      matchedTransactionIds: [1],
    });
  });

  it('requires a closed month and a residual total strictly over ten dollars', () => {
    expect(analyze([tx(1, '2026-03-03', 10)]).monthly).toEqual([]);
    expect(analyze([tx(1, '2026-03-03', 10.01)]).monthly[0]?.amount).toBe(10.01);
    expect(analyze([tx(1, '2026-03-03', 100)], { asOf: '2026-03-31' }).monthly).toEqual([]);
  });

  it('nets an explicitly linked partial refund before the monthly threshold', () => {
    const result = analyze([
      tx(1, '2026-03-05', 30),
      tx(2, '2026-03-12', 22, {
        sign_type: 'credit',
        raw_data: '{"hold":false,"refund_of_external_id":"bank-1"}',
      }),
    ]);
    expect(result.monthly).toEqual([]);
  });

  it('suppresses a merchant with an ambiguous refund rather than overstating spending', () => {
    const result = analyze([
      tx(1, '2026-03-05', 30),
      tx(2, '2026-03-12', 7, { sign_type: 'credit' }),
    ]);
    expect(result.monthly).toEqual([]);
    expect(result.diagnostics.some((x) => x.code === 'ambiguous_refund')).toBe(true);
  });

  it('requires visible reconciliation before recording a plausible existing manual expense', () => {
    const result = analyze([tx(1, '2026-03-05', 30)], {
      expenses: [expense(101, 30, '2026-03-06', 'Example Software renewal')],
    });
    expect(result.monthly[0]).toMatchObject({ reviewRequired: true, possibleExpenseIds: [101] });
    expect(result.diagnostics.some((x) => x.code === 'possible_existing_expense')).toBe(true);
  });

  it('uses dated exchange observations and never treats an unknown currency as euros', () => {
    const payment = tx(1, '2026-03-05', 15, { currency: 'GBP' });
    expect(
      analyze([payment], {
        rates: [{ date: '2026-04-04', currency: 'GBP', usdPerUnit: 1.2, source: 'test' }],
      }).monthly[0],
    ).toMatchObject({ reviewRequired: true, usdAmount: null, eurAmount: null });
    const result = analyze([payment], {
      rates: [
        { date: '2026-03-05', currency: 'GBP', usdPerUnit: 1.2, source: 'test' },
        { date: '2026-03-05', currency: 'EUR', usdPerUnit: 1.1, source: 'test' },
      ],
    });
    expect(result.monthly[0]).toMatchObject({
      amount: 15,
      currency: 'GBP',
      usdAmount: 18,
      eurAmount: 16.36,
    });
  });

  it('keeps cross-account payments separate and exposes a two-cycle evaluation setting', () => {
    const result = analyze(
      [tx(1, '2026-02-03'), tx(2, '2026-03-03'), tx(3, '2026-03-03', 24, { account_id: 'card-b' })],
      { minimumOccurrences: 2, accounts: [account, { ...account, id: 2, account_id: 'card-b' }] },
    );
    expect(result.subscriptions.map((x) => x.transactionIds)).toEqual([[2]]);
  });
  it('keeps recognized but unrecorded renewals in the month-end residual', () => {
    const result = analyze([tx(1, '2026-01-03'), tx(2, '2026-02-03'), tx(3, '2026-03-03')]);
    expect(result.subscriptions[0]?.transactionIds).toEqual([3]);
    expect(result.monthly[0]?.transactionIds).toEqual([3]);
  });

  it('keeps the intended month-end anchor when booking slips into the next month', () => {
    const result = analyze([tx(1, '2026-01-31'), tx(2, '2026-03-01'), tx(3, '2026-03-31')]);
    expect(result.subscriptions.map((p) => p.transactionIds)).toEqual([[3]]);
  });

  it('continues a changed-price calendar hypothesis without asserting an upgrade', () => {
    const result = analyze(
      [
        tx(1, '2026-01-03'),
        tx(2, '2026-02-03'),
        tx(3, '2026-03-03'),
        tx(4, '2026-04-03', 12),
        tx(5, '2026-05-03', 12),
      ],
      { asOf: '2026-05-04', month: '2026-04' },
    );
    expect(result.subscriptions.map((p) => [p.transactionIds[0], p.kind])).toEqual([
      [3, 'subscription'],
      [4, 'amount_change'],
      [5, 'subscription'],
    ]);
  });

  it('prefers explicitly linked actual EUR settlement and respects its availability date', () => {
    const transactions = [tx(1, '2026-03-03', 30)];
    const settlementEvidence = [
      {
        connectionId: 1,
        externalId: 'bank-1',
        currency: 'EUR' as const,
        amount: 27.42,
        date: '2026-03-05',
        source: 'bank:purchaseMovementId',
      },
    ];
    expect(analyze(transactions, { settlementEvidence }).monthly[0]?.eurAmount).toBe(27.42);
    const seed = { ...series, expectedAmount: 30 };
    expect(
      analyze(transactions, { settlementEvidence, confirmedSeries: [seed], asOf: '2026-03-04' })
        .subscriptions[0]?.eurAmount,
    ).toBeNull();
  });

  it('aggregates multiple native currencies into one EUR merchant expense with dated evidence', () => {
    const result = analyze(
      [tx(1, '2026-03-03', 20), tx(2, '2026-03-04', 30, { currency: 'EUR' })],
      {
        rates: [
          { date: '2026-03-03', currency: 'EUR', usdPerUnit: 1.25, source: 'official' },
          { date: '2026-03-04', currency: 'EUR', usdPerUnit: 1.1, source: 'official' },
        ],
      },
    );
    expect(result.monthly).toHaveLength(1);
    expect(result.monthly[0]).toMatchObject({
      currency: 'EUR',
      amount: 46,
      eurAmount: 46,
      usdAmount: 53,
    });
  });

  it('recognizes a unique variable-price calendar series after three observed cycles', () => {
    const result = analyze([
      tx(1, '2026-01-03', 200),
      tx(2, '2026-02-03', 145),
      tx(3, '2026-03-03', 236),
    ]);
    expect(result.subscriptions.map((p) => [p.transactionIds[0], p.kind])).toEqual([
      [3, 'subscription'],
    ]);
  });

  it('abstains from a variable-price continuation when two same-phase series compete', () => {
    const result = analyze([
      tx(1, '2026-01-03', 20),
      tx(2, '2026-01-04', 40),
      tx(3, '2026-02-03', 20),
      tx(4, '2026-02-04', 40),
      tx(5, '2026-03-03', 30),
    ]);
    expect(result.subscriptions).toEqual([]);
  });

  it('normalizes audited exact legal-entity aliases while keeping other products separate', () => {
    const result = analyze([
      tx(1, '2026-01-08', 8, { merchant: 'NETFLIX.COM', mcc: 4899 }),
      tx(2, '2026-02-08', 8, { merchant: 'NETFLIX INTERNATIONAL B.V', mcc: 4899 }),
      tx(3, '2026-03-08', 8, { merchant: 'NETFLIX INTERNATIONAL B.V', mcc: 4899 }),
    ]);
    expect(result.subscriptions[0]?.evidenceTransactionIds).toEqual([1, 2, 3]);
  });

  it('does not mistake repeat-payment UI actions for a subscription flag', () => {
    const result = analyze([
      tx(1, '2026-03-01', 30, {
        raw_data: '{"hold":false,"repeatTransaction":true,"setAutomaticTransfer":true}',
      }),
    ]);
    expect(result.subscriptions).toEqual([]);
  });

  it('does not promote alternating long and short prepaid top-up gaps into a calendar series', () => {
    const result = analyze(
      [tx(1, '2026-06-28', 7), tx(2, '2026-07-31', 15), tx(3, '2026-08-25', 10)],
      { asOf: '2026-09-04', month: '2026-08' },
    );
    expect(result.subscriptions).toEqual([]);
  });

  it('can infer quarterly and annual calendars when enough history is supplied', () => {
    const quarterly = analyze([tx(1, '2026-01-31'), tx(2, '2026-04-30'), tx(3, '2026-07-31')], {
      asOf: '2026-08-04',
      month: '2026-07',
    });
    expect(quarterly.subscriptions[0]?.intervalMonths).toBe(3);
    const annual = analyze([tx(1, '2024-02-28'), tx(2, '2025-02-28'), tx(3, '2026-02-28')]);
    expect(annual.subscriptions[0]?.intervalMonths).toBe(12);
  });

  it('requires stronger evidence for variable-price phases among frequent unrelated purchases', () => {
    const result = analyze([
      tx(1, '2026-01-05', 100),
      tx(2, '2026-01-13', 30),
      tx(3, '2026-01-24', 45),
      tx(4, '2026-02-03', 40),
      tx(5, '2026-03-02', 40),
    ]);
    expect(result.subscriptions).toEqual([]);
  });

  it('keeps known ambiguous manual matches reviewable without enabling a duplicate record', () => {
    const transactions = [tx(1, '2026-03-03', 32)];
    const expenses = [expense(101, 30, '2026-03-04', 'Food')];
    const result = analyze(transactions, {
      expenses,
      reconciliationHints: [
        {
          connectionId: 1,
          externalId: 'bank-1',
          possibleExpenseIds: [101],
          evidenceAt: '2026-03-05',
          source: 'user-ledger-reconciliation',
        },
      ],
    });
    expect(result.monthly[0]).toMatchObject({ reviewRequired: true, possibleExpenseIds: [101] });
  });

  it('exposes linked refund sources without claiming them as new expense debit sources', () => {
    const result = analyze([
      tx(1, '2026-03-03', 30),
      tx(2, '2026-03-04', 5, {
        sign_type: 'credit',
        raw_data: '{"hold":false,"refund_of_external_id":"bank-1"}',
      }),
    ]);
    expect(result.monthly[0]).toMatchObject({
      amount: 25,
      transactionIds: [1],
      refundTransactionIds: [2],
    });
  });

  it('keeps confirmed rows without a real expense link reviewable', () => {
    const result = analyze([tx(1, '2026-03-03', 30, { status: 'confirmed' })]);
    expect(result.monthly[0]).toMatchObject({ reviewRequired: true, transactionIds: [1] });
    expect(result.diagnostics.some((entry) => entry.code === 'unverified_existing_link')).toBe(
      true,
    );
  });

  it('honors an explicit new-expense resolution without bypassing a real source match', () => {
    const hints = [
      {
        connectionId: 1,
        externalId: 'bank-1',
        possibleExpenseIds: [101],
        evidenceAt: '2026-03-05',
        source: 'user-confirmation',
        resolution: 'new' as const,
      },
    ];
    const expenses = [expense(101, 30, '2026-03-03', 'Example Software')];
    expect(
      analyze([tx(1, '2026-03-03', 30)], {
        expenses,
        reconciliationHints: hints,
        rates: [{ date: '2026-03-03', currency: 'EUR', usdPerUnit: 1.1, source: 'test' }],
      }).monthly[0]?.reviewRequired,
    ).toBe(false);
    expect(
      analyze([tx(1, '2026-03-03', 30, { matched_expense_id: 101 })], {
        expenses,
        reconciliationHints: hints,
      }).monthly,
    ).toEqual([]);
  });

  it('uses explicit subscription description evidence without inventing a billing period', () => {
    const result = analyze([tx(1, '2026-03-03', 30, { merchant: 'Example Subscription' })]);
    expect(result.subscriptions[0]).toMatchObject({ recurrenceSource: 'descriptor' });
    expect(result.subscriptions[0]?.seriesKey).toBeUndefined();
    expect(result.subscriptions[0]?.intervalMonths).toBeUndefined();
    expect(analyze([tx(1, '2026-03-03', 30, { merchant: 'Subway Food' })]).subscriptions).toEqual(
      [],
    );
  });

  it('does not invent a specific subscription relationship for a confirmed provider off-cycle charge', () => {
    const result = analyze([tx(1, '2026-03-17', 37, { merchant: 'Example Software SUB' })], {
      confirmedSeries: [
        { ...series, merchantKey: 'example software sub' },
        { ...series, key: 'confirmed-b', merchantKey: 'example software sub', anchorDay: 24 },
      ],
    });
    expect(result.subscriptions[0]?.kind).toBe('off_cycle');
    expect(result.subscriptions[0]?.seriesKey).toBeUndefined();
    expect(result.subscriptions[0]?.relatedSeriesKeys).toHaveLength(2);
  });

  it('gives late booked monthly residuals their own durable source-set key', () => {
    const first = analyze([tx(1, '2026-03-03', 30)]).monthly[0];
    const later = analyze(
      [tx(1, '2026-03-03', 30, { matched_expense_id: 101 }), tx(2, '2026-03-04', 20)],
      { expenses: [expense(101, 30, '2026-03-03', 'Recorded')] },
    ).monthly[0];
    expect(later?.transactionIds).toEqual([2]);
    expect(later?.key).not.toBe(first?.key);
  });

  it('cannot use a receipt seed as evidence for its own already observed debit', () => {
    const result = analyze([tx(1, '2026-03-03')], {
      confirmedSeries: [
        { ...series, confirmedAt: '2026-03-03', lastTransactionDate: '2026-03-03' },
      ],
    });
    expect(result.subscriptions).toEqual([]);
  });
  it('applies the monthly threshold to merchant totals across cards in the same topic', () => {
    const second = { ...account, id: 2, account_id: 'card-b' };
    const result = analyze(
      [tx(1, '2026-03-03', 6), tx(2, '2026-03-04', 6, { account_id: 'card-b' })],
      { accounts: [account, second] },
    );
    expect(result.monthly[0]).toMatchObject({ amount: 12, usdAmount: 12, transactionIds: [1, 2] });
    expect(result.monthly[0]?.accountScopes).toHaveLength(2);
  });

  it('keeps different topic monthly ledgers separate even when the merchant matches', () => {
    const second = { ...account, id: 2, account_id: 'card-b', connection_id: 2 };
    const result = analyze(
      [tx(1, '2026-03-03', 6), tx(2, '2026-03-04', 6, { account_id: 'card-b', connection_id: 2 })],
      {
        accounts: [account, second],
        connectionTopics: [
          { connectionId: 1, topicId: 1 },
          { connectionId: 2, topicId: 2 },
        ],
      },
    );
    expect(result.monthly).toEqual([]);
  });

  it('shows unresolved mixed-currency totals without inventing a numeric aggregate', () => {
    const result = analyze([tx(1, '2026-03-03', 20), tx(2, '2026-03-04', 30, { currency: 'GBP' })]);
    expect(result.monthly[0]).toMatchObject({
      amount: null,
      currency: 'EUR',
      usdAmount: null,
      eurAmount: null,
      reviewRequired: true,
      nativeAmounts: [
        { currency: 'USD', amount: 20 },
        { currency: 'GBP', amount: 30 },
      ],
    });
  });
  it('uses the latest prior dated FX quote through a weekend but rejects stale and future quotes', () => {
    const payment = tx(1, '2026-01-04', 15, { currency: 'GBP' });
    const rates = [
      { date: '2026-01-02', currency: 'GBP', usdPerUnit: 1.3, source: 'official' },
      { date: '2026-01-02', currency: 'EUR', usdPerUnit: 1.1, source: 'official' },
      { date: '2026-01-05', currency: 'GBP', usdPerUnit: 9, source: 'official' },
    ];
    const result = analyze([payment], { rates, asOf: '2026-02-04', month: '2026-01' });
    expect(result.monthly[0]).toMatchObject({ usdAmount: 19.5, eurAmount: 17.73 });
    const stale = analyze([payment], {
      asOf: '2026-02-04',
      month: '2026-01',
      rates: [{ date: '2025-12-30', currency: 'GBP', usdPerUnit: 1.3, source: 'official' }],
    });
    expect(stale.monthly[0]).toMatchObject({ usdAmount: null, reviewRequired: true });
  });

  it('marks matches from every contributing account without adding them into the residual total', () => {
    const second = { ...account, id: 2, account_id: 'card-b' };
    const result = analyze(
      [
        tx(1, '2026-03-01', 30, { account_id: 'card-b', matched_expense_id: 101 }),
        tx(2, '2026-03-03', 6),
        tx(3, '2026-03-04', 6, { account_id: 'card-b' }),
      ],
      { accounts: [account, second], expenses: [expense(101, 30, '2026-03-01', 'Recorded')] },
    );
    expect(result.monthly[0]).toMatchObject({
      amount: 12,
      matchedTransactionIds: [1],
      transactionIds: [2, 3],
    });
  });
  it('does not let an old ambiguous refund black out later renewal cycles', () => {
    const result = analyze([
      tx(1, '2026-01-03', 24),
      tx(2, '2026-01-05', 7, { sign_type: 'credit' }),
      tx(3, '2026-02-03', 24),
      tx(4, '2026-03-03', 24),
    ]);
    expect(result.subscriptions.map((proposal) => proposal.transactionIds)).toEqual([[4]]);
    expect(result.monthly[0]?.transactionIds).toEqual([4]);
    expect(result.diagnostics.some((entry) => entry.code === 'ambiguous_refund')).toBe(true);
  });
  it('does not arbitrarily assign a charge when two established series match its amount and date', () => {
    const result = analyze([tx(1, '2026-03-04')], {
      confirmedSeries: [
        series,
        { ...series, key: 'confirmed-b', anchorDay: 5, lastTransactionDate: '2026-02-05' },
      ],
    });
    expect(result.subscriptions[0]).toMatchObject({
      kind: 'subscription',
      relatedSeriesKeys: ['confirmed-a', 'confirmed-b'],
    });
    expect(result.subscriptions[0]?.seriesKey).toBeUndefined();
    expect(result.subscriptions[0]?.anchorDay).toBeUndefined();
    expect(result.subscriptions[0]?.intervalMonths).toBeUndefined();
  });

  it('preserves a unique off-cycle baseline for an explicit same-subscription choice', () => {
    const result = analyze([tx(1, '2026-03-17', 37)], { confirmedSeries: [series] });
    expect(result.subscriptions[0]).toMatchObject({
      kind: 'off_cycle',
      seriesKey: 'confirmed-a',
      anchorDay: 3,
      expectedAmount: 24,
      intervalMonths: 1,
    });
  });

  it('keeps raw service purpose separate when approved display aliases merge the provider', () => {
    const alias = {
      merchant: 'Example Provider Subscription',
      merchant_normalized: 'ExampleProvider',
    };
    const result = analyze([
      tx(1, '2026-01-03', 24, alias),
      tx(2, '2026-02-03', 24, alias),
      tx(3, '2026-03-03', 24, alias),
      tx(4, '2026-03-17', 11, {
        merchant: 'Example Provider API',
        merchant_normalized: 'ExampleProvider',
      }),
    ]);
    expect(result.subscriptions.some((candidate) => candidate.transactionIds.includes(4))).toBe(
      false,
    );
    expect(result.monthly[0]).toMatchObject({
      amount: 35,
      transactionIds: [3, 4],
      merchantKey: 'exampleprovider',
    });
  });
  it('deduplicates a reviewed seed and learned history only through proven source identity', () => {
    const transactions = [
      tx(1, '2026-01-03'),
      tx(2, '2026-02-03'),
      tx(3, '2026-03-03'),
      tx(4, '2026-04-03'),
    ];
    const learnedKey = JSON.stringify([
      'series',
      JSON.stringify([1, 'card-a', 'example software']),
      'USD',
      'bank-1',
    ]);
    for (const identity of [{ sourceExternalId: 'bank-2' }, { key: learnedKey }]) {
      const result = analyze(transactions, {
        confirmedSeries: [{ ...series, ...identity, confirmedAt: '2026-02-04' }],
      });
      expect(result.subscriptions.map((candidate) => candidate.transactionIds)).toEqual([[3], [4]]);
    }
  });
});
