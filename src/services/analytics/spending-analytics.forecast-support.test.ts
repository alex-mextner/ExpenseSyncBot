/** Forecast support and native-currency precision regressions through real analytics sources. */
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  test,
} from 'bun:test';
import Big from 'big.js';
import type { CurrencyCode } from '../../config/constants';
import { seedGroupAndUser } from '../../test-utils/fixtures';
import { createMockLogger } from '../../test-utils/mocks/logger';
import type { CategoryProfile, IntervalProfile } from './types';

const logMock = createMockLogger();
mock.module('../../utils/logger.ts', () => ({ createLogger: () => logMock, logger: logMock }));
const { installAnalyticsFixture, SpendingAnalytics, projectCategory } = await import(
  './spending-analytics-test-harness'
);
const { formatSnapshotForPrompt } = await import('./formatters');
const { convertCurrencyBig } = await import('../currency/converter');
const { db, expenseRepo, budgetRepo } = installAnalyticsFixture();
const { groupId, userId } = seedGroupAndUser(db);
const clock = new Date('2026-03-15T12:00:00Z');
const month = '2026-03';
const start = '2026-03-01';
const today = '2026-03-15';

class ForecastAnalytics extends SpendingAnalytics {
  burn(profiles: Map<string, CategoryProfile>, intervals = new Map<string, IntervalProfile>()) {
    return this.computeBurnRates(groupId, clock, month, start, today, profiles, {
      lastTxByCategory: { Food: 15, Car: 15 },
      intervalProfiles: intervals,
    });
  }
  projection(profiles: Map<string, CategoryProfile>) {
    return this.computeProjection(groupId, clock, month, start, today, profiles, {
      lastTxByCategory: { Food: 15, Car: 15 },
      intervalProfiles: new Map(),
    });
  }
}
const analytics = new ForecastAnalytics();
const history: CategoryProfile = {
  ema: 100,
  cv: 0.1,
  monthsOfData: 3,
  avgTxPerMonth: 4,
  zeroMonthRatio: 0,
};
function spend(
  category: string,
  amount: number,
  currency: CurrencyCode = 'EUR',
  eurAmount = amount,
) {
  expenseRepo.create({
    group_id: groupId,
    user_id: userId,
    date: today,
    category,
    comment: 'synthetic forecast fixture',
    amount,
    currency,
    eur_amount: eurAmount,
  });
}
function budget(category: string, limit: number, currency: CurrencyCode = 'EUR') {
  budgetRepo.setBudget({ group_id: groupId, category, month, limit_amount: limit, currency });
}

beforeEach(() => {
  db.run('DELETE FROM expenses');
  db.run('DELETE FROM budgets');
  setSystemTime(clock);
  logMock.error.mockClear();
  logMock.warn.mockClear();
});
afterEach(() => {
  expect(logMock.error).not.toHaveBeenCalled();
  expect(logMock.warn).not.toHaveBeenCalled();
  setSystemTime();
});
afterAll(() => db.close());

describe('supported forecasts', () => {
  test('two current operations without history cannot claim a forecast in the advice snapshot', () => {
    budget('Food', 100);
    spend('Food', 20);
    spend('Food', 20);
    const snapshot = analytics.getFinancialSnapshot(groupId);
    expect(snapshot.burnRates[0]?.forecast_available).toBe(false);
    expect(snapshot.projection).toBeNull();
    const text = formatSnapshotForPrompt(snapshot, groupId);
    expect(text).toContain('40.00 EUR потрачено');
    expect(text).not.toContain('Прогноз к концу месяца:');
    expect(text).not.toContain('=== ПРОГНОЗ НА КОНЕЦ МЕСЯЦА ===');
    expect(text).not.toContain('Запас:');
  });

  test('short and lumpy histories remain unavailable despite sufficient current activity', () => {
    budget('Food', 100);
    spend('Food', 20);
    spend('Food', 20);
    for (const profile of [
      { ...history, monthsOfData: 2 },
      { ...history, cv: 1, zeroMonthRatio: 0.5 },
    ]) {
      const result = analytics.burn(new Map([['Food', profile]]))[0];
      expect(result?.forecast_available).toBe(false);
      expect(result?.projected_total).toBe(40);
    }
  });

  test('one operation with history cannot bypass the activity gate via monthly projection', () => {
    budget('Car', 50);
    spend('Car', 20);
    const profiles = new Map([['Car', history]]);
    expect(analytics.burn(profiles)[0]?.forecast_available).toBe(false);
    expect(analytics.projection(profiles)).toBeNull();
  });

  test('a supported overall projection omits unsupported individual categories', () => {
    budget('Food', 500);
    budget('Car', 50);
    spend('Food', 20);
    spend('Food', 20);
    spend('Car', 60);
    const profiles = new Map([
      ['Food', history],
      ['Car', history],
    ]);
    const projection = analytics.projection(profiles);
    expect(projection).not.toBeNull();
    expect(projection?.category_projections.map((item) => item.category)).toEqual(['Food']);
    const car = analytics.burn(profiles).find((item) => item.category === 'Car');
    expect(car?.status).toBe('exceeded');
    expect(car?.forecast_available).toBe(false);
  });

  test('aggregating a lumpy profile cannot turn it into supported monthly history', () => {
    budget('Food', 500);
    spend('Food', 20);
    spend('Food', 20);
    const profiles = new Map([['Food', { ...history, cv: 1, zeroMonthRatio: 0.5 }]]);
    expect(analytics.projection(profiles)).toBeNull();
  });

  test('one supported category cannot qualify an overall forecast for a category with no history', () => {
    spend('Food', 20);
    spend('Food', 20);
    spend('Car', 60);
    spend('Car', 60);
    expect(analytics.projection(new Map([['Food', history]]))).toBeNull();
  });

  test('inactive unsupported history cannot enter the overall projection through its EMA', () => {
    budget('Food', 500);
    spend('Food', 20);
    spend('Food', 20);
    for (const inactiveProfile of [
      { ...history, ema: 5000, monthsOfData: 1 },
      { ...history, ema: 5000, cv: 1, zeroMonthRatio: 0.5 },
    ]) {
      const profiles = new Map([
        ['Food', history],
        ['Car', inactiveProfile],
      ]);
      expect(analytics.burn(profiles)[0]?.forecast_available).toBe(true);
      expect(analytics.projection(profiles)).toBeNull();
    }
  });

  test('supported history and activity preserve a usable forecast', () => {
    budget('Food', 500);
    spend('Food', 20);
    spend('Food', 20);
    const profiles = new Map([['Food', history]]);
    expect(analytics.burn(profiles)[0]?.forecast_available).toBe(true);
    expect(analytics.projection(profiles)?.category_projections[0]?.projected).toBeGreaterThan(40);
  });
});

describe('native currency forecast precision', () => {
  test('OMR keeps three decimal places and runway uses the unrounded daily rate', () => {
    budget('Food', 0.1, 'OMR');
    spend('Food', 0.015, 'OMR', 0.03);
    spend('Food', 0.016, 'OMR', 0.04);
    const profiles = new Map([['Food', { ...history, cv: 0.8 }]]);
    const burn = analytics.burn(profiles)[0];
    expect(burn?.forecast_available).toBe(true);
    expect(burn?.spent).toBe(0.031);
    expect(burn?.daily_burn_rate).toBe(0.002);
    expect(burn?.runway_days).toBe(33.4);
    expect(burn?.projected_total).toBe(0.064);
    expect(burn?.projected_overshoot).toBe(-0.036);
    const snapshot = analytics.getFinancialSnapshot(groupId);
    snapshot.burnRates = burn ? [burn] : [];
    const text = formatSnapshotForPrompt(snapshot, groupId, 'OMR');
    expect(text).toContain('Темп: 0.002 OMR/день');
    expect(text).toContain('Прогноз к концу месяца: 0.064 OMR');
    expect(text).toContain('Запас: 33 дней');
  });

  test('stable interval amounts use the budget currency', () => {
    budget('Food', 30, 'OMR');
    spend('Food', 5, 'OMR', 11.61);
    spend('Food', 5, 'OMR', 11.61);
    const intervals = new Map([
      [
        'Food',
        {
          avgInterval: 10,
          intervalCv: 0.1,
          avgAmount: 10,
          isStable: true,
        },
      ],
    ]);
    const burn = analytics.burn(new Map(), intervals)[0];
    expect(burn?.forecast_available).toBe(true);
    expect(burn?.projected_total).toBe(14.308);
  });

  test('intermittent monthly history is converted alongside its EMA', () => {
    budget('Food', 30, 'OMR');
    spend('Food', 1, 'OMR', 2.32);
    spend('Food', 1, 'OMR', 2.32);
    const profile = { ...history, ema: 10, zeroMonthRatio: 0.5, monthlyTotals: [10, 0, 20] };
    const convert = (value: number) => convertCurrencyBig(new Big(value), 'EUR', 'OMR').toNumber();
    const expected = projectCategory(
      2,
      15,
      31,
      {
        ...profile,
        ema: convert(profile.ema),
        monthlyTotals: profile.monthlyTotals.map(convert),
      },
      0,
      undefined,
      3,
    );
    const burn = analytics.burn(new Map([['Food', profile]]))[0];
    expect(burn?.forecast_available).toBe(true);
    expect(burn?.projected_total).toBe(expected);
  });
});
