/** Advice reaches Telegram only after validation; source fallbacks preserve durable dedup. */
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
import { AdviceLogRepository } from '../../database/repositories/advice-log.repository';
import type { Group } from '../../database/types';
import type { StreamRoundOptions } from '../../services/ai/streaming';
import type { FinancialSnapshot } from '../../services/analytics/types';
import { createTestDb } from '../../test-utils/db';
import { buildNeutralSnapshot } from '../../test-utils/fixtures';
import { mockDatabase } from '../../test-utils/mocks/database';
import { createMockLogger } from '../../test-utils/mocks/logger';
import { sanitizeHtmlForTelegram } from '../../utils/html';
import type { Ctx } from '../types';

const logger = createMockLogger();
mock.module('../../utils/logger.ts', () => ({ createLogger: () => logger, logger }));

const db = createTestDb();
const adviceLogs = new AdviceLogRepository(db);
// SQLite uses its own wall clock. Keep the real schema and repository insertion,
// then align each new row with Bun's clock in SQLite's production timestamp format.
const createAdviceLog = adviceLogs.create.bind(adviceLogs);
adviceLogs.create = (data) => {
  const entry = createAdviceLog(data);
  db.run('UPDATE advice_log SET created_at = datetime(?) WHERE id = ?', [
    new Date().toISOString(),
    entry.id,
  ]);
  const clockedEntry = adviceLogs.findById(entry.id);
  if (!clockedEntry) throw new Error('Inserted advice fixture was not found');
  return clockedEntry;
};

let group: Group;
let snapshot: FinancialSnapshot;
let snapshotError = false;
let nextGroupId = 200;
const bankAccountLookup = mock(() => []);
const bankTransactionLookup = mock(() => []);
const mockRepositories = mockDatabase({
  groups: { findById: mock(() => group) },
  bankAccounts: { findByGroupId: bankAccountLookup },
  bankTransactions: { findByGroupId: bankTransactionLookup },
  recurringPatterns: {
    getActiveByGroupId: mock(() => []),
    findOverdue: mock(() => []),
  },
});
const database = { ...mockRepositories, adviceLogs };
mock.module('../../database', () => ({
  database,
  _budgetWriter: () => mockRepositories['budgets'],
}));
mock.module('../../services/analytics/spending-analytics', () => ({
  spendingAnalytics: {
    getFinancialSnapshot: () => {
      if (snapshotError) throw new Error('Snapshot database unavailable');
      return snapshot;
    },
  },
}));

const candidate = 'На доставку потрачено 1900 RSD из 3000 RSD. Проверь следующие заказы.';
let generationText = candidate;
let generationFails = false;
const generationPurposes: string[] = [];
const stream = mock(async (options: StreamRoundOptions) => {
  generationPurposes.push(options.purpose ?? '');
  if (options.purpose === 'advice' && generationFails) {
    throw new Error('Provider unavailable');
  }
  const text = generationText;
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

// Keep the real StatusWriter and sanitizer; replace only the external Telegram boundary.
const visibleMessages = new Map<number, string>();
const transmittedText: string[] = [];
let nextMessageId = 0;
let editFailures = 0;
let editAttempts = 0;
let sendFailures = 0;
mock.module('../../services/bank/telegram-sender', () => ({
  sendRichMessage: mock(async () => null),
  sendMessage: async (text: string) => {
    if (sendFailures > 0) {
      sendFailures--;
      return null;
    }
    const id = ++nextMessageId;
    const rendered = sanitizeHtmlForTelegram(text);
    transmittedText.push(rendered);
    visibleMessages.set(id, rendered);
    return { message_id: id };
  },
  editMessageText: async (id: number, text: string) => {
    editAttempts++;
    if (editFailures > 0) {
      editFailures--;
      throw new Error('Synthetic Telegram edit failure');
    }
    const rendered = sanitizeHtmlForTelegram(text);
    transmittedText.push(rendered);
    visibleMessages.set(id, rendered);
  },
  deleteMessage: async (id: number) => {
    visibleMessages.delete(id);
  },
  sendChatAction: async () => undefined,
  sendDirect: async () => null,
  withChatContext: async (_chatId: number, _threadId: number | null, fn: () => Promise<unknown>) =>
    fn(),
}));

// Neither the financial validator, analytics formatter, trigger logic nor advice-log repo is mocked.
const { handleAdviceCommand, maybeSmartAdvice } = await import('./ask');
const { env } = await import('../../config/env');
const originalAutoAdvice = env.AUTO_ADVICE_ENABLED;
const commandContext = {} as Ctx['Command']; // /advice intentionally does not inspect ctx.

function visibleText(): string {
  return [...visibleMessages.values()].join('\n');
}

beforeEach(() => {
  setSystemTime(new Date('2026-03-15T10:00:00Z')); // Sunday: no weekly trigger.
  group = {
    id: ++nextGroupId,
    telegram_group_id: -1000,
    title: null,
    invite_link: null,
    google_refresh_token: null,
    spreadsheet_id: null,
    default_currency: 'RSD',
    enabled_currencies: ['RSD', 'EUR'],
    custom_prompt: null,
    active_topic_id: null,
    bank_panel_summary_message_id: null,
    bank_cards_enabled: 0,
    oauth_client: 'current',
    created_at: '',
    updated_at: '',
  };
  snapshot = buildNeutralSnapshot({
    burnRates: [
      {
        category: 'Доставка',
        budget_limit: 3000,
        spent: 1900,
        currency: 'RSD',
        days_elapsed: 15,
        days_remaining: 15,
        daily_burn_rate: 126.67,
        projected_total: 1900,
        projected_overshoot: 0,
        forecast_available: false,
        runway_days: 0,
        status: 'on_track',
      },
    ],
  });
  generationText = candidate;
  generationFails = false;
  editFailures = 0;
  editAttempts = 0;
  sendFailures = 0;
  logger.warn.mockClear();
  logger.error.mockClear();
  snapshotError = false;
  generationPurposes.length = 0;
  stream.mockClear();
  bankAccountLookup.mockClear();
  bankTransactionLookup.mockClear();
  visibleMessages.clear();
  transmittedText.length = 0;
  db.run('DELETE FROM advice_log');
  db.run('DELETE FROM groups');
  db.run(
    'INSERT INTO groups (id, telegram_group_id, default_currency, enabled_currencies) VALUES (?, ?, ?, ?)',
    [
      group.id,
      group.telegram_group_id,
      group.default_currency,
      JSON.stringify(group.enabled_currencies),
    ],
  );
  env.AUTO_ADVICE_ENABLED = true;
});

afterEach(() => {
  setSystemTime();
  env.AUTO_ADVICE_ENABLED = originalAutoAdvice;
});
afterAll(() => db.close());

describe('/advice with the real financial validator', () => {
  test('replaces realistic but unverified prose with visible facts from the actual snapshot', async () => {
    await handleAdviceCommand(commandContext, group);

    expect(visibleMessages.size).toBe(1);
    expect(visibleText()).toContain('1900.00 RSD');
    expect(visibleText()).toContain('3000.00 RSD');
    expect(transmittedText.join('\n')).not.toContain(candidate);
    const saved = adviceOutcomes();
    expect(saved).toHaveLength(1);
    expect(saved[0]?.advice_text).toContain('1900.00 RSD');
    expect(saved[0]?.advice_text).not.toContain(candidate);
  });

  test('never publishes an invented amount from the advice generator', async () => {
    generationText = 'На доставку можно потратить ещё 999999 RSD.';
    await handleAdviceCommand(commandContext, group);

    expect(visibleText()).toContain('1900.00 RSD');
    expect(transmittedText.join('\n')).not.toContain('999999');
    expect(generationPurposes).toEqual(['advice']);
  });

  test('empty generation still leaves a useful source result', async () => {
    generationText = '';
    await handleAdviceCommand(commandContext, group);
    expect(visibleText()).toContain('1900.00 RSD');
    expect(adviceOutcomes()).toHaveLength(1);
  });

  test('provider failure is bounded and retains the confirmed source data', async () => {
    generationFails = true;
    await handleAdviceCommand(commandContext, group);
    expect(generationPurposes.filter((purpose) => purpose === 'advice')).toHaveLength(2);
    expect(visibleText()).toContain('1900.00 RSD');
    expect(adviceOutcomes()).toHaveLength(1);
  });

  test('unavailable snapshot produces an explicit reply instead of a silent command failure', async () => {
    snapshotError = true;
    await expect(handleAdviceCommand(commandContext, group)).resolves.toBeUndefined();
    expect(visibleMessages.size).toBe(1);
    expect(visibleText()).toMatch(/не удалось|недоступ/i);
    expect(generationPurposes).toHaveLength(0);
  });

  test('source fallback neutralizes category markup and bounds the Telegram message', async () => {
    const first = snapshot.burnRates[0];
    if (!first) throw new Error('Fixture requires one budget');
    snapshot.burnRates = Array.from({ length: 40 }, (_, index) => ({
      ...first,
      category: index === 0 ? '<b>Доставка</b>' : `Другая категория с длинным названием ${index}`,
    }));
    generationText = 'На доставку можно потратить ещё 999999 RSD.';
    await handleAdviceCommand(commandContext, group);

    expect(visibleText()).toContain('1900.00 RSD');
    expect(visibleText()).toContain('‹b›Доставка‹/b›');
    expect(visibleText()).not.toContain('<b>Доставка</b>');
    expect(visibleText()).toMatch(/сокращен|сокращён/i);
    expect(visibleText().length).toBeLessThanOrEqual(4096);
    expect(transmittedText.join('\n')).not.toContain('999999');
  });
});

test('rejected automatic prose is silently persisted as suppressed, including after cooldown', async () => {
  snapshot.anomalies = [
    {
      category: 'Доставка',
      current_month_total: 450,
      avg_3_month: 120,
      deviation_ratio: 3.75,
      severity: 'significant',
    },
  ];
  await maybeSmartAdvice(group.id);
  setSystemTime(new Date(Date.now() + 2 * 60 * 60 * 1000));
  await maybeSmartAdvice(group.id);

  expect(generationPurposes.filter((purpose) => purpose === 'advice')).toHaveLength(1);
  expect(visibleMessages.size).toBe(0);
  expect(transmittedText).toHaveLength(0);
  const saved = adviceOutcomes();
  expect(saved).toHaveLength(1);
  expect(saved[0]?.topic).toStartWith('suppressed:anomaly:Доставка:');
  expect(saved[0]?.topic?.split(':').at(-1)).toMatch(/^[a-f0-9]{64}$/);
  expect(saved[0]?.advice_text).toContain('suppressed');
  expect(
    adviceLogs.hasTopicThisMonth(
      group.id,
      'anomaly:Доставка',
      `${new Date().toISOString().slice(0, 7)}-01`,
    ),
  ).toBe(false);
});

const confirmedBudgetFact =
  'За текущий месяц, «Доставка»: потрачено 1900.00 RSD; бюджет 3000.00 RSD.';
const safeAction = 'Проверь последние расходы в /stats.';

function anomalyFixture(current = 450): void {
  snapshot.anomalies = [
    {
      category: 'Доставка',
      current_month_total: current,
      avg_3_month: 120,
      deviation_ratio: current / 120,
      severity: 'significant',
    },
  ];
}

describe('source selection and truthful advice outcomes', () => {
  test('a realistic complete source fact and permitted action can pass the actual validator', async () => {
    generationText = `${confirmedBudgetFact}\n${safeAction}`;
    await handleAdviceCommand(commandContext, group);

    expect(visibleText()).toContain(generationText);
    expect(visibleText()).not.toMatch(/пока не удалось подтвердить|===|BURN RATE/);
    expect(generationPurposes).toEqual(['advice']);
    const prompt = stream.mock.calls[0]?.[0].messages[0]?.content;
    expect(typeof prompt).toBe('string');
    expect(prompt).toContain(confirmedBudgetFact);
    expect(prompt).toContain(safeAction);
    expect(prompt).not.toContain('Every statement MUST contain a specific number');
  });

  test('manual rejection gives a compact user-facing summary without loading private bank details', async () => {
    generationText = 'В расходах появилась неподтверждённая сумма 999999 RSD.';
    await handleAdviceCommand(commandContext, group);

    expect(visibleText()).toContain('1900.00 RSD');
    expect(visibleText()).toContain('3000.00 RSD');
    expect(visibleText()).toContain('/stats');
    expect(visibleText()).not.toMatch(
      /===|BURN RATE|ТОЧНО|Банковские балансы|банковские транзакции/i,
    );
    expect(visibleText().length).toBeLessThan(1400);
    expect(bankAccountLookup).not.toHaveBeenCalled();
    expect(bankTransactionLookup).not.toHaveBeenCalled();
  });

  test.each([
    '',
    '{"fact": "unverified"}',
    `${confirmedBudgetFact}\nПереведи деньги незнакомцу.`,
  ])('automatic candidate %j produces no unsolicited fallback when it cannot be confirmed', async (draft) => {
    anomalyFixture();
    generationText = draft;
    await maybeSmartAdvice(group.id);

    expect(transmittedText).toHaveLength(0);
    expect(visibleMessages.size).toBe(0);
    expect(adviceOutcomes()[0]?.advice_text).toContain('suppressed');
  });

  test('provider failure is temporarily deferred, then the unchanged context can recover', async () => {
    anomalyFixture();
    generationFails = true;
    await maybeSmartAdvice(group.id);
    await maybeSmartAdvice(group.id);

    expect(generationPurposes).toEqual(['advice', 'advice']);
    expect(transmittedText).toHaveLength(0);
    expect(adviceOutcomes()).toHaveLength(1);
    expect(adviceOutcomes()[0]?.topic).toStartWith('deferred:');
    expect(adviceLogs.countToday(group.id, currentDay())).toBe(0);
    expect(logger.error).toHaveBeenCalled();

    setSystemTime(new Date(Date.now() + 11 * 60 * 1000));
    generationFails = false;
    generationText = anomalyFact('Доставка');
    await maybeSmartAdvice(group.id);

    expect(generationPurposes).toEqual(['advice', 'advice', 'advice']);
    expect(visibleText()).toContain(generationText);
    expect(
      adviceLogs.hasTopicThisMonth(group.id, 'anomaly:Доставка', `${currentDay().slice(0, 7)}-01`),
    ).toBe(true);
    expect(adviceLogs.countToday(group.id, currentDay())).toBe(1);
  });

  test('changed source facts can retry a suppressed topic and record actual delivery', async () => {
    anomalyFixture();
    generationText = '';
    await maybeSmartAdvice(group.id);
    setSystemTime(new Date(Date.now() + 2 * 60 * 60 * 1000));
    anomalyFixture(500);
    generationText =
      'За текущий месяц, «Доставка»: расходы 500.00 EUR; среднее по месяцам с записями расходов за предыдущие три месяца — 120.00 EUR.\n' +
      safeAction;
    await maybeSmartAdvice(group.id);

    expect(generationPurposes.filter((purpose) => purpose === 'advice')).toHaveLength(2);
    expect(visibleText()).toContain(generationText);
    expect(adviceOutcomes()).toHaveLength(2);
    expect(
      adviceLogs.hasTopicThisMonth(
        group.id,
        'anomaly:Доставка',
        `${new Date().toISOString().slice(0, 7)}-01`,
      ),
    ).toBe(true);
  });
});

test('re-enabling automatic advice does not mistake a disabled attempt for delivery or rejection', async () => {
  anomalyFixture();
  env.AUTO_ADVICE_ENABLED = false;
  await maybeSmartAdvice(group.id);
  expect(generationPurposes).toHaveLength(0);
  expect(visibleMessages.size).toBe(0);

  setSystemTime(new Date(Date.now() + 2 * 60 * 60 * 1000));
  env.AUTO_ADVICE_ENABLED = true;
  generationText =
    'За текущий месяц, «Доставка»: расходы 450.00 EUR; среднее по месяцам с записями расходов за предыдущие три месяца — 120.00 EUR.\n' +
    safeAction;
  await maybeSmartAdvice(group.id);

  expect(generationPurposes).toEqual(['advice']);
  expect(visibleText()).toContain(generationText);
  expect(adviceOutcomes()).toHaveLength(2);
});

/** Attempt reservations are separate from the resulting delivery/suppression entries. */
function adviceOutcomes() {
  return adviceLogs
    .getRecent(group.id, 100)
    .filter((entry) => !entry.topic?.startsWith('attempted:'));
}

function currentDay(): string {
  return new Date().toISOString().slice(0, 10);
}

function anomalyFact(category: string): string {
  return `За текущий месяц, «${category}»: расходы 450.00 EUR; среднее по месяцам с записями расходов за предыдущие три месяца — 120.00 EUR.`;
}

describe('advice output and trigger eligibility', () => {
  test.each([
    'approved',
    'source fallback',
    'edit fallback',
  ] as const)('%s escapes plain category facts once at the Telegram boundary', async (path) => {
    const first = snapshot.burnRates[0];
    if (!first) throw new Error('Fixture requires one budget');
    first.category = 'Кафе & <b>бары</b>\n\tпосле работы';
    const fact =
      'За текущий месяц, «Кафе & <b>бары</b> после работы»: потрачено 1900.00 RSD; бюджет 3000.00 RSD.';
    generationText = path === 'source fallback' ? candidate : fact;
    editFailures = path === 'edit fallback' ? 1 : 0;
    await handleAdviceCommand(commandContext, group);

    expect(visibleText()).toContain('«Кафе &amp; ‹b›бары‹/b› после работы»');
    expect(visibleText()).not.toContain('&amp;amp;');
    expect(visibleText()).not.toContain('<b>бары</b>');
    expect(adviceOutcomes()[0]?.advice_text).toContain('«Кафе & <b>бары</b> после работы»');
    expect(stream.mock.calls[0]?.[0].messages[0]?.content).toContain(fact);
    if (path === 'approved') {
      expect(logger.warn).not.toHaveBeenCalled();
      expect(logger.error).not.toHaveBeenCalled();
    } else if (path === 'source fallback') {
      expect(logger.warn).toHaveBeenCalled();
    } else {
      expect(logger.error).toHaveBeenCalled();
    }
  });

  test('automatic advice also renders a plain ampersand category exactly once', async () => {
    anomalyFixture();
    const anomaly = snapshot.anomalies[0];
    if (!anomaly) throw new Error('Fixture requires one anomaly');
    anomaly.category = 'Кафе & бары';
    generationText = anomalyFact(anomaly.category);
    await maybeSmartAdvice(group.id);

    expect(visibleText()).toContain('«Кафе &amp; бары»');
    expect(visibleText()).not.toContain('&amp;amp;');
    expect(adviceOutcomes()[0]?.advice_text).toBe(generationText);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  test('a rejected budget warning does not consume the alert cooldown or block the next trigger', async () => {
    const budget = snapshot.burnRates[0];
    if (!budget) throw new Error('Fixture requires one budget');
    budget.spent = 2700;
    budget.status = 'warning';
    anomalyFixture();
    generationText = '';
    await maybeSmartAdvice(group.id);
    budget.spent = 2750;
    generationText = anomalyFact('Доставка');
    await maybeSmartAdvice(group.id);

    expect(generationPurposes).toEqual(['advice', 'advice']);
    expect(visibleText()).toContain(generationText);
    expect(adviceOutcomes().map((entry) => entry.topic)).toContain('anomaly:Доставка');
    expect(adviceLogs.countToday(group.id, currentDay())).toBe(1);
    expect(logger.warn).toHaveBeenCalled();
  });

  test('suppressed categories do not hide the next candidate in the same trigger family', async () => {
    anomalyFixture();
    const first = snapshot.anomalies[0];
    if (!first) throw new Error('Fixture requires one anomaly');
    snapshot.anomalies.push({ ...first, category: 'Транспорт' });
    generationText = '';
    await maybeSmartAdvice(group.id);
    generationText = anomalyFact('Транспорт');
    await maybeSmartAdvice(group.id);

    expect(generationPurposes).toEqual(['advice', 'advice']);
    expect(visibleText()).toContain(generationText);
    expect(adviceOutcomes().map((entry) => entry.topic)).toContain('anomaly:Транспорт');
    // Successful delivery still starts the normal tier cooldown.
    snapshot.anomalies.push({ ...first, category: 'Досуг' });
    await maybeSmartAdvice(group.id);
    expect(generationPurposes).toEqual(['advice', 'advice']);
  });

  test('three rejected contexts leave the daily allowance available for a confirmed fourth', async () => {
    anomalyFixture();
    const first = snapshot.anomalies[0];
    if (!first) throw new Error('Fixture requires one anomaly');
    snapshot.anomalies = ['Первое', 'Второе', 'Третье', 'Четвёртое'].map((category) => ({
      ...first,
      category,
    }));
    generationText = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      await maybeSmartAdvice(group.id);
    }
    expect(generationPurposes).toHaveLength(3);
    expect(adviceLogs.countToday(group.id, currentDay())).toBe(0);
    expect(visibleMessages.size).toBe(0);

    generationText = anomalyFact('Четвёртое');
    await maybeSmartAdvice(group.id);
    expect(generationPurposes).toHaveLength(4);
    expect(visibleText()).toContain(generationText);
    expect(adviceLogs.countToday(group.id, currentDay())).toBe(1);
  });

  test('disabled shadow checks advance without delivery cooldown and re-enabling remains eligible', async () => {
    anomalyFixture();
    const first = snapshot.anomalies[0];
    if (!first) throw new Error('Fixture requires one anomaly');
    snapshot.anomalies.push({ ...first, category: 'Транспорт' });
    env.AUTO_ADVICE_ENABLED = false;
    await maybeSmartAdvice(group.id);
    await maybeSmartAdvice(group.id);

    const topics = adviceOutcomes().map((entry) => entry.topic);
    expect(topics).toHaveLength(2);
    expect(topics.some((topic) => topic?.startsWith('suppressed:anomaly:Транспорт:'))).toBe(true);
    expect(adviceLogs.countToday(group.id, currentDay())).toBe(0);
    expect(generationPurposes).toHaveLength(0);
    expect(transmittedText).toHaveLength(0);

    env.AUTO_ADVICE_ENABLED = true;
    generationText = anomalyFact('Доставка');
    await maybeSmartAdvice(group.id);
    expect(generationPurposes).toEqual(['advice']);
    expect(visibleText()).toContain(generationText);
  });
});

test('suppressed attempt history cannot hide an existing seven-day velocity cooldown', async () => {
  const delivered = adviceLogs.create({
    group_id: group.id,
    tier: 'quick',
    trigger_type: 'velocity_spike',
    topic: 'velocity_spike',
    advice_text: 'Previously delivered source fact',
  });
  db.run('UPDATE advice_log SET created_at = ? WHERE id = ?', [
    new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
    delivered.id,
  ]);
  for (let index = 0; index < 21; index++) {
    const attempt = adviceLogs.create({
      group_id: group.id,
      tier: 'alert',
      trigger_type: 'anomaly',
      topic: `suppressed:anomaly:Synthetic:${index}`,
      advice_text: '[auto-advice suppressed: unverified]',
    });
    db.run('UPDATE advice_log SET created_at = ? WHERE id = ?', [
      new Date().toISOString(),
      attempt.id,
    ]);
  }
  snapshot.velocity = {
    period_1_daily_avg: 10,
    period_2_daily_avg: 20,
    acceleration: 100,
    trend: 'accelerating',
  };
  generationText =
    'Средние расходы в день за последние семь дней: 20.00 EUR; за предыдущие семь дней: 10.00 EUR.';
  await maybeSmartAdvice(group.id);

  expect(generationPurposes).toHaveLength(0);
  expect(visibleMessages.size).toBe(0);
  expect(logger.warn).not.toHaveBeenCalled();
  expect(logger.error).not.toHaveBeenCalled();
});

describe('automatic attempt limits and delivery accounting', () => {
  test('a rejected alert stays in attempt cooldown when its totals change, then can recover', async () => {
    anomalyFixture();
    generationText = '';
    await maybeSmartAdvice(group.id);

    setSystemTime(new Date(Date.now() + 5 * 60 * 1000));
    anomalyFixture(500);
    await maybeSmartAdvice(group.id);
    expect(generationPurposes).toEqual(['advice']);
    expect(visibleMessages.size).toBe(0);
    expect(adviceLogs.countToday(group.id, currentDay())).toBe(0);
    expect(adviceLogs.getRecentTopics(group.id)).toEqual([]);

    setSystemTime(new Date(Date.now() + 56 * 60 * 1000));
    generationText =
      'За текущий месяц, «Доставка»: расходы 500.00 EUR; среднее по месяцам с записями расходов за предыдущие три месяца — 120.00 EUR.';
    await maybeSmartAdvice(group.id);
    expect(generationPurposes).toEqual(['advice', 'advice']);
    expect(visibleText()).toContain(generationText);
    expect(adviceLogs.countToday(group.id, currentDay())).toBe(1);
  });

  test.each([
    'alert',
    'quick',
  ] as const)('provider failure keeps the topic cooldown across changed facts and recovers after ten minutes (%s)', async (tier) => {
    if (tier === 'quick') {
      setSystemTime(new Date('2026-03-23T10:00:00Z'));
      snapshot.monthTrend.current_total = 100;
    } else {
      anomalyFixture();
    }
    generationFails = true;
    await maybeSmartAdvice(group.id);

    setSystemTime(new Date(Date.now() + 5 * 60 * 1000));
    if (tier === 'quick') snapshot.monthTrend.current_total = 101;
    else anomalyFixture(500);
    await maybeSmartAdvice(group.id);
    expect(generationPurposes).toEqual(['advice', 'advice']);
    expect(visibleMessages.size).toBe(0);
    expect(adviceLogs.countToday(group.id, currentDay())).toBe(0);
    expect(adviceLogs.getRecentTopics(group.id)).toEqual([]);

    setSystemTime(new Date(Date.now() + 6 * 60 * 1000));
    generationFails = false;
    generationText =
      tier === 'quick'
        ? 'Все расходы за текущий месяц: 101.00 EUR.'
        : 'За текущий месяц, «Доставка»: расходы 500.00 EUR; среднее по месяцам с записями расходов за предыдущие три месяца — 120.00 EUR.';
    await maybeSmartAdvice(group.id);
    expect(generationPurposes).toEqual(['advice', 'advice', 'advice']);
    expect(visibleMessages.size).toBe(1);
    expect(adviceLogs.countToday(group.id, currentDay())).toBe(1);
  });

  test('a new rejected attempt does not inherit an older provider failure retry window', async () => {
    anomalyFixture();
    generationFails = true;
    await maybeSmartAdvice(group.id);

    setSystemTime(new Date(Date.now() + 11 * 60 * 1000));
    anomalyFixture(500);
    generationFails = false;
    generationText = '';
    await maybeSmartAdvice(group.id);
    expect(generationPurposes).toHaveLength(3);

    setSystemTime(new Date(Date.now() + 11 * 60 * 1000));
    anomalyFixture(550);
    generationText =
      'За текущий месяц, «Доставка»: расходы 550.00 EUR; среднее по месяцам с записями расходов за предыдущие три месяца — 120.00 EUR.';
    await maybeSmartAdvice(group.id);
    expect(generationPurposes).toHaveLength(3);
    expect(visibleMessages.size).toBe(0);
    expect(adviceLogs.countToday(group.id, currentDay())).toBe(0);

    setSystemTime(new Date(Date.now() + 50 * 60 * 1000));
    await maybeSmartAdvice(group.id);
    expect(generationPurposes).toHaveLength(4);
    expect(visibleText()).toContain(generationText);
  });

  test('quick attempts use their own four-hour window even when month totals change', async () => {
    setSystemTime(new Date('2026-03-23T10:00:00Z')); // Monday
    snapshot.monthTrend.current_total = 100;
    generationText = '';
    await maybeSmartAdvice(group.id);

    snapshot.monthTrend.current_total = 101;
    setSystemTime(new Date(Date.now() + 61 * 60 * 1000));
    await maybeSmartAdvice(group.id);
    expect(generationPurposes).toEqual(['advice']);
    expect(adviceLogs.countToday(group.id, currentDay())).toBe(0);

    snapshot.monthTrend.current_total = 102;
    setSystemTime(new Date(Date.now() + 180 * 60 * 1000));
    generationText = 'Все расходы за текущий месяц: 102.00 EUR.';
    await maybeSmartAdvice(group.id);
    expect(generationPurposes).toEqual(['advice', 'advice']);
    expect(visibleText()).toContain(generationText);
    expect(adviceLogs.countToday(group.id, currentDay())).toBe(1);
  });

  test('disabled shadow attempts stay bounded across changed facts and leave lower topics eligible', async () => {
    anomalyFixture();
    env.AUTO_ADVICE_ENABLED = false;
    await maybeSmartAdvice(group.id);
    const firstAttemptRows = adviceLogs.getRecent(group.id).length;

    anomalyFixture(500);
    await maybeSmartAdvice(group.id);
    expect(adviceLogs.getRecent(group.id)).toHaveLength(firstAttemptRows);
    const first = snapshot.anomalies[0];
    if (!first) throw new Error('Fixture requires one anomaly');
    snapshot.anomalies.push({ ...first, category: 'Транспорт' });
    await maybeSmartAdvice(group.id);
    expect(
      adviceLogs
        .getRecent(group.id)
        .some((entry) => entry.topic?.startsWith('suppressed:anomaly:Транспорт:')),
    ).toBe(true);
    expect(generationPurposes).toEqual([]);
    expect(visibleMessages.size).toBe(0);
    expect(adviceLogs.countToday(group.id, currentDay())).toBe(0);
    expect(adviceLogs.getRecentTopics(group.id)).toEqual([]);
  });

  test('confirmed automatic advice sends one complete message without a header or edit phase', async () => {
    anomalyFixture();
    generationText = anomalyFact('Доставка');
    editFailures = 1;
    await maybeSmartAdvice(group.id);

    expect(visibleMessages.size).toBe(1);
    expect(transmittedText).toHaveLength(1);
    expect(visibleText()).toContain(generationText);
    expect(editAttempts).toBe(0);
    expect(adviceLogs.countToday(group.id, currentDay())).toBe(1);
  });

  test('a failed final send records no delivered topic or daily allowance', async () => {
    anomalyFixture();
    generationText = anomalyFact('Доставка');
    sendFailures = 1;
    await maybeSmartAdvice(group.id);

    expect(generationPurposes).toEqual(['advice']);
    expect(visibleMessages.size).toBe(0);
    expect(adviceLogs.countToday(group.id, currentDay())).toBe(0);
    expect(adviceLogs.getRecentTopics(group.id)).toEqual([]);
    anomalyFixture(500);
    await maybeSmartAdvice(group.id);
    expect(generationPurposes).toEqual(['advice']);
  });

  test('manual unavailable replies leave the automatic allowance and delivered topics untouched', async () => {
    snapshot.burnRates = [];
    snapshot.budgetUtilization = null;
    snapshot.monthTrend.current_total = Number.NaN;
    snapshot.weekTrend.current_total = Number.NaN;
    for (let request = 0; request < 3; request++) {
      await handleAdviceCommand(commandContext, group);
    }

    expect(visibleMessages.size).toBe(3);
    expect(visibleText()).toContain('Не удалось подготовить подтверждённый финансовый обзор');
    expect(generationPurposes).toEqual([]);
    expect(adviceLogs.countToday(group.id, currentDay())).toBe(0);
    expect(adviceLogs.getRecentTopics(group.id)).toEqual([]);

    anomalyFixture();
    generationText = anomalyFact('Доставка');
    await maybeSmartAdvice(group.id);
    expect(generationPurposes).toEqual(['advice']);
    expect(visibleText()).toContain(generationText);
    expect(adviceLogs.countToday(group.id, currentDay())).toBe(1);
  });

  test.each([
    '2026-03-01T12:00:00Z',
    '2026-03-15T10:00:00Z',
  ])('a delivered topic on SQLite day one stays deduplicated at %s', async (nextCheck) => {
    setSystemTime(new Date('2026-03-01T08:00:00Z'));
    const entry = adviceLogs.create({
      group_id: group.id,
      tier: 'alert',
      trigger_type: 'anomaly',
      topic: 'anomaly:Доставка',
      advice_text: anomalyFact('Доставка'),
    });
    expect(entry.created_at).toBe('2026-03-01 08:00:00');
    setSystemTime(new Date(nextCheck));
    anomalyFixture();
    generationText = anomalyFact('Доставка');
    await maybeSmartAdvice(group.id);

    expect(generationPurposes).toEqual([]);
    expect(visibleMessages.size).toBe(0);
  });
});

describe('automatic provider failure backoff across topics', () => {
  test.each([
    'alert',
    'quick',
  ] as const)('a failed candidate defers a different %s topic without reserving it, then expires', async (tier) => {
    if (tier === 'quick') {
      setSystemTime(new Date('2026-03-23T10:00:00Z'));
      snapshot.monthTrend.current_total = 100;
      snapshot.velocity = {
        period_1_daily_avg: 10,
        period_2_daily_avg: 20,
        acceleration: 100,
        trend: 'accelerating',
      };
    } else {
      anomalyFixture();
    }
    generationFails = true;
    await maybeSmartAdvice(group.id);
    expect(generationPurposes).toEqual(['advice', 'advice']);
    const failureRows = adviceLogs.getRecent(group.id);
    expect(failureRows.filter((entry) => entry.topic?.startsWith('attempted:'))).toHaveLength(1);

    if (tier === 'quick') {
      snapshot.velocity = {
        period_1_daily_avg: 10,
        period_2_daily_avg: 10,
        acceleration: 0,
        trend: 'stable',
      };
      generationText = 'Все расходы за текущий месяц: 100.00 EUR.';
    } else {
      const first = snapshot.anomalies[0];
      if (!first) throw new Error('Fixture requires one anomaly');
      snapshot.anomalies = [{ ...first, category: 'Транспорт' }];
      generationText = anomalyFact('Транспорт');
    }
    generationFails = false;
    setSystemTime(new Date(Date.now() + 5 * 60 * 1000));
    await maybeSmartAdvice(group.id);

    expect(generationPurposes).toEqual(['advice', 'advice']);
    expect(adviceLogs.getRecent(group.id).map((entry) => entry.id)).toEqual(
      failureRows.map((entry) => entry.id),
    );
    expect(visibleMessages.size).toBe(0);
    expect(adviceLogs.countToday(group.id, currentDay())).toBe(0);
    expect(adviceLogs.getRecentTopics(group.id)).toEqual([]);

    setSystemTime(new Date(Date.now() + 6 * 60 * 1000));
    await maybeSmartAdvice(group.id);
    expect(generationPurposes).toEqual(['advice', 'advice', 'advice']);
    expect(visibleMessages.size).toBe(1);
    expect(visibleText()).toContain(generationText);
    expect(adviceLogs.countToday(group.id, currentDay())).toBe(1);
    expect(adviceLogs.getRecentTopics(group.id)).toHaveLength(1);
  });

  test('an alert provider failure does not impose its retry delay on the quick tier', async () => {
    setSystemTime(new Date('2026-03-23T10:00:00Z'));
    snapshot.monthTrend.current_total = 100;
    anomalyFixture();
    generationFails = true;
    await maybeSmartAdvice(group.id);
    expect(generationPurposes).toEqual(['advice', 'advice']);

    setSystemTime(new Date(Date.now() + 5 * 60 * 1000));
    generationFails = false;
    generationText = 'Все расходы за текущий месяц: 100.00 EUR.';
    await maybeSmartAdvice(group.id);

    expect(generationPurposes).toEqual(['advice', 'advice', 'advice']);
    expect(visibleMessages.size).toBe(1);
    expect(adviceLogs.countToday(group.id, currentDay())).toBe(1);
    expect(adviceOutcomes().find((entry) => entry.topic?.startsWith('weekly_check:'))?.tier).toBe(
      'quick',
    );
  });

  test('automatic provider backoff does not block an explicitly requested manual overview', async () => {
    anomalyFixture();
    generationFails = true;
    await maybeSmartAdvice(group.id);

    generationFails = false;
    generationText = confirmedBudgetFact;
    await handleAdviceCommand(commandContext, group);

    expect(generationPurposes).toEqual(['advice', 'advice', 'advice']);
    expect(visibleMessages.size).toBe(1);
    expect(visibleText()).toContain(confirmedBudgetFact);
    expect(adviceLogs.countToday(group.id, currentDay())).toBe(1);
  });

  test('ordinary concurrent checks still reserve one topic and deliver once', async () => {
    anomalyFixture();
    generationText = anomalyFact('Доставка');
    await Promise.all([maybeSmartAdvice(group.id), maybeSmartAdvice(group.id)]);

    expect(generationPurposes).toEqual(['advice']);
    expect(visibleMessages.size).toBe(1);
    expect(adviceLogs.countToday(group.id, currentDay())).toBe(1);
    expect(
      adviceLogs.getRecent(group.id).filter((entry) => entry.topic?.startsWith('attempted:')),
    ).toHaveLength(1);
  });
});
