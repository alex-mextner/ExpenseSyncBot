/** Suppressing one overdue recurring pattern must not starve the next eligible pattern. */
import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from 'bun:test';
import type { RecurringPattern } from '../../database/types';
import { createMockLogger } from '../../test-utils/mocks/logger';

const logMock = createMockLogger();
mock.module('../../utils/logger.ts', () => ({ createLogger: () => logMock, logger: logMock }));
const { buildTriggerSnapshot, checkSmartTriggers, mockAdviceLogs, recordAdviceSent } = await import(
  './advice-triggers.test-support'
);
const { database } = await import('../../database');
const pattern = (id: number, category: string, date: string): RecurringPattern => ({
  id,
  group_id: 8401,
  category,
  expected_amount: 100,
  currency: 'EUR',
  interval_days: 30,
  expected_day: null,
  tolerance_days: 2,
  last_seen_date: '2026-02-10',
  next_expected_date: date,
  status: 'active',
  created_at: '2026-01-01',
  updated_at: '2026-01-01',
});
let restore = () => {};
beforeEach(() => {
  setSystemTime(new Date('2026-03-24T10:00:00Z'));
  logMock.error.mockClear();
  logMock.warn.mockClear();
  const overdue = spyOn(database.recurringPatterns, 'findOverdue').mockReturnValue([
    pattern(1, 'Rent', '2026-03-10'),
    pattern(2, 'Insurance', '2026-03-12'),
  ]);
  restore = () => overdue.mockRestore();
});
afterEach(() => {
  restore();
  expect(logMock.error).not.toHaveBeenCalled();
  expect(logMock.warn).not.toHaveBeenCalled();
});

test('continues after a context-suppressed earliest pattern', () => {
  const selected = checkSmartTriggers(
    8401,
    buildTriggerSnapshot(),
    (candidate) => candidate.topic === 'recurring_missed:Rent:2026-03-10',
  );
  expect(selected?.topic).toBe('recurring_missed:Insurance:2026-03-12');
  expect(selected?.data).toMatchObject({ category: 'Insurance', overdue_count: 2 });
});

test('continues after an already-delivered earliest topic', () => {
  mockAdviceLogs.hasTopicThisMonth.mockImplementation(
    (groupId, topic) => groupId === 8402 && topic === 'recurring_missed:Rent:2026-03-10',
  );
  const selected = checkSmartTriggers(8402, buildTriggerSnapshot());
  expect(selected?.topic).toBe('recurring_missed:Insurance:2026-03-12');
});

test('the shared quick-advice cooldown still suppresses every candidate', () => {
  recordAdviceSent(8403, 'quick');
  expect(checkSmartTriggers(8403, buildTriggerSnapshot())).toBeNull();
});
