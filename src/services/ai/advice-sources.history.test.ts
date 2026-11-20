/** The advice wording follows the real active-month anomaly denominator. */
import { afterAll, expect, mock, test } from 'bun:test';
import { buildNeutralSnapshot, seedGroupAndUser } from '../../test-utils/fixtures';
import { createMockLogger } from '../../test-utils/mocks/logger';
import { buildAdviceSourceFacts } from './advice-sources';

const logger = createMockLogger();
mock.module('../../utils/logger', () => ({ createLogger: () => logger, logger }));
const { installAnalyticsFixture, TestableSpendingAnalytics } = await import(
  '../analytics/spending-analytics-test-harness'
);
const { db } = installAnalyticsFixture();
afterAll(() => db.close());

test('one recorded historical month keeps its actual average and is not called a calendar-month average', () => {
  const { groupId, userId } = seedGroupAndUser(db);
  for (const [date, amount] of [
    ['2026-08-12', 120],
    ['2026-11-15', 240],
  ] as const) {
    db.run(
      `INSERT INTO expenses (group_id, user_id, date, category, comment, amount, currency, eur_amount)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [groupId, userId, date, 'Тестовая категория', 'synthetic history', amount, 'EUR', amount],
    );
  }
  const anomalies = new TestableSpendingAnalytics().testComputeAnomalies(
    groupId,
    new Date('2026-11-15T12:00:00Z'),
    '2026-11-01',
    '2026-11-15',
  );
  expect(anomalies).toHaveLength(1);
  expect(anomalies[0]?.avg_3_month).toBe(120);
  expect(anomalies[0]?.deviation_ratio).toBe(2);
  const facts = buildAdviceSourceFacts(buildNeutralSnapshot({ anomalies }), {
    type: 'anomaly',
    tier: 'alert',
    topic: 'anomaly:Тестовая категория',
    data: { category: 'Тестовая категория' },
  });
  expect(facts).toEqual([
    'За текущий месяц, «Тестовая категория»: расходы 240.00 EUR; среднее по месяцам с записями расходов за предыдущие три месяца — 120.00 EUR.',
  ]);
  expect(logger.warn).not.toHaveBeenCalled();
  expect(logger.error).not.toHaveBeenCalled();
});
