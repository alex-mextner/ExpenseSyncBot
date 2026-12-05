// Synthetic regressions for recurring evidence that must survive uncertain series affiliation.
import { describe, expect, it } from 'bun:test';
import { normalizedCharges } from './subscription-data';
import { independentCalendarEvidence } from './subscription-detection';
import { account, analyze, series, tx } from './subscription-test-fixtures';

describe('independent recurring calendar evidence', () => {
  it('does not lose three observed monthly payments behind an older singleton', () => {
    const result = analyze(
      [tx(1, '2026-07-01'), tx(2, '2026-09-01'), tx(3, '2026-10-01'), tx(4, '2026-11-01')],
      { asOf: '2026-11-02', month: '2026-10' },
    );
    expect(result.subscriptions.find((c) => c.transactionIds.includes(4))).toMatchObject({
      kind: 'subscription',
      recurrenceSource: 'calendar',
    });
  });

  it('retains observed renewals without assigning a competing cold monthly source', () => {
    const result = analyze(
      [
        tx(1, '2026-01-05'),
        tx(2, '2026-02-05'),
        tx(3, '2026-02-07'),
        tx(4, '2026-03-05'),
        tx(5, '2026-04-05'),
        tx(6, '2026-05-07'),
      ],
      { asOf: '2026-05-08', month: '2026-04' },
    );
    const candidate = result.subscriptions.find((c) => c.transactionIds.includes(6));
    expect(candidate).toMatchObject({ kind: 'subscription', recurrenceSource: 'calendar' });
    expect(candidate?.seriesKey).toBeUndefined();
    expect(candidate?.anchorDay).toBeUndefined();
    expect(candidate?.expectedAmount).toBeUndefined();
    expect(candidate?.intervalMonths).toBeUndefined();
    expect(result.subscriptions.some((c) => c.transactionIds.includes(3))).toBe(false);
  });

  it('does not cherry-pick monthly triples from daily same-price purchases', () => {
    const rows = [];
    for (let day = 1; day <= 90; day++) {
      const date = new Date(Date.UTC(2026, 0, day)).toISOString().slice(0, 10);
      rows.push(tx(day, date));
    }
    expect(analyze(rows, { asOf: '2026-04-01' }).subscriptions).toEqual([]);
  });

  it('rejects off-anchor same-price purchases elsewhere in the billing periods', () => {
    const dates = [
      '2026-01-05',
      '2026-01-07',
      '2026-01-18',
      '2026-02-05',
      '2026-02-07',
      '2026-02-16',
      '2026-03-05',
      '2026-03-07',
      '2026-03-20',
    ];
    expect(analyze(dates.map((date, i) => tx(i + 1, date))).subscriptions).toEqual([]);
  });

  it('preserves ambiguity between genuine confirmed monthly and quarterly streams', () => {
    const result = analyze([tx(1, '2026-03-05'), tx(2, '2026-03-05')], {
      confirmedSeries: [
        { ...series, key: 'monthly', anchorDay: 5, lastTransactionDate: '2026-02-05' },
        {
          ...series,
          key: 'quarterly',
          anchorDay: 5,
          intervalMonths: 3,
          lastTransactionDate: '2025-12-05',
          confirmedAt: '2025-12-06',
        },
      ],
    });
    expect(result.subscriptions).toHaveLength(2);
    expect(new Set(result.subscriptions.map((c) => c.key)).size).toBe(2);
    for (const candidate of result.subscriptions) {
      expect(candidate.seriesKey).toBeUndefined();
      expect(candidate.relatedSeriesKeys?.sort()).toEqual(['monthly', 'quarterly']);
    }
  });

  it('does not borrow a source already confirmed as another cadence', () => {
    const rows = [tx(1, '2026-01-05'), tx(2, '2026-02-05'), tx(3, '2026-03-05')];
    const quarter = {
      ...series,
      key: 'confirmed-quarter',
      intervalMonths: 3 as const,
      anchorDay: 5,
      lastTransactionDate: '2026-02-05',
      confirmedAt: '2026-02-06',
      sourceExternalId: 'bank-2',
    };
    const current = analyze(rows, { asOf: '2026-03-06', confirmedSeries: [quarter] });
    expect(current.subscriptions.some((c) => c.transactionIds.includes(3))).toBe(false);
    const future = analyze(rows, {
      asOf: '2026-03-06',
      confirmedSeries: [{ ...quarter, confirmedAt: '2026-04-01' }],
    });
    expect(future.subscriptions.some((c) => c.transactionIds.includes(3))).toBe(true);
  });

  it('does not manufacture product continuity across different original prices', () => {
    const result = analyze(
      [
        tx(1, '2026-01-02', 8),
        tx(2, '2026-01-05'),
        tx(3, '2026-02-05'),
        tx(4, '2026-03-05'),
        tx(5, '2026-02-26', 12),
        tx(6, '2026-03-23', 16),
      ],
      { asOf: '2026-03-24', month: '2026-02', minimumOccurrences: 2 },
    );
    expect(result.subscriptions.some((c) => c.transactionIds.includes(6))).toBe(false);
  });
  it('rejects daily purchase density in the independent evidence path itself', () => {
    const rows = Array.from({ length: 90 }, (_, i) =>
      tx(i + 1, new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10)),
    );
    const charges = normalizedCharges(
      {
        transactions: rows,
        accounts: [account],
        expenses: [],
        asOf: '2026-04-01',
        month: '2026-03',
        displayCurrency: 'USD',
      },
      [],
    );
    expect(
      charges
        .map((charge, i) => independentCalendarEvidence(charge, charges.slice(0, i), 3, []))
        .filter(Boolean),
    ).toEqual([]);
  });

  it('supports each recurring payment only when prior slots support its multiplicity', () => {
    const result = analyze([
      tx(1, '2026-01-05'),
      tx(2, '2026-01-07'),
      tx(3, '2026-02-05'),
      tx(4, '2026-02-07'),
      tx(5, '2026-03-05'),
      tx(6, '2026-03-07'),
    ]);
    const first = result.subscriptions.find((c) => c.transactionIds.includes(5));
    const second = result.subscriptions.find((c) => c.transactionIds.includes(6));
    expect(first?.evidenceTransactionIds).toEqual([1, 3, 5]);
    expect(second?.evidenceTransactionIds).toEqual([2, 4, 6]);
    expect(first?.seriesKey).toBeUndefined();
    expect(second?.seriesKey).toBeUndefined();
  });
  it('preserves two separate same-price monthly phases on the third and seventeenth', () => {
    const result = analyze([
      tx(1, '2026-01-03'),
      tx(2, '2026-01-17'),
      tx(3, '2026-02-03'),
      tx(4, '2026-02-17'),
      tx(5, '2026-03-03'),
      tx(6, '2026-03-17'),
    ]);
    expect(result.subscriptions.map((c) => c.transactionIds)).toEqual([[5], [6]]);
    expect(result.subscriptions[0]?.seriesKey).not.toBe(result.subscriptions[1]?.seriesKey);
  });

  it('does not turn weekly purchases or their later extra debit into monthly subscriptions', () => {
    const rows = Array.from({ length: 13 }, (_, i) =>
      tx(i + 1, new Date(Date.UTC(2026, 0, 1 + i * 7)).toISOString().slice(0, 10)),
    );
    rows.push(tx(14, '2026-04-17'));
    expect(analyze(rows, { asOf: '2026-04-18' }).subscriptions).toEqual([]);
  });

  it('does not use false dense chains as context for a later off-cycle proposal', () => {
    const rows = Array.from({ length: 90 }, (_, i) =>
      tx(i + 1, new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10)),
    );
    rows.push(tx(91, '2026-04-17'));
    expect(analyze(rows, { asOf: '2026-04-18' }).subscriptions).toEqual([]);
  });

  it('keeps direct confirmed renewals without a self-reinforcing daily off-cycle cascade', () => {
    const rows = Array.from({ length: 90 }, (_, i) =>
      tx(i + 1, new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10)),
    );
    const result = analyze(rows, {
      confirmedSeries: [
        {
          ...series,
          lastTransactionDate: '2025-12-03',
          confirmedAt: '2025-12-04',
        },
      ],
    });
    expect(
      result.subscriptions.some(
        (c) => c.kind === 'subscription' && c.recurrenceSource === 'confirmed',
      ),
    ).toBe(true);
    expect(result.subscriptions.filter((c) => c.kind === 'off_cycle').length).toBeLessThanOrEqual(
      1,
    );
  });

  it('keeps explicit bank subscription descriptions as independent evidence under dense activity', () => {
    const rows = Array.from({ length: 90 }, (_, i) =>
      tx(i + 1, new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10), 24, {
        merchant: 'Example SUBSCRIPTION',
      }),
    );
    const result = analyze(rows);
    expect(result.subscriptions).toHaveLength(rows.length);
    expect(result.subscriptions.every((c) => c.recurrenceSource === 'descriptor')).toBe(true);
  });

  it('does not let old dense activity permanently erase a later sparse monthly recurrence', () => {
    const rows = Array.from({ length: 90 }, (_, i) =>
      tx(i + 1, new Date(Date.UTC(2025, 0, i + 1)).toISOString().slice(0, 10)),
    );
    rows.push(tx(91, '2026-02-03'), tx(92, '2026-03-03'), tx(93, '2026-04-03'));
    expect(analyze(rows).subscriptions.some((c) => c.transactionIds.includes(93))).toBe(true);
  });
});
