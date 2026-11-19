/** Tests for computeExpenseStats, formatStats, formatStatsDiff, formatStatsTrend */
import { describe, expect, mock, test } from 'bun:test';
import Big from 'big.js';
import type { CurrencyCode } from '../../config/constants';

// Number and decimal conversion paths share the declared synthetic 1 EUR = 100 RSD quote.
function convertFixtureCurrency(amount: Big, from: string, to: string): Big {
  if (from === to) return amount;
  if (from === 'EUR' && to === 'RSD') return amount.times(100);
  if (from === 'RSD' && to === 'EUR') return amount.div(100);
  return amount;
}

mock.module('../currency/converter', () => ({
  convertCurrency: (amount: number, from: string, to: string) =>
    convertFixtureCurrency(new Big(amount), from, to).toNumber(),
  convertCurrencyBig: convertFixtureCurrency,
  formatAmount: (amount: number, currency: string) => `${Math.round(amount)} ${currency}`,
}));

import type { ExpenseStats } from './stats';
import { computeExpenseStats, formatStats, formatStatsDiff, formatStatsTrend } from './stats';

describe('computeExpenseStats', () => {
  test('keeps native KHR in totals, average, median, minimum and maximum', () => {
    const expenses = [
      {
        amount: 1,
        currency: 'KHR' as const,
        eur_amount: 0,
        category: 'Food',
        comment: 'fee',
        date: '2026-04-01',
      },
      {
        amount: 1000,
        currency: 'KHR' as const,
        eur_amount: 0.22,
        category: 'Food',
        comment: 'lunch',
        date: '2026-04-02',
      },
    ];
    const stats = computeExpenseStats(expenses, 'KHR');
    expect(stats.total).toBe(1001);
    expect(stats.avg).toBe(500.5);
    expect(stats.median).toBe(500.5);
    expect(stats.min?.amount).toBe(1);
    expect(stats.max?.amount).toBe(1000);
  });

  test('keeps original OMR amounts when their stored EUR values lose a baisa', () => {
    const expenses = [
      {
        amount: 0.001,
        currency: 'OMR' as CurrencyCode,
        eur_amount: 0,
        category: 'Food',
        comment: 'one baisa',
        date: '2026-01-01',
      },
      {
        amount: 1.234,
        currency: 'OMR' as CurrencyCode,
        eur_amount: 2.46,
        category: 'Food',
        comment: 'lunch',
        date: '2026-01-02',
      },
    ];

    const stats = computeExpenseStats(expenses, 'OMR' as CurrencyCode);
    expect(stats.total).toBe(1.235);
    expect(stats.avg).toBe(0.6175);
    expect(stats.median).toBe(0.6175);
    expect(stats.min?.amount).toBe(0.001);
    expect(stats.min?.comment).toBe('one baisa');
    expect(stats.max?.amount).toBe(1.234);
  });

  test('returns zeroed stats for empty array', () => {
    const stats = computeExpenseStats([], 'RSD');
    expect(stats.count).toBe(0);
    expect(stats.total).toBe(0);
    expect(stats.avg).toBe(0);
    expect(stats.median).toBe(0);
    expect(stats.min).toBeNull();
    expect(stats.max).toBeNull();
  });

  test('preserves the original amount for a single native-currency expense', () => {
    const expenses = [
      {
        amount: 1000,
        currency: 'RSD' as const,
        eur_amount: 8.5,
        category: 'Еда',
        comment: 'Хлеб',
        date: '2026-01-15',
      },
    ];
    const stats = computeExpenseStats(expenses, 'RSD');
    expect(stats.count).toBe(1);
    // The stored EUR value reflects an earlier rate; a native report uses the original 1000 RSD.
    expect(stats.total).toBe(1000);
    expect(stats.avg).toBe(1000);
    expect(stats.median).toBe(1000);
    expect(stats.min?.amount).toBe(1000);
    expect(stats.max?.amount).toBe(1000);
    expect(stats.min?.comment).toBe('Хлеб');
    expect(stats.max?.comment).toBe('Хлеб');
  });

  test('computes median for even number of items', () => {
    const expenses = [
      {
        amount: 100,
        currency: 'RSD' as const,
        eur_amount: 1,
        category: 'A',
        comment: 'a',
        date: '2026-01-01',
      },
      {
        amount: 200,
        currency: 'RSD' as const,
        eur_amount: 2,
        category: 'B',
        comment: 'b',
        date: '2026-01-02',
      },
      {
        amount: 300,
        currency: 'RSD' as const,
        eur_amount: 3,
        category: 'C',
        comment: 'c',
        date: '2026-01-03',
      },
      {
        amount: 400,
        currency: 'RSD' as const,
        eur_amount: 4,
        category: 'D',
        comment: 'd',
        date: '2026-01-04',
      },
    ];
    const stats = computeExpenseStats(expenses, 'RSD');
    expect(stats.count).toBe(4);
    // converted amounts: 100, 200, 300, 400 (EUR * 100)
    // median of [100, 200, 300, 400] = (200+300)/2 = 250
    expect(stats.median).toBeCloseTo(250, 0);
    expect(stats.min?.amount).toBeCloseTo(100, 0);
    expect(stats.max?.amount).toBeCloseTo(400, 0);
  });

  test('computes median for odd number of items', () => {
    const expenses = [
      {
        amount: 100,
        currency: 'RSD' as const,
        eur_amount: 1,
        category: 'A',
        comment: 'a',
        date: '2026-01-01',
      },
      {
        amount: 300,
        currency: 'RSD' as const,
        eur_amount: 3,
        category: 'B',
        comment: 'b',
        date: '2026-01-02',
      },
      {
        amount: 500,
        currency: 'RSD' as const,
        eur_amount: 5,
        category: 'C',
        comment: 'c',
        date: '2026-01-03',
      },
    ];
    const stats = computeExpenseStats(expenses, 'RSD');
    // converted: 100, 300, 500 → median = 300
    expect(stats.median).toBeCloseTo(300, 0);
  });

  test('min/max reference correct expense', () => {
    const expenses = [
      {
        amount: 5000,
        currency: 'RSD' as const,
        eur_amount: 42.5,
        category: 'Развлечения',
        comment: 'Кино',
        date: '2026-01-10',
      },
      {
        amount: 120,
        currency: 'RSD' as const,
        eur_amount: 1.02,
        category: 'Еда',
        comment: 'Хлеб',
        date: '2026-01-05',
      },
      {
        amount: 45000,
        currency: 'RSD' as const,
        eur_amount: 382.5,
        category: 'Ресторан',
        comment: 'НГ ужин',
        date: '2025-12-31',
      },
    ];
    const stats = computeExpenseStats(expenses, 'RSD');
    expect(stats.min?.comment).toBe('Хлеб');
    expect(stats.min?.category).toBe('Еда');
    expect(stats.min?.date).toBe('2026-01-05');
    expect(stats.max?.comment).toBe('НГ ужин');
    expect(stats.max?.category).toBe('Ресторан');
  });

  test('converts only foreign expenses via eur_amount and preserves native amounts', () => {
    // Mock rate: 1 EUR = 100 RSD
    // 100 EUR → eur_amount=100 → 100*100 = 10000 RSD
    // 1000 RSD stays 1000 RSD even though its stored 8.5 EUR uses an earlier rate.
    const expenses = [
      {
        amount: 100,
        currency: 'EUR' as const,
        eur_amount: 100,
        category: 'A',
        comment: 'euros',
        date: '2026-01-01',
      },
      {
        amount: 1000,
        currency: 'RSD' as const,
        eur_amount: 8.5,
        category: 'B',
        comment: 'dinars',
        date: '2026-01-02',
      },
    ];
    const stats = computeExpenseStats(expenses, 'RSD');
    expect(stats.count).toBe(2);
    // max should be the EUR expense (10000 RSD via mock)
    expect(stats.max?.comment).toBe('euros');
    expect(stats.max?.amount).toBeCloseTo(10000, 0);
    // The native record is never reconstructed from rounded or historical EUR.
    expect(stats.min?.comment).toBe('dinars');
    expect(stats.min?.amount).toBe(1000);
    expect(stats.total).toBe(11000);
    expect(stats.avg).toBe(5500);
    expect(stats.median).toBe(5500);
  });
});

describe('formatStats', () => {
  test('formats stats with all fields', () => {
    const stats: ExpenseStats = {
      count: 87,
      total: 275304,
      avg: 3164.41,
      median: 1850,
      min: { amount: 120, comment: 'Хлеб', category: 'Еда', date: '2026-01-15' },
      max: { amount: 45000, comment: 'Ресторан НГ', category: 'Развлечения', date: '2025-12-31' },
    };
    const result = formatStats(stats, 'RSD');
    expect(result).toContain('count: 87');
    expect(result).toContain('median:');
    expect(result).toContain('Хлеб');
    expect(result).toContain('Ресторан НГ');
    expect(result).toContain('Еда');
    expect(result).toContain('Развлечения');
  });

  test('returns "No expenses" for empty stats', () => {
    const stats = computeExpenseStats([], 'RSD');
    expect(formatStats(stats, 'RSD')).toBe('No expenses');
  });
});

describe('formatStatsDiff', () => {
  test('shows delta and percentage between two stats', () => {
    const a: ExpenseStats = {
      count: 50,
      total: 300000,
      avg: 6000,
      median: 4000,
      min: { amount: 100, comment: 'a', category: 'A', date: '2026-01-01' },
      max: { amount: 50000, comment: 'b', category: 'B', date: '2026-01-15' },
    };
    const b: ExpenseStats = {
      count: 62,
      total: 438000,
      avg: 7065,
      median: 4800,
      min: { amount: 80, comment: 'c', category: 'C', date: '2026-02-01' },
      max: { amount: 60000, comment: 'd', category: 'D', date: '2026-02-20' },
    };
    const expA = [
      {
        amount: 200000,
        currency: 'RSD' as const,
        eur_amount: 2000,
        category: 'Еда',
        comment: '',
        date: '2026-01-01',
      },
      {
        amount: 100000,
        currency: 'RSD' as const,
        eur_amount: 1000,
        category: 'Жилье',
        comment: '',
        date: '2026-01-01',
      },
    ];
    const expB = [
      {
        amount: 245000,
        currency: 'RSD' as const,
        eur_amount: 2450,
        category: 'Еда',
        comment: '',
        date: '2026-02-01',
      },
      {
        amount: 18000,
        currency: 'RSD' as const,
        eur_amount: 180,
        category: 'Жилье',
        comment: '',
        date: '2026-02-01',
      },
    ];
    const result = formatStatsDiff(a, b, '2026-01', '2026-02', 'RSD', expA, expB);
    expect(result).toContain('+46.0%'); // (438000-300000)/300000 = 46%
    expect(result).toContain('2026-01');
    expect(result).toContain('2026-02');
    // Per-category biggest growth/drop (from spec)
    expect(result).toContain('Biggest growth');
    expect(result).toContain('Еда');
    expect(result).toContain('Biggest drop');
    expect(result).toContain('Жилье');
  });

  test('handles zero-base stats gracefully', () => {
    const a: ExpenseStats = {
      count: 0,
      total: 0,
      avg: 0,
      median: 0,
      min: null,
      max: null,
    };
    const b: ExpenseStats = {
      count: 5,
      total: 10000,
      avg: 2000,
      median: 1500,
      min: { amount: 500, comment: 'x', category: 'X', date: '2026-02-01' },
      max: { amount: 5000, comment: 'y', category: 'Y', date: '2026-02-15' },
    };
    const result = formatStatsDiff(a, b, '2026-01', '2026-02', 'RSD');
    // Should not crash or show NaN/Infinity
    expect(result).not.toContain('NaN');
    expect(result).not.toContain('Infinity');
  });

  test('omits per-category diff when no expenses provided', () => {
    const a: ExpenseStats = { count: 10, total: 5000, avg: 500, median: 400, min: null, max: null };
    const b: ExpenseStats = { count: 15, total: 8000, avg: 533, median: 450, min: null, max: null };
    const result = formatStatsDiff(a, b, '2026-01', '2026-02', 'RSD');
    expect(result).not.toContain('Biggest');
  });

  describe('exact output and per-category extremes', () => {
    const stats = (total: number, count: number): ExpenseStats => ({
      count,
      total,
      avg: 0,
      median: 0,
      min: null,
      max: null,
    });
    const exp = (category: string, eurAmount: number) => ({
      amount: eurAmount * 100, // Native fixture matches the declared test exchange rate.
      currency: 'RSD' as const,
      eur_amount: eurAmount,
      category,
      comment: '',
      date: '2026-01-01',
    });

    test('pins the full text with growth and drop lines', () => {
      const result = formatStatsDiff(
        stats(300000, 50),
        stats(438000, 62),
        'A',
        'B',
        'RSD',
        [exp('Еда', 2000), exp('Жилье', 1000)],
        [exp('Еда', 2450), exp('Жилье', 180)],
      );
      expect(result).toBe(
        [
          '=== Diff: A → B ===',
          'total: +138000 RSD (+46.0%)',
          'count: +12 (+24.0%)',
          'median: 0',
          'avg: 0',
          'Biggest growth: Еда +45000 RSD',
          'Biggest drop: Жилье \u221282000 RSD',
        ].join('\n'),
      );
    });

    test('a category present on one side only counts as growth or drop', () => {
      const result = formatStatsDiff(
        stats(10, 1),
        stats(10, 1),
        'A',
        'B',
        'RSD',
        [exp('Old', 10)],
        [exp('New', 20)],
      );
      expect(result).toContain('Biggest growth: New +2000 RSD');
      expect(result).toContain('Biggest drop: Old \u22121000 RSD');
    });

    test('no drop line when every category grew, no growth line when every one dropped', () => {
      const grew = formatStatsDiff(
        stats(1, 1),
        stats(2, 1),
        'A',
        'B',
        'RSD',
        [exp('X', 1)],
        [exp('X', 2)],
      );
      expect(grew).toContain('Biggest growth: X +100 RSD');
      expect(grew).not.toContain('Biggest drop');
      const dropped = formatStatsDiff(
        stats(2, 1),
        stats(1, 1),
        'A',
        'B',
        'RSD',
        [exp('X', 2)],
        [exp('X', 1)],
      );
      expect(dropped).toContain('Biggest drop: X \u2212100 RSD');
      expect(dropped).not.toContain('Biggest growth');
    });

    test('equal deltas keep the first category seen (period A order, then period B)', () => {
      const result = formatStatsDiff(
        stats(1, 1),
        stats(1, 1),
        'A',
        'B',
        'RSD',
        [exp('First', 1), exp('Second', 1)],
        [exp('First', 2), exp('Second', 2)],
      );
      expect(result).toContain('Biggest growth: First +100 RSD');
    });

    test('unchanged categories produce neither line', () => {
      const result = formatStatsDiff(
        stats(1, 1),
        stats(1, 1),
        'A',
        'B',
        'RSD',
        [exp('X', 1)],
        [exp('X', 1)],
      );
      expect(result).not.toContain('Biggest');
    });

    test('per-category lines need raw expenses on both sides', () => {
      const only = [exp('X', 1)];
      expect(formatStatsDiff(stats(1, 1), stats(2, 1), 'A', 'B', 'RSD', only, [])).not.toContain(
        'Biggest',
      );
      expect(formatStatsDiff(stats(1, 1), stats(2, 1), 'A', 'B', 'RSD', [], only)).not.toContain(
        'Biggest',
      );
      expect(
        formatStatsDiff(stats(1, 1), stats(2, 1), 'A', 'B', 'RSD', undefined, only),
      ).not.toContain('Biggest');
    });
  });
});

describe('formatStatsTrend', () => {
  test('ranks periods by total descending', () => {
    const entries = [
      {
        label: '2025-11',
        stats: { count: 45, total: 698578, avg: 0, median: 0, min: null, max: null },
      },
      {
        label: '2025-12',
        stats: { count: 30, total: 317719, avg: 0, median: 0, min: null, max: null },
      },
      {
        label: '2026-01',
        stats: { count: 35, total: 331128, avg: 0, median: 0, min: null, max: null },
      },
    ];
    const result = formatStatsTrend(entries, 'RSD');
    expect(result).toContain('2025-11'); // highest total, should be first
    // Ranking should show max and min markers
    expect(result).toContain('max');
    expect(result).toContain('min');
  });

  test('handles single entry without max/min markers', () => {
    const entries = [
      {
        label: '2026-01',
        stats: { count: 10, total: 50000, avg: 5000, median: 4000, min: null, max: null },
      },
    ];
    const result = formatStatsTrend(entries, 'RSD');
    expect(result).toContain('2026-01');
    expect(result).not.toContain('max');
    expect(result).not.toContain('min');
  });

  test('handles entries with equal totals', () => {
    const entries = [
      {
        label: '2026-01',
        stats: { count: 10, total: 50000, avg: 5000, median: 4000, min: null, max: null },
      },
      {
        label: '2026-02',
        stats: { count: 12, total: 50000, avg: 4167, median: 3800, min: null, max: null },
      },
    ];
    const result = formatStatsTrend(entries, 'RSD');
    // Equal totals → no max/min distinction
    expect(result).not.toContain('max');
    expect(result).not.toContain('min');
  });

  test('handles entries with zero totals', () => {
    const entries = [
      { label: '2026-01', stats: { count: 0, total: 0, avg: 0, median: 0, min: null, max: null } },
      { label: '2026-02', stats: { count: 0, total: 0, avg: 0, median: 0, min: null, max: null } },
      { label: '2026-03', stats: { count: 0, total: 0, avg: 0, median: 0, min: null, max: null } },
    ];
    const result = formatStatsTrend(entries, 'RSD');
    expect(result).not.toContain('NaN');
    expect(result).not.toContain('Infinity');
  });
});
