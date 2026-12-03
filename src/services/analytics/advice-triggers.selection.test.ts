/** Advice candidate suppression and independent forecast/measured topic selection. */
import { beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import {
  buildAnomaly,
  buildBurnRate,
  buildTriggerSnapshot,
  checkSmartTriggers,
  mockAdviceLogs,
  recordAdviceSent,
} from './advice-triggers.test-support';
import type { BudgetBurnRate, FinancialSnapshot } from './types';

describe('context suppression during candidate selection', () => {
  test('skips a suppressed budget category and evaluates the next category', () => {
    const snapshot = buildTriggerSnapshot({
      burnRates: [
        buildBurnRate({ category: 'First', status: 'warning', spent: 450 }),
        buildBurnRate({ category: 'Second', status: 'warning', spent: 450 }),
      ],
    });
    const selected = checkSmartTriggers(
      8201,
      snapshot,
      (trigger) => trigger.data['category'] === 'First',
    );
    expect(selected?.type).toBe('budget_threshold');
    expect(selected?.data['category']).toBe('Second');
  });

  test('skips a suppressed anomaly category and evaluates the next anomaly', () => {
    const snapshot = buildTriggerSnapshot({
      anomalies: [buildAnomaly({ category: 'First' }), buildAnomaly({ category: 'Second' })],
    });
    const selected = checkSmartTriggers(
      8202,
      snapshot,
      (trigger) => trigger.data['category'] === 'First',
    );
    expect(selected?.type).toBe('anomaly');
    expect(selected?.data['category']).toBe('Second');
  });

  test('continues through lower priorities including velocity and weekly candidates', () => {
    const checked: string[] = [];
    const checkedTopics: string[] = [];
    const snapshot = buildTriggerSnapshot({
      burnRates: [buildBurnRate({ status: 'warning', spent: 450, projected_total: 475 })],
      anomalies: [buildAnomaly()],
      velocity: {
        period_1_daily_avg: 10,
        period_2_daily_avg: 20,
        acceleration: 100,
        trend: 'accelerating',
      },
    });
    const selected = checkSmartTriggers(8203, snapshot, (trigger) => {
      checked.push(trigger.type);
      checkedTopics.push(trigger.topic);
      return true;
    });
    expect(selected).toBeNull();
    expect(checked).toEqual([
      'budget_threshold',
      'budget_threshold',
      'anomaly',
      'velocity_spike',
      'weekly_check',
    ]);
    expect(checkedTopics.slice(0, 2)).toEqual([
      'budget_threshold:Food:measured',
      'budget_threshold:Food:80',
    ]);
  });
});

describe('independent forecast and measured budget alerts', () => {
  beforeEach(() => setSystemTime(new Date('2026-03-24T10:00:00Z')));

  function withBurn(overrides: Partial<BudgetBurnRate>): FinancialSnapshot {
    return buildTriggerSnapshot({ burnRates: [buildBurnRate(overrides)] });
  }

  function rememberDeliveredTopics(): Set<string> {
    const sent = new Set<string>();
    mockAdviceLogs.hasTopicThisMonth.mockImplementation((_groupId, topic) => sent.has(topic));
    return sent;
  }

  test('a delivered forecast warning cannot hide the measured near-limit candidate', () => {
    const sent = rememberDeliveredTopics();
    const forecast = checkSmartTriggers(
      71001,
      withBurn({ status: 'warning', projected_total: 450 }),
    );
    expect(forecast?.topic).toBe('budget_threshold:Food:80');
    if (!forecast) throw new Error('Expected supported forecast');
    sent.add(forecast.topic);

    const measured = checkSmartTriggers(
      71001,
      withBurn({
        status: 'warning',
        spent: 460,
        projected_total: 490,
      }),
    );
    expect(measured?.topic).toBe('budget_threshold:Food:measured');
    expect(measured?.data).toEqual({ category: 'Food', spent: 460, limit: 500, currency: 'EUR' });
  });

  test('a delivered measured warning cannot hide an independently eligible forecast candidate', () => {
    const sent = rememberDeliveredTopics();
    const measured = checkSmartTriggers(
      71002,
      withBurn({
        status: 'on_track',
        spent: 460,
        forecast_available: false,
      }),
    );
    expect(measured?.data).toEqual({ category: 'Food', spent: 460, limit: 500, currency: 'EUR' });
    if (!measured) throw new Error('Expected factual warning');
    sent.add(measured.topic);

    const forecast = checkSmartTriggers(
      71002,
      withBurn({
        status: 'warning',
        spent: 460,
        projected_total: 490,
      }),
    );
    expect(forecast?.topic).toBe('budget_threshold:Food:80');
    expect(forecast?.data).toEqual({
      category: 'Food',
      projected: 490,
      limit: 500,
      currency: 'EUR',
    });
  });

  test('a forecast-specific suppression does not suppress the measured candidate', () => {
    const trigger = checkSmartTriggers(
      71003,
      withBurn({ status: 'warning', spent: 460, projected_total: 490 }),
      (candidate) => candidate.topic === 'budget_threshold:Food:80',
    );
    expect(trigger?.topic).toBe('budget_threshold:Food:measured');
    expect(trigger?.data).toHaveProperty('spent', 460);
  });

  test('a measured-specific suppression still evaluates the forecast candidate', () => {
    const trigger = checkSmartTriggers(
      71004,
      withBurn({ status: 'warning', spent: 460, projected_total: 490 }),
      (candidate) => candidate.topic === 'budget_threshold:Food:measured',
    );
    expect(trigger?.topic).toBe('budget_threshold:Food:80');
    expect(trigger?.data).toHaveProperty('projected', 490);
  });

  test('exactly reaching the limit sends one factual alert without a follow-up forecast duplicate', () => {
    const sent = rememberDeliveredTopics();
    const snapshot = withBurn({ status: 'critical', spent: 500, projected_total: 700 });
    const trigger = checkSmartTriggers(71005, snapshot);
    expect(trigger?.topic).toBe('budget_threshold:Food:measured');
    expect(trigger?.data).toEqual({ category: 'Food', spent: 500, limit: 500, currency: 'EUR' });
    if (!trigger) throw new Error('Expected factual limit alert');
    sent.add(trigger.topic);
    expect(checkSmartTriggers(71005, snapshot)).toBeNull();
  });

  test('exceeded budgets remain the saver responsibility', () => {
    const snapshot = withBurn({ status: 'exceeded', spent: 501, projected_total: 700 });
    expect(checkSmartTriggers(71006, snapshot)).toBeNull();
  });

  test('the existing delivery cooldown still gates both alert candidates', () => {
    recordAdviceSent(71007, 'alert');
    expect(
      checkSmartTriggers(
        71007,
        withBurn({
          status: 'warning',
          spent: 460,
          projected_total: 490,
        }),
      ),
    ).toBeNull();
  });
});
