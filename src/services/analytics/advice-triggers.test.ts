/** Advice trigger qualification, factual alerts and delivery cooldowns. */
import { afterEach, beforeEach, describe, expect, mock, setSystemTime, test } from 'bun:test';
import type { BankConnection, BankTransaction, Group } from '../../database/types';
import { buildNeutralSnapshot } from '../../test-utils/fixtures';
import { mockDatabase } from '../../test-utils/mocks/database';
import type { CategoryTaAnalysis } from './ta/analyzer';
import type {
  AdviceLog,
  BudgetBurnRate,
  CategoryAnomaly,
  FinancialSnapshot,
  TechnicalAnalysis,
} from './types';

// ── Mock database ──────────────────────────────────────────────────────

const mockAdviceLogs = {
  countToday: mock(() => 0),
  hasTopicThisMonth: mock((_groupId: number, _topic: string, _monthStart: string) => false),
  getLastByTopic: mock(() => null as AdviceLog | null),
};

const mockExpenses = {
  getCountForRange: mock(() => 0),
};

const mockBankConnections = {
  findActiveByGroupId: mock(() => [] as BankConnection[]),
};

const mockBankTransactions = {
  findPendingByConnectionId: mock(() => [] as BankTransaction[]),
  findByGroupId: mock(() => [] as BankTransaction[]),
};

// Trigger 7 only nags when the group receives bank cards, so it loads the group
// to read bank_cards_enabled. Default to cards-on so unrelated trigger tests are
// unaffected; the cards-off test overrides this explicitly.
const mockGroups = {
  findById: mock(() => ({ bank_cards_enabled: 1 }) as unknown as Group),
};

const mockBankAccounts = {
  findByGroupId: mock(() => []),
};

const mockRecurringPatterns = {
  findOverdue: mock(() => []),
};

mock.module('../../database', () => ({
  database: mockDatabase({
    groups: mockGroups,
    adviceLogs: mockAdviceLogs,
    expenses: mockExpenses,
    bankConnections: mockBankConnections,
    bankTransactions: mockBankTransactions,
    bankAccounts: mockBankAccounts,
    recurringPatterns: mockRecurringPatterns,
  }),
}));

// Load real SpendingAnalytics with the mocked database so other test files
// that run after this one can still get the real class from the module cache.
const { SpendingAnalytics } = await import('./spending-analytics');

mock.module('./spending-analytics', () => ({
  SpendingAnalytics,
  spendingAnalytics: {
    getFinancialSnapshot: mock(() => buildTriggerSnapshot()),
  },
}));

// Import AFTER mocks are set up
const { checkSmartTriggers, recordAdviceSent } = await import('./advice-triggers');

// ── Helpers ────────────────────────────────────────────────────────────

// Populate the overall snapshot independently of category-local forecast eligibility.
// Budget warning tests qualify each burn rate through its own history/activity fields.
const DEFAULT_PROJECTION: FinancialSnapshot['projection'] = {
  days_elapsed: 15,
  days_in_month: 30,
  current_total: 500,
  projected_total: 1000,
  projected_vs_last_month: 100,
  confidence: 'medium',
  category_projections: [],
};

function buildTriggerSnapshot(overrides: Partial<FinancialSnapshot> = {}): FinancialSnapshot {
  return buildNeutralSnapshot({ projection: DEFAULT_PROJECTION, ...overrides });
}

function buildBurnRate(overrides: Partial<BudgetBurnRate> = {}): BudgetBurnRate {
  return {
    category: 'Food',
    budget_limit: 500,
    spent: 100,
    currency: 'EUR',
    days_elapsed: 10,
    days_remaining: 20,
    daily_burn_rate: 10,
    projected_total: 300,
    projected_overshoot: 0,
    forecast_available: true,
    runway_days: 40,
    status: 'on_track',
    ...overrides,
  };
}

function buildAnomaly(overrides: Partial<CategoryAnomaly> = {}): CategoryAnomaly {
  return {
    category: 'Entertainment',
    current_month_total: 300,
    avg_3_month: 100,
    deviation_ratio: 3.0,
    severity: 'significant',
    ...overrides,
  };
}

// ── Reset mocks between tests ──────────────────────────────────────────

beforeEach(() => {
  // 2026-03-23 is a Monday — fixes day-of-week-dependent tests
  setSystemTime(new Date('2026-03-23T10:00:00Z'));

  mockAdviceLogs.countToday.mockImplementation(() => 0);
  mockAdviceLogs.hasTopicThisMonth.mockImplementation(() => false);
  mockAdviceLogs.getLastByTopic.mockImplementation(() => null);
  mockExpenses.getCountForRange.mockImplementation(() => 0);
  mockBankConnections.findActiveByGroupId.mockImplementation(() => []);
  mockBankTransactions.findPendingByConnectionId.mockImplementation(() => []);
  mockGroups.findById.mockImplementation(() => ({ bank_cards_enabled: 1 }) as unknown as Group);

  // Clear cooldowns by recording a zeroed-out state:
  // Since cooldowns is a private Map, we can't clear it directly.
  // recordAdviceSent with a 'deep' tier doesn't set any cooldown,
  // so we just rely on the fact that each test group below handles
  // cooldowns explicitly where needed.
});

afterEach(() => {
  setSystemTime(); // reset to real time
});

// ═══════════════════════════════════════════════════════════════════════
// Tests for checkSmartTriggers
// ═══════════════════════════════════════════════════════════════════════

describe('checkSmartTriggers', () => {
  test('neutral snapshot with no anomalies or budget issues returns weekly_check on Monday', () => {
    // System time is set to Monday 2026-03-23 in beforeEach
    const snapshot = buildTriggerSnapshot();
    const result = checkSmartTriggers(9999, snapshot);
    // On a Monday with neutral snapshot, weekly_check fires
    expect(result).not.toBeNull();
    expect(result?.type).toBe('weekly_check');
    expect(result?.tier).toBe('quick');
  });

  test('returns null when daily advice limit is reached', () => {
    mockAdviceLogs.countToday.mockImplementation(() => 3);

    const snapshot = buildTriggerSnapshot({
      burnRates: [buildBurnRate({ status: 'exceeded', spent: 600 })],
    });

    const result = checkSmartTriggers(9998, snapshot);
    expect(result).toBeNull();
  });

  test('unavailable category forecast cannot leak a projected trigger payload', () => {
    setSystemTime(new Date('2026-03-24T10:00:00Z'));
    const snapshot = buildTriggerSnapshot({
      burnRates: [
        buildBurnRate({
          status: 'critical',
          spent: 100,
          budget_limit: 500,
          projected_total: 700,
          forecast_available: false,
        }),
      ],
    });
    expect(checkSmartTriggers(8101, snapshot)).toBeNull();
  });

  test('measured near-limit warning survives without projected or runway claims', () => {
    setSystemTime(new Date('2026-03-24T10:00:00Z'));
    const snapshot = buildTriggerSnapshot({
      projection: null,
      burnRates: [
        buildBurnRate({
          status: 'warning',
          spent: 95,
          budget_limit: 100,
          projected_total: 95,
          forecast_available: false,
        }),
      ],
    });
    const result = checkSmartTriggers(8102, snapshot);
    expect(result?.type).toBe('budget_threshold');
    expect(result?.data).toEqual({ category: 'Food', spent: 95, limit: 100, currency: 'EUR' });
    expect(result?.data).not.toHaveProperty('projected');
    expect(result?.data).not.toHaveProperty('runway');
  });

  test('budget warning triggers alert with projected data', () => {
    const snapshot = buildTriggerSnapshot({
      burnRates: [
        buildBurnRate({
          status: 'warning',
          category: 'Transport',
          projected_total: 700,
          budget_limit: 500,
          currency: 'EUR',
        }),
      ],
    });

    const result = checkSmartTriggers(9996, snapshot);
    expect(result).not.toBeNull();
    expect(result?.type).toBe('budget_threshold');
    expect(result?.tier).toBe('alert');
    expect(result?.data['projected']).toBe(700);
    expect(result?.data['limit']).toBe(500);
  });

  test('budget critical triggers alert', () => {
    const snapshot = buildTriggerSnapshot({
      burnRates: [
        buildBurnRate({
          status: 'critical',
          category: 'Rent',
          projected_total: 1200,
          budget_limit: 1000,
          currency: 'USD',
        }),
      ],
    });

    const result = checkSmartTriggers(9995, snapshot);
    expect(result).not.toBeNull();
    expect(result?.type).toBe('budget_threshold');
    expect(result?.tier).toBe('alert');
    expect(result?.topic).toContain('Rent');
    expect(result?.topic).toContain('100');
  });

  // ── Projection confidence gate ──────────────────────────────────────
  // Reproduces the false-alert bug: a lumpy one-off expense early in the
  // month (e.g. a car repair on day 2) produces a huge linear projection
  // and used to fire a `critical` budget-threshold alert. The spec says
  // projection-based triggers must be suppressed at low confidence.

  test('low-confidence projection suppresses critical burn-rate alert (lumpy car expense, day 2)', () => {
    // Tuesday — no weekly_check noise, so null means "all triggers suppressed"
    setSystemTime(new Date('2026-03-24T10:00:00Z'));

    const snapshot = buildTriggerSnapshot({
      // One car expense of 300 on day 2 of a 30-day month → linear extrapolation
      // projects 4500 for the month on a 500 budget. `computeBurnRates` marks
      // this `critical`, but projection.confidence is `low` (days_elapsed < 7)
      // so the alert must NOT fire.
      burnRates: [
        buildBurnRate({
          status: 'critical',
          category: 'Автомобиль',
          spent: 300,
          projected_total: 4500,
          budget_limit: 500,
          currency: 'EUR',
          days_elapsed: 2,
          days_remaining: 28,
        }),
      ],
      projection: {
        days_elapsed: 2,
        days_in_month: 30,
        current_total: 300,
        projected_total: 4500,
        projected_vs_last_month: 900,
        confidence: 'low',
        category_projections: [],
      },
    });

    const result = checkSmartTriggers(8001, snapshot);
    expect(result).toBeNull();
  });

  test('low-confidence projection suppresses warning burn-rate alert', () => {
    setSystemTime(new Date('2026-03-24T10:00:00Z'));

    const snapshot = buildTriggerSnapshot({
      burnRates: [
        buildBurnRate({
          status: 'warning',
          category: 'Продукты',
          projected_total: 450,
          budget_limit: 500,
          currency: 'EUR',
          days_elapsed: 3,
        }),
      ],
      projection: {
        days_elapsed: 3,
        days_in_month: 30,
        current_total: 150,
        projected_total: 1500,
        projected_vs_last_month: 300,
        confidence: 'low',
        category_projections: [],
      },
    });

    const result = checkSmartTriggers(8002, snapshot);
    expect(result).toBeNull();
  });

  test('first-day category forecast remains suppressed when the overall projection is null', () => {
    setSystemTime(new Date('2026-03-24T10:00:00Z'));

    const snapshot = buildTriggerSnapshot({
      burnRates: [
        buildBurnRate({
          status: 'critical',
          category: 'Транспорт',
          projected_total: 3000,
          budget_limit: 500,
          currency: 'EUR',
          days_elapsed: 1,
        }),
      ],
      projection: null,
    });

    const result = checkSmartTriggers(8004, snapshot);
    expect(result).toBeNull();
  });

  test('medium-confidence projection allows critical alert to fire', () => {
    // Past the first week: projection confidence is medium/high, the linear
    // extrapolation is trustworthy, and the alert should fire normally.
    const snapshot = buildTriggerSnapshot({
      burnRates: [
        buildBurnRate({
          status: 'critical',
          category: 'Rent',
          projected_total: 1200,
          budget_limit: 1000,
          currency: 'USD',
          days_elapsed: 15,
        }),
      ],
      projection: {
        days_elapsed: 15,
        days_in_month: 30,
        current_total: 600,
        projected_total: 1200,
        projected_vs_last_month: 120,
        confidence: 'medium',
        category_projections: [],
      },
    });

    const result = checkSmartTriggers(8005, snapshot);
    expect(result).not.toBeNull();
    expect(result?.type).toBe('budget_threshold');
    expect(result?.topic).toContain('Rent');
    expect(result?.topic).toContain('100');
  });

  test('significant category anomaly triggers alert', () => {
    const snapshot = buildTriggerSnapshot({
      anomalies: [
        buildAnomaly({
          category: 'Entertainment',
          severity: 'significant',
          current_month_total: 300,
          avg_3_month: 100,
          deviation_ratio: 3.0,
        }),
      ],
    });

    const result = checkSmartTriggers(9994, snapshot);
    expect(result).not.toBeNull();
    expect(result?.type).toBe('anomaly');
    expect(result?.tier).toBe('alert');
    expect(result?.topic).toContain('Entertainment');
    expect(result?.data['category']).toBe('Entertainment');
    expect(result?.data['current']).toBe(300);
    expect(result?.data['average']).toBe(100);
    expect(result?.data['ratio']).toBe(3.0);
  });

  test('extreme anomaly triggers alert', () => {
    const snapshot = buildTriggerSnapshot({
      anomalies: [buildAnomaly({ severity: 'extreme', deviation_ratio: 5.0 })],
    });

    const result = checkSmartTriggers(9993, snapshot);
    expect(result).not.toBeNull();
    expect(result?.type).toBe('anomaly');
    expect(result?.tier).toBe('alert');
  });

  test('mild anomaly does NOT trigger', () => {
    const snapshot = buildTriggerSnapshot({
      anomalies: [buildAnomaly({ severity: 'mild', deviation_ratio: 1.2 })],
    });

    const result = checkSmartTriggers(9992, snapshot);
    // Mild anomalies are below the threshold — should not fire anomaly trigger.
    // May still return null or a lower-priority trigger depending on date.
    if (result) {
      expect(result.type).not.toBe('anomaly');
    }
  });

  test('velocity spike (accelerating > 50%) triggers quick advice', () => {
    const snapshot = buildTriggerSnapshot({
      velocity: {
        period_1_daily_avg: 30,
        period_2_daily_avg: 60,
        acceleration: 100,
        trend: 'accelerating',
      },
    });

    const result = checkSmartTriggers(9991, snapshot);
    expect(result).not.toBeNull();
    expect(result?.type).toBe('velocity_spike');
    expect(result?.tier).toBe('quick');
    expect(result?.data['acceleration']).toBe(100);
  });

  test('budget warning takes priority over anomaly (priority order)', () => {
    const snapshot = buildTriggerSnapshot({
      burnRates: [
        buildBurnRate({
          status: 'warning',
          category: 'Food',
          projected_total: 600,
          budget_limit: 500,
        }),
      ],
      anomalies: [buildAnomaly({ severity: 'extreme' })],
    });

    const result = checkSmartTriggers(9990, snapshot);
    expect(result).not.toBeNull();
    // Budget threshold fires first because it's checked before anomalies
    expect(result?.type).toBe('budget_threshold');
  });

  test('already-sent topic this month is skipped', () => {
    mockAdviceLogs.hasTopicThisMonth.mockImplementation(() => true);

    const snapshot = buildTriggerSnapshot({
      burnRates: [buildBurnRate({ status: 'exceeded', category: 'Food', spent: 600 })],
      anomalies: [buildAnomaly({ severity: 'extreme' })],
      velocity: {
        period_1_daily_avg: 30,
        period_2_daily_avg: 60,
        acceleration: 100,
        trend: 'accelerating',
      },
    });

    // All topics already sent this month — nothing should fire.
    // Velocity spike checks getLastByTopic, not hasTopicThisMonth,
    // so mock getLastByTopic to return a recent velocity_spike entry.
    mockAdviceLogs.getLastByTopic.mockImplementation(
      () => ({ topic: 'velocity_spike', created_at: new Date().toISOString() }) as AdviceLog,
    );

    const result = checkSmartTriggers(9989, snapshot);
    // Should be null because budget+anomaly topics are "already sent this month"
    // and velocity was sent recently (within 7 days)
    expect(result).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════
// Tests for recordAdviceSent + cooldown behavior
// ═══════════════════════════════════════════════════════════════════════

describe('recordAdviceSent + cooldown', () => {
  test('alert cooldown (1h): blocks second alert trigger immediately after', () => {
    // Use a unique groupId to avoid interference from other tests
    const groupId = 7001;

    // First call: anomaly (alert tier) should fire
    const snapshot = buildTriggerSnapshot({
      anomalies: [buildAnomaly({ category: 'A', severity: 'significant' })],
    });

    const first = checkSmartTriggers(groupId, snapshot);
    expect(first).not.toBeNull();
    expect(first?.tier).toBe('alert');

    // Record that we sent both tiers to fully lock this group
    recordAdviceSent(groupId, 'alert');
    recordAdviceSent(groupId, 'quick');

    // Second call with another anomaly — should be blocked by cooldown
    const snapshot2 = buildTriggerSnapshot({
      anomalies: [buildAnomaly({ category: 'B', severity: 'extreme' })],
    });

    const second = checkSmartTriggers(groupId, snapshot2);
    // Alert cooldown (1h) blocks alert triggers, quick cooldown (4h) blocks quick triggers
    expect(second).toBeNull();
  });

  test('quick cooldown (4h): blocks velocity spike after recording', () => {
    const groupId = 7002;

    const snapshot = buildTriggerSnapshot({
      velocity: {
        period_1_daily_avg: 30,
        period_2_daily_avg: 60,
        acceleration: 100,
        trend: 'accelerating',
      },
    });

    const first = checkSmartTriggers(groupId, snapshot);
    expect(first).not.toBeNull();
    expect(first?.tier).toBe('quick');

    recordAdviceSent(groupId, 'quick');

    const second = checkSmartTriggers(groupId, snapshot);
    // Weekly check is also 'quick' tier, so it's blocked too.
    // The only remaining triggers (budget/anomaly) are 'alert' tier and not present.
    // So result should be null.
    expect(second).toBeNull();
  });

  test('alert cooldown does NOT block quick tier triggers', () => {
    const groupId = 7003;

    // Record an alert-tier advice
    recordAdviceSent(groupId, 'alert');

    // Velocity spike is 'quick' tier — should still fire
    const snapshot = buildTriggerSnapshot({
      velocity: {
        period_1_daily_avg: 30,
        period_2_daily_avg: 60,
        acceleration: 100,
        trend: 'accelerating',
      },
    });

    const result = checkSmartTriggers(groupId, snapshot);
    expect(result).not.toBeNull();
    expect(result?.tier).toBe('quick');
  });
});

// ═══════════════════════════════════════════════════════════════════════
// Additional edge cases
// ═══════════════════════════════════════════════════════════════════════

describe('edge cases', () => {
  test('weekly_check returns correct topic format with week number', () => {
    // Monday 2026-03-23 set in beforeEach
    const snapshot = buildTriggerSnapshot();
    const result = checkSmartTriggers(8001, snapshot);
    expect(result).not.toBeNull();
    expect(result?.type).toBe('weekly_check');
    // topic format: weekly_check:YYYY-ww
    expect(result?.topic).toMatch(/^weekly_check:\d{4}-\d+$/);
  });

  test('weekly_check does NOT fire on a non-Monday (Tuesday)', () => {
    // Override to Tuesday
    setSystemTime(new Date('2026-03-24T10:00:00Z')); // Tuesday
    const snapshot = buildTriggerSnapshot();
    const result = checkSmartTriggers(8002, snapshot);
    // No budget/anomaly/velocity — should return null on non-Monday
    expect(result).toBeNull();
  });

  test('weekly_check does NOT fire on Sunday', () => {
    setSystemTime(new Date('2026-03-22T10:00:00Z')); // Sunday
    const snapshot = buildTriggerSnapshot();
    const result = checkSmartTriggers(8003, snapshot);
    expect(result).toBeNull();
  });

  test('multiple budgets: only the first warning one fires', () => {
    const snapshot = buildTriggerSnapshot({
      burnRates: [
        buildBurnRate({ status: 'on_track', category: 'Food', spent: 100 }),
        buildBurnRate({
          status: 'warning',
          category: 'Transport',
          projected_total: 600,
          budget_limit: 500,
        }),
        buildBurnRate({
          status: 'critical',
          category: 'Rent',
          projected_total: 1200,
          budget_limit: 1000,
        }),
      ],
    });
    const result = checkSmartTriggers(8004, snapshot);
    expect(result).not.toBeNull();
    expect(result?.type).toBe('budget_threshold');
    // First non-on_track budget fires (Transport comes before Rent)
    expect(result?.data['category']).toBe('Transport');
  });

  test('budget warning topic includes "80" threshold', () => {
    const snapshot = buildTriggerSnapshot({
      burnRates: [buildBurnRate({ status: 'warning', category: 'Gym' })],
    });
    const result = checkSmartTriggers(8005, snapshot);
    expect(result).not.toBeNull();
    expect(result?.topic).toContain('80');
  });

  test('budget critical topic includes "100" threshold', () => {
    const snapshot = buildTriggerSnapshot({
      burnRates: [buildBurnRate({ status: 'critical', category: 'Rent' })],
    });
    const result = checkSmartTriggers(8006, snapshot);
    expect(result).not.toBeNull();
    expect(result?.topic).toContain('100');
  });

  test('velocity spike at exactly 50% acceleration does NOT trigger (boundary: > 50 required)', () => {
    const snapshot = buildTriggerSnapshot({
      velocity: {
        period_1_daily_avg: 50,
        period_2_daily_avg: 75,
        acceleration: 50, // exactly at boundary — not > 50
        trend: 'accelerating',
      },
    });
    // Use Tuesday to avoid weekly_check interference
    setSystemTime(new Date('2026-03-24T10:00:00Z'));
    const result = checkSmartTriggers(8007, snapshot);
    expect(result).toBeNull();
  });

  test('velocity spike at 51% acceleration DOES trigger', () => {
    const snapshot = buildTriggerSnapshot({
      velocity: {
        period_1_daily_avg: 50,
        period_2_daily_avg: 75.5,
        acceleration: 51,
        trend: 'accelerating',
      },
    });
    const result = checkSmartTriggers(8008, snapshot);
    expect(result).not.toBeNull();
    expect(result?.type).toBe('velocity_spike');
    expect(result?.data['acceleration']).toBe(51);
  });

  test('velocity trend stable does NOT trigger velocity_spike even with high acceleration number', () => {
    const snapshot = buildTriggerSnapshot({
      velocity: {
        period_1_daily_avg: 50,
        period_2_daily_avg: 100,
        acceleration: 100,
        trend: 'stable', // not 'accelerating'
      },
    });
    // Use Tuesday to avoid weekly_check
    setSystemTime(new Date('2026-03-24T10:00:00Z'));
    const result = checkSmartTriggers(8009, snapshot);
    expect(result).toBeNull();
  });

  test('first_expense_of_month fires when expenseCount === 1 and date <= 3', () => {
    // Use March 1 (day 1 of month, also not Monday to isolate)
    setSystemTime(new Date('2026-03-01T10:00:00Z')); // Sunday
    mockExpenses.getCountForRange.mockImplementation(() => 1);
    const snapshot = buildTriggerSnapshot();
    const result = checkSmartTriggers(8010, snapshot);
    expect(result).not.toBeNull();
    expect(result?.type).toBe('first_expense_of_month');
    expect(result?.tier).toBe('quick');
    expect(result?.data['month']).toMatch(/^\d{4}-\d{2}$/);
  });

  test('first_expense_of_month does NOT fire when count > 1', () => {
    setSystemTime(new Date('2026-03-01T10:00:00Z'));
    mockExpenses.getCountForRange.mockImplementation(() => 5);
    const snapshot = buildTriggerSnapshot();
    const result = checkSmartTriggers(8011, snapshot);
    expect(result).toBeNull();
  });

  test('first_expense_of_month does NOT fire after day 3', () => {
    setSystemTime(new Date('2026-03-05T10:00:00Z')); // day 5
    mockExpenses.getCountForRange.mockImplementation(() => 1);
    const snapshot = buildTriggerSnapshot();
    const result = checkSmartTriggers(8012, snapshot);
    expect(result).toBeNull();
  });

  test('velocity_spike cooldown: second call within 7 days is blocked', () => {
    const groupId = 8013;
    const sevenDaysAgo = new Date('2026-03-23T10:00:00Z').getTime() - 6 * 24 * 60 * 60 * 1000;
    mockAdviceLogs.getLastByTopic.mockImplementation(
      () =>
        ({
          topic: 'velocity_spike',
          created_at: new Date(sevenDaysAgo).toISOString(),
        }) as AdviceLog,
    );

    // Use Tuesday to avoid weekly_check interference
    setSystemTime(new Date('2026-03-24T10:00:00Z'));
    const snapshot = buildTriggerSnapshot({
      velocity: {
        period_1_daily_avg: 30,
        period_2_daily_avg: 80,
        acceleration: 167,
        trend: 'accelerating',
      },
    });
    const result = checkSmartTriggers(groupId, snapshot);
    // Within 7 days — should be blocked
    expect(result).toBeNull();
  });

  test('velocity_spike fires after 7-day cooldown expires', () => {
    const groupId = 8014;
    const moreThan7DaysAgo = new Date('2026-03-23T10:00:00Z').getTime() - 8 * 24 * 60 * 60 * 1000;
    mockAdviceLogs.getLastByTopic.mockImplementation(
      () =>
        ({
          topic: 'velocity_spike',
          created_at: new Date(moreThan7DaysAgo).toISOString(),
        }) as AdviceLog,
    );

    const snapshot = buildTriggerSnapshot({
      velocity: {
        period_1_daily_avg: 30,
        period_2_daily_avg: 80,
        acceleration: 167,
        trend: 'accelerating',
      },
    });
    const result = checkSmartTriggers(groupId, snapshot);
    // More than 7 days ago — should fire
    expect(result).not.toBeNull();
    expect(result?.type).toBe('velocity_spike');
  });

  test('velocity_spike with an unparseable last-alert created_at is treated as in cooldown', () => {
    mockAdviceLogs.getLastByTopic.mockImplementation(
      () => ({ topic: 'velocity_spike', created_at: 'not-a-date' }) as AdviceLog,
    );
    setSystemTime(new Date('2026-03-24T10:00:00Z'));
    const snapshot = buildTriggerSnapshot({
      velocity: {
        period_1_daily_avg: 30,
        period_2_daily_avg: 80,
        acceleration: 167,
        trend: 'accelerating',
      },
    });
    expect(checkSmartTriggers(8099, snapshot)).toBeNull();
  });

  test('projection-based alert (critical) suppressed in first 5 days', () => {
    setSystemTime(new Date('2026-03-24T10:00:00Z')); // Tuesday — no weekly_check
    const snapshot = buildNeutralSnapshot({
      burnRates: [
        buildBurnRate({
          status: 'critical',
          category: 'Car',
          days_elapsed: 4, // day 4 < 5
          projected_total: 1200,
          budget_limit: 500,
          currency: 'EUR',
        }),
      ],
    });
    const result = checkSmartTriggers(9050, snapshot);
    // Should NOT fire — too early for projection-based alerts
    expect(result).toBeNull();
  });

  test('projection-based alert (warning) suppressed in first 5 days', () => {
    setSystemTime(new Date('2026-03-24T10:00:00Z'));
    const snapshot = buildNeutralSnapshot({
      burnRates: [
        buildBurnRate({
          status: 'warning',
          category: 'Car',
          days_elapsed: 3,
          projected_total: 450,
          budget_limit: 500,
          currency: 'EUR',
        }),
      ],
    });
    const result = checkSmartTriggers(9051, snapshot);
    expect(result).toBeNull();
  });

  test('exceeded status never fires from checkSmartTriggers (handled by checkBudgetLimit)', () => {
    setSystemTime(new Date('2026-03-24T10:00:00Z')); // Tuesday — no weekly_check
    const snapshot = buildNeutralSnapshot({
      burnRates: [
        buildBurnRate({
          status: 'exceeded',
          category: 'Car',
          days_elapsed: 10,
          spent: 600,
          budget_limit: 500,
          currency: 'EUR',
        }),
      ],
    });
    const result = checkSmartTriggers(9052, snapshot);
    // exceeded is handled by checkBudgetLimit in expense-saver.ts, not here
    expect(result).toBeNull();
  });

  test('critical alert fires after day 5', () => {
    setSystemTime(new Date('2026-03-24T10:00:00Z'));
    const snapshot = buildTriggerSnapshot({
      burnRates: [
        buildBurnRate({
          status: 'critical',
          category: 'Food',
          days_elapsed: 10,
          projected_total: 1200,
          budget_limit: 500,
          currency: 'EUR',
        }),
      ],
    });
    const result = checkSmartTriggers(9053, snapshot);
    expect(result).not.toBeNull();
    expect(result?.type).toBe('budget_threshold');
  });

  test('exceeded status is never returned by checkSmartTriggers (handled by checkBudgetLimit)', () => {
    setSystemTime(new Date('2026-03-24T10:00:00Z')); // Tuesday — no weekly_check
    const snapshot = buildTriggerSnapshot({
      burnRates: [
        buildBurnRate({
          status: 'exceeded',
          category: 'Путешествия',
          budget_limit: 500,
          spent: 600,
        }),
      ],
    });
    const result = checkSmartTriggers(9001, snapshot);
    expect(result).toBeNull();
  });

  test('budget_limit=0 with status warning does NOT trigger (disabled category)', () => {
    setSystemTime(new Date('2026-03-24T10:00:00Z'));
    const snapshot = buildTriggerSnapshot({
      burnRates: [
        buildBurnRate({
          status: 'warning',
          category: 'Путешествия',
          budget_limit: 0,
          projected_total: 0,
        }),
      ],
    });
    const result = checkSmartTriggers(9002, snapshot);
    expect(result).toBeNull();
  });

  test('budget_limit=0 with status critical does NOT trigger (disabled category)', () => {
    setSystemTime(new Date('2026-03-24T10:00:00Z'));
    const snapshot = buildTriggerSnapshot({
      burnRates: [
        buildBurnRate({
          status: 'critical',
          category: 'Путешествия',
          budget_limit: 0,
          projected_total: 0,
        }),
      ],
    });
    const result = checkSmartTriggers(9003, snapshot);
    expect(result).toBeNull();
  });

  test('all trigger types return correct tier', () => {
    // alert tier — anomaly fires at alert tier
    const alertSnap = buildTriggerSnapshot({
      anomalies: [buildAnomaly({ severity: 'significant' })],
    });
    const alertResult = checkSmartTriggers(8015, alertSnap);
    expect(alertResult?.tier).toBe('alert');

    // quick tier — velocity (use unique groupId, Tuesday to avoid weekly check overlap)
    setSystemTime(new Date('2026-03-24T10:00:00Z'));
    const quickSnap = buildTriggerSnapshot({
      velocity: {
        period_1_daily_avg: 30,
        period_2_daily_avg: 80,
        acceleration: 167,
        trend: 'accelerating',
      },
    });
    const quickResult = checkSmartTriggers(8016, quickSnap);
    expect(quickResult?.tier).toBe('quick');
  });

  test('pending_bank_transactions trigger fires when there are pending txs', () => {
    // Tuesday — no weekly_check interference
    setSystemTime(new Date('2026-03-24T10:00:00Z'));

    // 1 active connection with 3 pending transactions
    mockBankConnections.findActiveByGroupId.mockImplementation(
      () => [{ id: 42 }] as BankConnection[],
    );
    mockBankTransactions.findPendingByConnectionId.mockImplementation(
      () => [{ id: 1 }, { id: 2 }, { id: 3 }] as BankTransaction[],
    );

    const snapshot = buildTriggerSnapshot();
    const result = checkSmartTriggers(8017, snapshot);

    expect(result).not.toBeNull();
    expect(result?.type).toBe('pending_bank_transactions');
    expect(result?.tier).toBe('quick');
    expect(result?.data['count']).toBe(3);
    expect(result?.topic).toMatch(/^pending_bank_transactions:\d{4}-\d{2}-\d{2}$/);
  });

  test('pending_bank_transactions does NOT fire when no pending txs', () => {
    // Tuesday — no weekly_check interference
    setSystemTime(new Date('2026-03-24T10:00:00Z'));

    // mockBankConnections returns [] by default (reset in beforeEach)
    const snapshot = buildTriggerSnapshot();
    const result = checkSmartTriggers(8018, snapshot);

    expect(result).toBeNull();
  });

  test('pending_bank_transactions does NOT fire when bank cards are disabled', () => {
    // Tuesday — no weekly_check interference
    setSystemTime(new Date('2026-03-24T10:00:00Z'));

    // Pending txs exist, but the group has cards off: with no in-chat confirm
    // path the reminder would point at something the user cannot act on.
    mockGroups.findById.mockImplementation(() => ({ bank_cards_enabled: 0 }) as unknown as Group);
    mockBankConnections.findActiveByGroupId.mockImplementation(
      () => [{ id: 42 }] as BankConnection[],
    );
    mockBankTransactions.findPendingByConnectionId.mockImplementation(
      () => [{ id: 1 }, { id: 2 }, { id: 3 }] as BankTransaction[],
    );

    const snapshot = buildTriggerSnapshot();
    const result = checkSmartTriggers(8019, snapshot);

    expect(result).toBeNull();
  });
});

// ── TA triggers ───────────────────────────────────────────────────────

/** Builds a minimal CategoryTaAnalysis with overrideable fields used by triggers */
function buildTaCategory(
  overrides: {
    category?: string;
    isAnomaly?: boolean;
    anomalyCount?: number;
    zScore?: number;
    direction?: 'rising' | 'falling' | 'stable';
    confidence?: number;
    macdCrossover?: 'bullish' | 'bearish' | 'none';
    ensemble?: number;
  } = {},
): CategoryTaAnalysis {
  const z = overrides.zScore ?? 0;
  return {
    category: overrides.category ?? 'TestCat',
    monthsOfData: 6,
    currentMonthSpent: 0,
    forecasts: {
      sma3: 200,
      wma3: 200,
      kama: 200,
      median: 200,
      holt: { forecast: 200, level: 200, trend: 0 },
      theta: { forecast: 200 },
      quantiles: { p50: 190, p75: 220, p90: 250, p95: 270 },
      croston: null,
      holtWinters: null,
      ensemble: overrides.ensemble ?? 200,
    },
    volatility: {
      bollingerBands: { upper: 250, middle: 200, lower: 150, bandwidth: 0.5, percentB: 0.5 },
      atr: 20,
      keltner: { upper: 240, lower: 160, middle: 200 },
      donchian: {
        upper: 250,
        lower: 150,
        middle: 200,
        isBreakoutHigh: false,
        isBreakoutLow: false,
      },
      historicalVol: 0.1,
      maEnvelopes: { upper: 220, lower: 180, middle: 200 },
      percentiles: { p10: 130, p25: 160, p50: 200, p75: 240, p90: 270 },
    },
    anomaly: {
      zScore: {
        zScore: z,
        direction: z >= 0 ? 'high' : 'low',
        isAnomaly: overrides.isAnomaly ?? false,
      },
      modifiedZScore: { zScore: z, direction: z >= 0 ? 'high' : 'low', isAnomaly: false },
      iqr: { q1: 160, q3: 240, iqr: 80, lowerBound: 40, upperBound: 360, isOutlier: false },
      isAnomaly: overrides.isAnomaly ?? false,
      anomalyCount: overrides.anomalyCount ?? 0,
    },
    trend: {
      regression: { slope: 0, intercept: 200, r2: 0.5, forecast: 200, monthlyChange: 0 },
      cusum: { values: [], shiftDetected: false, shiftIndex: -1 },
      rsi: { value: 50, signal: 'neutral' },
      macd: { macd: 0, signal: 0, histogram: 0, crossover: overrides.macdCrossover ?? 'none' },
      roc1: 0,
      roc3: 0,
      momentum3: 0,
      ewmaControl: { outOfControl: false, value: 200 },
      changePoints: [],
      hurst: { value: 0.5, type: 'random_walk' },
      pivotPoints: { support1: 150, support2: 100, pivot: 200, resistance1: 250, resistance2: 300 },
      direction: overrides.direction ?? 'stable',
      confidence: overrides.confidence ?? 0.5,
    },
  };
}

function buildTa(categories: CategoryTaAnalysis[]): TechnicalAnalysis {
  return { categories, correlations: [] };
}

describe('ta_anomaly trigger', () => {
  beforeEach(() => {
    setSystemTime(new Date('2026-03-15T10:00:00Z'));
    mockAdviceLogs.countToday.mockReturnValue(0);
    mockAdviceLogs.hasTopicThisMonth.mockReturnValue(false);
    mockAdviceLogs.getLastByTopic.mockReturnValue(null);
  });

  test('fires when anomalyCount >= 2', () => {
    const snapshot = buildNeutralSnapshot({
      technicalAnalysis: buildTa([
        buildTaCategory({ category: 'Shopping', isAnomaly: true, anomalyCount: 2, zScore: 2.5 }),
      ]),
    });

    const result = checkSmartTriggers(1, snapshot);
    expect(result).not.toBeNull();
    expect(result?.type).toBe('ta_anomaly');
    expect(result?.tier).toBe('alert');
    expect(result?.data['category']).toBe('Shopping');
  });

  test('does NOT fire when anomalyCount < 2', () => {
    const snapshot = buildNeutralSnapshot({
      technicalAnalysis: buildTa([
        buildTaCategory({ category: 'Food', isAnomaly: true, anomalyCount: 1, zScore: 2.0 }),
      ]),
    });

    const result = checkSmartTriggers(1, snapshot);
    expect(result === null || result.type !== 'ta_anomaly').toBe(true);
  });

  test('does NOT fire when already sent this month', () => {
    mockAdviceLogs.hasTopicThisMonth.mockImplementation(
      // biome-ignore lint/suspicious/noExplicitAny: test mock with extra params
      ((...args: any[]) => args[1] === 'ta_anomaly:Shopping') as () => boolean,
    );

    const snapshot = buildNeutralSnapshot({
      technicalAnalysis: buildTa([
        buildTaCategory({ category: 'Shopping', isAnomaly: true, anomalyCount: 3, zScore: 3.0 }),
      ]),
    });

    const result = checkSmartTriggers(1, snapshot);
    expect(result === null || result.type !== 'ta_anomaly').toBe(true);
  });
});

describe('ta_trend_change trigger', () => {
  beforeEach(() => {
    setSystemTime(new Date('2026-03-15T10:00:00Z'));
    mockAdviceLogs.countToday.mockReturnValue(0);
    mockAdviceLogs.hasTopicThisMonth.mockReturnValue(false);
    mockAdviceLogs.getLastByTopic.mockReturnValue(null);
  });

  test('fires on bullish MACD + rising + high confidence', () => {
    const snapshot = buildNeutralSnapshot({
      technicalAnalysis: buildTa([
        buildTaCategory({
          category: 'Entertainment',
          direction: 'rising',
          confidence: 0.7,
          macdCrossover: 'bullish',
          ensemble: 250,
        }),
      ]),
    });

    const result = checkSmartTriggers(1, snapshot);
    expect(result).not.toBeNull();
    expect(result?.type).toBe('ta_trend_change');
    expect(result?.tier).toBe('quick');
    expect(result?.data['category']).toBe('Entertainment');
    expect(result?.data['direction']).toBe('rising');
  });

  test('does NOT fire when confidence < 0.6', () => {
    const snapshot = buildNeutralSnapshot({
      technicalAnalysis: buildTa([
        buildTaCategory({
          category: 'Transport',
          direction: 'rising',
          confidence: 0.4,
          macdCrossover: 'bullish',
        }),
      ]),
    });

    const result = checkSmartTriggers(1, snapshot);
    expect(result === null || result.type !== 'ta_trend_change').toBe(true);
  });

  test('does NOT fire on bearish MACD crossover', () => {
    const snapshot = buildNeutralSnapshot({
      technicalAnalysis: buildTa([
        buildTaCategory({
          category: 'Food',
          direction: 'rising',
          confidence: 0.8,
          macdCrossover: 'bearish',
        }),
      ]),
    });

    const result = checkSmartTriggers(1, snapshot);
    expect(result === null || result.type !== 'ta_trend_change').toBe(true);
  });
});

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
