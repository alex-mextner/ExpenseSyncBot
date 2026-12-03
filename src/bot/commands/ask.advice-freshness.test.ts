/** Managed timing regressions: real SQLite facts must be current at advice delivery. */
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from 'bun:test';
import Big from 'big.js';
import { AdviceLogRepository } from '../../database/repositories/advice-log.repository';
import { BudgetRepository } from '../../database/repositories/budget.repository';
import { ExpenseRepository } from '../../database/repositories/expense.repository';
import { GroupRepository } from '../../database/repositories/group.repository';
import type { Group } from '../../database/types';
import type { StreamRoundOptions } from '../../services/ai/streaming';
import type { TriggerResult } from '../../services/analytics/types';
import { createTestDb } from '../../test-utils/db';
import { seedGroupAndUser } from '../../test-utils/fixtures';
import { mockDatabase } from '../../test-utils/mocks/database';
import { createMockLogger } from '../../test-utils/mocks/logger';
import { sanitizeHtmlForTelegram } from '../../utils/html';
import type { Ctx } from '../types';

const logger = createMockLogger();
mock.module('../../utils/logger.ts', () => ({ createLogger: () => logger, logger }));

const db = createTestDb();
const expenses = new ExpenseRepository(db);
const budgets = new BudgetRepository(db);
const groups = new GroupRepository(db);
const adviceLogs = new AdviceLogRepository(db);
const insertAdvice = adviceLogs.create.bind(adviceLogs);
adviceLogs.create = (data) => {
  const row = insertAdvice(data);
  db.run('UPDATE advice_log SET created_at = datetime(?) WHERE id = ?', [
    new Date().toISOString(),
    row.id,
  ]);
  const clocked = adviceLogs.findById(row.id);
  if (!clocked) throw new Error('Advice fixture was not persisted');
  return clocked;
};
const mocks = mockDatabase({
  bankAccounts: { findByGroupId: mock(() => []) },
  bankTransactions: {
    findByGroupId: mock(() => []),
    findPendingByConnectionId: mock(() => []),
  },
  bankConnections: { findActiveByGroupId: mock(() => []) },
  recurringPatterns: {
    getActiveByGroupId: mock(() => []),
    findOverdue: mock(() => []),
  },
});
mock.module('../../database', () => ({
  database: { ...mocks, db, expenses, budgets, groups, adviceLogs },
  _budgetWriter: () => budgets,
}));

function deferred() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
interface Generation {
  text?: string;
  wait?: Promise<void>;
  fail?: boolean;
}
let responses: Generation[] = [];
let entered = deferred();
let generationCalls = 0;
const stream = mock(async (_options: StreamRoundOptions) => {
  generationCalls++;
  entered.release();
  const response = responses.shift();
  if (!response) throw new Error('Unexpected advice generation');
  if (response.wait) await response.wait;
  if (response.fail) throw new Error('Synthetic provider unavailable');
  const text = response.text ?? '';
  return {
    text,
    toolCalls: [],
    finishReason: 'stop' as const,
    assistantMessage: { role: 'assistant' as const, content: text },
    providerUsed: 'synthetic-provider',
  };
});
mock.module('../../services/ai/streaming', () => ({
  aiStreamRound: stream,
  stripThinkingTags: (text: string) => text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim(),
  isRetryableError: () => false,
  getBackoffDelay: () => 0,
  classifyAiError: () => null,
  nextProvider: () => null,
}));

const visible = new Map<number, string>();
const freshSends: string[] = [];
let nextMessageId = 0;
let beforeFailedEdit: (() => void) | undefined;
let nextSendGate: Promise<void> | undefined;
mock.module('../../services/bank/telegram-sender', () => ({
  sendRichMessage: mock(async () => null),
  sendMessage: async (text: string) => {
    const gate = nextSendGate;
    nextSendGate = undefined;
    if (gate) await gate;
    const rendered = sanitizeHtmlForTelegram(text);
    const id = ++nextMessageId;
    visible.set(id, rendered);
    freshSends.push(rendered);
    return { message_id: id };
  },
  editMessageText: async (id: number, text: string) => {
    if (beforeFailedEdit) {
      const mutate = beforeFailedEdit;
      beforeFailedEdit = undefined;
      mutate();
      throw new Error('Synthetic failed edit');
    }
    visible.set(id, sanitizeHtmlForTelegram(text));
  },
  deleteMessage: async (id: number) => {
    visible.delete(id);
  },
  sendChatAction: async () => undefined,
  sendDirect: async () => null,
  withChatContext: async (_chatId: number, _threadId: number | null, fn: () => Promise<unknown>) =>
    fn(),
}));

// Keep analytics, source rendering, trigger selection, validation and delivery bookkeeping real.
const { spendingAnalytics } = await import('../../services/analytics/spending-analytics');
const { buildAdviceSourceFacts } = await import('../../services/ai/advice-sources');
const { checkSmartTriggers } = await import('../../services/analytics/advice-triggers');
const { StatusWriter } = await import('../../services/receipt/status-writer');
const { handleAdviceCommand, maybeSmartAdvice } = await import('./ask');
const { env } = await import('../../config/env');
const originalAutoAdvice = env.AUTO_ADVICE_ENABLED;
const commandContext = {} as Ctx['Command']; // /advice does not inspect command context.
let group: Group;
let userId: number;

function newGroup(): { group: Group; userId: number } {
  const ids = seedGroupAndUser(db);
  const found = groups.findById(ids.groupId);
  if (!found) throw new Error('Group fixture was not persisted');
  return { group: found, userId: ids.userId };
}
function expense(amount: number, category = 'Food', date = '2026-03-15') {
  db.run(
    'INSERT INTO expenses (group_id, user_id, date, category, comment, amount, currency, eur_amount) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [group.id, userId, date, category, 'Synthetic expense', amount, 'EUR', amount],
  );
}
function budgetFixture() {
  db.run(
    'INSERT INTO budgets (group_id, category, month, limit_amount, currency) VALUES (?, ?, ?, ?, ?)',
    [group.id, 'Food', '2026-03', 3000, 'EUR'],
  );
  expense(1900);
}
function anomalyFixture(categories: string[] = ['Food']) {
  for (const category of categories) {
    for (const date of ['2025-12-15', '2026-01-15', '2026-02-15']) expense(120, category, date);
    expense(450, category);
  }
}
function selectedTrigger(excludedTopic?: string): TriggerResult {
  const trigger = checkSmartTriggers(
    group.id,
    spendingAnalytics.getFinancialSnapshot(group.id),
    (candidate) => candidate.topic === excludedTopic,
  );
  if (!trigger) throw new Error('Fixture has no eligible advice');
  return trigger;
}
function selectedFact(trigger: TriggerResult): string {
  const fact = buildAdviceSourceFacts(spendingAnalytics.getFinancialSnapshot(group.id), trigger)[0];
  if (!fact) throw new Error('Fixture has no authoritative fact');
  return fact;
}
function budgetFact(): string {
  return 'За текущий месяц, «Food»: потрачено 1900.00 EUR; бюджет 3000.00 EUR.';
}
function visibleText(): string {
  return [...visible.values()].join('\n');
}
function deliveredCount(): number {
  return adviceLogs.countToday(group.id, '2026-03-15');
}
function priorAdvice(topic: string) {
  adviceLogs.create({
    group_id: group.id,
    tier: 'deep',
    trigger_type: 'manual',
    topic,
    advice_text: 'Synthetic delivered advice',
  });
}
function outcomes() {
  return adviceLogs.getRecent(group.id, 30);
}

beforeEach(() => {
  setSystemTime(new Date('2026-03-15T10:00:00Z'));
  ({ group, userId } = newGroup());
  responses = [];
  entered = deferred();
  generationCalls = 0;
  stream.mockClear();
  visible.clear();
  freshSends.length = 0;
  beforeFailedEdit = undefined;
  nextSendGate = undefined;
  env.AUTO_ADVICE_ENABLED = true;
});
afterEach(() => {
  setSystemTime();
  env.AUTO_ADVICE_ENABLED = originalAutoAdvice;
});
afterAll(() => db.close());

describe('advice delivery freshness and in-flight ownership', () => {
  test('different pending topics share one group reservation and cannot exceed the daily quota', async () => {
    anomalyFixture(['Food', 'Taxi']);
    priorAdvice('prior:first');
    priorAdvice('prior:second');
    const first = selectedTrigger();
    const second = selectedTrigger(first.topic);
    expect(first.topic).not.toBe(second.topic);
    expect(first.type).toBe('anomaly');
    expect(second.type).toBe('anomaly');
    expect(deliveredCount()).toBe(2);
    const gate = deferred();
    responses = [{ text: selectedFact(first), wait: gate.promise }, { text: selectedFact(second) }];
    const pending = maybeSmartAdvice(group.id);
    await entered.promise;
    let callsWhilePending: number;
    try {
      await maybeSmartAdvice(group.id);
      callsWhilePending = generationCalls;
    } finally {
      gate.release();
      await pending;
    }
    expect(callsWhilePending).toBe(1);
    expect(visible.size).toBe(1);
    expect(deliveredCount()).toBe(3);
    expect(outcomes().filter((row) => row.topic?.startsWith('attempted:'))).toHaveLength(1);
  });

  test('manual provider failure builds fallback from expenses saved while generation was pending', async () => {
    budgetFixture();
    const gate = deferred();
    responses = [{ fail: true, wait: gate.promise }, { fail: true }];
    const pending = handleAdviceCommand(commandContext, group);
    await entered.promise;
    expense(1000);
    gate.release();
    await pending;
    const current = new Big(1900).plus(1000).toFixed(2);
    expect(visible.size).toBe(1);
    expect(visibleText()).toContain('Подтверждённые данные');
    expect(visibleText()).toContain(`потрачено ${current} EUR; бюджет 3000.00 EUR`);
    expect(visibleText()).not.toContain('1900.00 EUR');
    expect(deliveredCount()).toBe(1);
    expect(outcomes()[0]?.advice_text).toContain(`${current} EUR`);
  });

  test('manual approved selection is revalidated and replaced with fresh facts after a database change', async () => {
    budgetFixture();
    const gate = deferred();
    responses = [{ text: budgetFact(), wait: gate.promise }];
    const pending = handleAdviceCommand(commandContext, group);
    await entered.promise;
    expense(1000);
    gate.release();
    await pending;
    expect(visible.size).toBe(1);
    expect(visibleText()).toContain('Подтверждённые данные');
    expect(visibleText()).toContain('2900.00 EUR');
    expect(visibleText()).not.toContain('1900.00 EUR');
    expect(outcomes()[0]?.advice_text).toContain('2900.00 EUR');
  });

  test('stale automatic selection retries current facts after the attempt cooldown', async () => {
    anomalyFixture();
    // Keep unrelated quick advice inactive so this tests the same anomaly topic.
    expense(900, 'Utilities', '2026-03-07');
    expect(
      spendingAnalytics.getFinancialSnapshot(group.id).velocity.acceleration,
    ).toBeLessThanOrEqual(0);
    const trigger = selectedTrigger();
    const oldFact = selectedFact(trigger);
    const gate = deferred();
    responses = [{ text: oldFact, wait: gate.promise }];
    const pending = maybeSmartAdvice(group.id);
    await entered.promise;
    expense(100);
    gate.release();
    await pending;
    expect(spendingAnalytics.getFinancialSnapshot(group.id).anomalies[0]?.current_month_total).toBe(
      550,
    );
    expect(visible.size).toBe(0);
    expect(freshSends).toHaveLength(0);
    expect(deliveredCount()).toBe(0);
    await maybeSmartAdvice(group.id);
    expect(generationCalls).toBe(1);
    expect(deliveredCount()).toBe(0);

    setSystemTime(new Date('2026-03-15T11:00:01Z'));
    const currentTrigger = selectedTrigger();
    expect(currentTrigger.topic).toBe(trigger.topic);
    const currentFact = selectedFact(currentTrigger);
    expect(currentFact).not.toBe(oldFact);
    responses = [{ text: currentFact }];
    await maybeSmartAdvice(group.id);
    expect(generationCalls).toBe(2);
    expect(freshSends).toHaveLength(1);
    expect(visibleText()).toContain(currentFact);
    expect(deliveredCount()).toBe(1);
    expect(outcomes().some((row) => row.topic?.startsWith('suppressed:'))).toBe(false);
  });

  test('unchanged automatic source selection still sends one acknowledged result', async () => {
    anomalyFixture();
    const fact = selectedFact(selectedTrigger());
    responses = [{ text: fact }];
    await maybeSmartAdvice(group.id);
    expect(generationCalls).toBe(1);
    expect(freshSends).toHaveLength(1);
    expect(visibleText()).toContain(fact);
    expect(deliveredCount()).toBe(1);
  });

  test('manual edit fallback refreshes facts again before the fresh send', async () => {
    budgetFixture();
    responses = [{ text: budgetFact() }];
    beforeFailedEdit = () => expense(1000);
    await handleAdviceCommand(commandContext, group);
    const delivered = freshSends.filter((text) => text.includes('EUR'));
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain('2900.00 EUR');
    expect(delivered[0]).not.toContain('1900.00 EUR');
    expect(outcomes()[0]?.advice_text).toContain('2900.00 EUR');
    expect(deliveredCount()).toBe(1);
  });

  for (const selection of ['approved', 'fallback'] as const) {
    test(`manual ${selection} facts refresh after the pending placeholder is acknowledged`, async () => {
      budgetFixture();
      const placeholder = deferred();
      const finalizeEntered = deferred();
      nextSendGate = placeholder.promise;
      responses = [{ text: selection === 'approved' ? budgetFact() : '' }];
      const originalFinalize = StatusWriter.prototype.finalize;
      const finalization = spyOn(StatusWriter.prototype, 'finalize').mockImplementation(function (
        this: InstanceType<typeof StatusWriter>,
        finalText,
      ) {
        finalizeEntered.release();
        return originalFinalize.call(this, finalText);
      });
      const pending = handleAdviceCommand(commandContext, group);
      try {
        await finalizeEntered.promise;
        expect(generationCalls).toBe(1);
        expect(visible.size).toBe(0);
        expect(deliveredCount()).toBe(0);
        expense(1000);
        placeholder.release();
        await pending;
        const current = new Big(1900).plus(1000).toFixed(2);
        expect(visible.size).toBe(1);
        expect(visibleText()).toContain('Подтверждённые данные');
        expect(visibleText()).toContain(`потрачено ${current} EUR; бюджет 3000.00 EUR`);
        expect(visibleText()).not.toContain('1900.00 EUR');
        expect(outcomes()[0]?.advice_text).toContain(`${current} EUR`);
        expect(outcomes()[0]?.advice_text).not.toContain('1900.00 EUR');
        expect(deliveredCount()).toBe(1);
      } finally {
        placeholder.release();
        await pending;
        finalization.mockRestore();
      }
    });
  }

  test('provider failure releases group ownership while preserving the ten minute tier backoff', async () => {
    anomalyFixture(['Food', 'Taxi']);
    // This control exercises alert backoff; keep a legitimate quick velocity trigger inactive.
    expense(900, 'Utilities', '2026-03-07');
    expect(spendingAnalytics.getFinancialSnapshot(group.id).velocity.acceleration).toBe(0);
    responses = [{ fail: true }, { fail: true }];
    await maybeSmartAdvice(group.id);
    expect(generationCalls).toBe(2);
    expect(deliveredCount()).toBe(0);
    await maybeSmartAdvice(group.id);
    expect(generationCalls).toBe(2);
    setSystemTime(new Date('2026-03-15T10:10:01Z'));
    responses = [{ text: selectedFact(selectedTrigger()) }];
    await maybeSmartAdvice(group.id);
    expect(generationCalls).toBe(3);
    expect(deliveredCount()).toBe(1);
    expect(freshSends).toHaveLength(1);
  });

  test('automatic eligibility is checked again when another delivery fills the quota during generation', async () => {
    anomalyFixture();
    priorAdvice('prior:first');
    priorAdvice('prior:second');
    const gate = deferred();
    responses = [{ text: selectedFact(selectedTrigger()), wait: gate.promise }];
    const pending = maybeSmartAdvice(group.id);
    await entered.promise;
    priorAdvice('manual:during-generation');
    gate.release();
    await pending;
    expect(deliveredCount()).toBe(3);
    expect(visible.size).toBe(0);
    expect(freshSends).toHaveLength(0);
  });
});
