/** Shared deterministic fixtures, module mocks and clock resets for advice trigger suites. */
import { afterEach, beforeEach, mock, setSystemTime } from 'bun:test';
import type { BankConnection, BankTransaction, Group } from '../../database/types';
import { buildNeutralSnapshot } from '../../test-utils/fixtures';
import { mockDatabase } from '../../test-utils/mocks/database';
import type { AdviceLog, BudgetBurnRate, CategoryAnomaly, FinancialSnapshot } from './types';

// ── Mock database ──────────────────────────────────────────────────────

export const mockAdviceLogs = {
  countToday: mock(() => 0),
  hasTopicThisMonth: mock((_groupId: number, _topic: string, _monthStart: string) => false),
  getLastByTopic: mock(() => null as AdviceLog | null),
};

export const mockExpenses = {
  getCountForRange: mock(() => 0),
};

export const mockBankConnections = {
  findActiveByGroupId: mock(() => [] as BankConnection[]),
};

export const mockBankTransactions = {
  findPendingByConnectionId: mock(() => [] as BankTransaction[]),
  findByGroupId: mock(() => [] as BankTransaction[]),
};

// Trigger 7 only nags when the group receives bank cards, so it loads the group
// to read bank_cards_enabled. Default to cards-on so unrelated trigger tests are
// unaffected; the cards-off test overrides this explicitly.
export const mockGroups = {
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
export const { checkSmartTriggers, recordAdviceSent } = await import('./advice-triggers');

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

export function buildTriggerSnapshot(
  overrides: Partial<FinancialSnapshot> = {},
): FinancialSnapshot {
  return buildNeutralSnapshot({ projection: DEFAULT_PROJECTION, ...overrides });
}

export function buildBurnRate(overrides: Partial<BudgetBurnRate> = {}): BudgetBurnRate {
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

export function buildAnomaly(overrides: Partial<CategoryAnomaly> = {}): CategoryAnomaly {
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
