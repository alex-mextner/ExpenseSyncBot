/** Runway uses exact native spending until its final display rounding boundary. */
import { afterAll, expect, test } from 'bun:test';
import Big from 'big.js';
import { seedGroupAndUser } from '../../test-utils/fixtures';
import { convertCurrencyBig } from '../currency/converter';
import {
  installAnalyticsFixture,
  TestableSpendingAnalytics,
} from './spending-analytics-test-harness';

const { db } = installAnalyticsFixture();
const analytics = new TestableSpendingAnalytics();
const now = new Date(2026, 10, 3, 12);
const month = '2026-11';
const today = '2026-11-03';

afterAll(() => db.close());

function burnRate(limit: string, spent: string) {
  const { groupId, userId } = seedGroupAndUser(db);
  db.run('UPDATE groups SET default_currency = ? WHERE id = ?', ['OMR', groupId]);
  db.run(
    'INSERT INTO budgets (group_id, category, month, limit_amount, currency) VALUES (?, ?, ?, ?, ?)',
    [groupId, 'Food', month, Number(limit), 'OMR'],
  );
  if (new Big(spent).gt(0)) {
    db.run(
      'INSERT INTO expenses (group_id, user_id, date, category, comment, amount, currency, eur_amount) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [
        groupId,
        userId,
        today,
        'Food',
        'Synthetic runway fixture',
        Number(spent),
        'OMR',
        convertCurrencyBig(new Big(spent), 'OMR', 'EUR').round(2).toNumber(),
      ],
    );
  }
  const [result] = analytics.testComputeBurnRates(groupId, now, month, '2026-11-01', today);
  if (!result) throw new Error('Expected the active Food budget');
  expect(result.spent).toBe(Number(spent));
  expect(result.currency).toBe('OMR');
  expect(result.days_elapsed).toBe(3);
  return result;
}

test.each([
  ['2.699', '2', 1],
  ['2.700', '2', 1.1],
  ['2.701', '2', 1.1],
  ['2.700', '3', -0.3],
] as const)('runway rounds once for limit %s and spending %s', (limit, spent, boundary) => {
  const expected = new Big(limit).minus(spent).times(3).div(spent).round(1).toNumber();
  expect(expected).toBe(boundary);
  const result = burnRate(limit, spent);
  expect(result.runway_days).toBe(expected);
  expect(result.daily_burn_rate).toBe(new Big(spent).div(3).round(3).toNumber());
});

test('zero spending preserves the existing unavailable runway sentinel', () => {
  const result = burnRate('2.700', '0');
  expect(result.runway_days).toBe(999);
  expect(result.daily_burn_rate).toBe(0);
  expect(result.forecast_available).toBe(false);
});
