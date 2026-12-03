/** Advice reaches Telegram only after validation; source fallbacks preserve durable dedup. */
import { Database } from 'bun:sqlite';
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
import { buildNeutralSnapshot } from '../../test-utils/fixtures';
import { mockDatabase } from '../../test-utils/mocks/database';
import { createMockLogger } from '../../test-utils/mocks/logger';
import { sanitizeHtmlForTelegram } from '../../utils/html';
import type { Ctx } from '../types';

const logger = createMockLogger();
mock.module('../../utils/logger.ts', () => ({ createLogger: () => logger, logger }));

const db = new Database(':memory:');
db.run(`CREATE TABLE advice_log (
  id INTEGER PRIMARY KEY,
  group_id INTEGER NOT NULL,
  tier TEXT NOT NULL,
  trigger_type TEXT NOT NULL,
  trigger_data TEXT,
  topic TEXT,
  advice_text TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
)`);
const adviceLogs = new AdviceLogRepository(db);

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
  const text = options.purpose === 'advice_validator' ? 'APPROVE' : generationText;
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
mock.module('../../services/bank/telegram-sender', () => ({
  sendMessage: async (text: string) => {
    const id = ++nextMessageId;
    const rendered = sanitizeHtmlForTelegram(text);
    transmittedText.push(rendered);
    visibleMessages.set(id, rendered);
    return { message_id: id };
  },
  editMessageText: async (id: number, text: string) => {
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
  const now = new Date();
  const clock = new Date(now.getFullYear(), now.getMonth(), 15, 10);
  if (clock.getDay() === 1) clock.setDate(16); // Do not introduce the separate weekly trigger.
  setSystemTime(clock);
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
  snapshotError = false;
  generationPurposes.length = 0;
  stream.mockClear();
  bankAccountLookup.mockClear();
  bankTransactionLookup.mockClear();
  visibleMessages.clear();
  transmittedText.length = 0;
  db.run('DELETE FROM advice_log');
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
    const saved = adviceLogs.getRecent(group.id);
    expect(saved).toHaveLength(1);
    expect(saved[0]?.advice_text).toContain('1900.00 RSD');
    expect(saved[0]?.advice_text).not.toContain(candidate);
  });

  test('never publishes an invented amount even if the quality provider would approve it', async () => {
    generationText = 'На доставку можно потратить ещё 999999 RSD.';
    await handleAdviceCommand(commandContext, group);

    expect(visibleText()).toContain('1900.00 RSD');
    expect(transmittedText.join('\n')).not.toContain('999999');
    expect(generationPurposes).not.toContain('advice_validator');
  });

  test('empty generation still leaves a useful source result', async () => {
    generationText = '';
    await handleAdviceCommand(commandContext, group);
    expect(visibleText()).toContain('1900.00 RSD');
    expect(adviceLogs.getRecent(group.id)).toHaveLength(1);
  });

  test('provider failure is bounded and retains the confirmed source data', async () => {
    generationFails = true;
    await handleAdviceCommand(commandContext, group);
    expect(generationPurposes.filter((purpose) => purpose === 'advice')).toHaveLength(2);
    expect(visibleText()).toContain('1900.00 RSD');
    expect(adviceLogs.getRecent(group.id)).toHaveLength(1);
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
  const saved = adviceLogs.getRecent(group.id);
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
    expect(adviceLogs.getRecent(group.id)[0]?.advice_text).toContain('suppressed');
  });

  test('automatic provider failure is silent and does not regenerate the unchanged context', async () => {
    anomalyFixture();
    generationFails = true;
    await maybeSmartAdvice(group.id);
    setSystemTime(new Date(Date.now() + 2 * 60 * 60 * 1000));
    await maybeSmartAdvice(group.id);

    expect(generationPurposes.filter((purpose) => purpose === 'advice')).toHaveLength(2);
    expect(transmittedText).toHaveLength(0);
    expect(adviceLogs.getRecent(group.id)).toHaveLength(1);
    expect(adviceLogs.getRecent(group.id)[0]?.advice_text).toContain('suppressed');
  });

  test('changed source facts can retry a suppressed topic and record actual delivery', async () => {
    anomalyFixture();
    generationText = '';
    await maybeSmartAdvice(group.id);
    setSystemTime(new Date(Date.now() + 2 * 60 * 60 * 1000));
    anomalyFixture(500);
    generationText =
      'За текущий месяц, «Доставка»: расходы 500.00 EUR; среднее за месяц за предыдущие три месяца — 120.00 EUR.\n' +
      safeAction;
    await maybeSmartAdvice(group.id);

    expect(generationPurposes.filter((purpose) => purpose === 'advice')).toHaveLength(2);
    expect(visibleText()).toContain(generationText);
    expect(adviceLogs.getRecent(group.id)).toHaveLength(2);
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
    'За текущий месяц, «Доставка»: расходы 450.00 EUR; среднее за месяц за предыдущие три месяца — 120.00 EUR.\n' +
    safeAction;
  await maybeSmartAdvice(group.id);

  expect(generationPurposes).toEqual(['advice']);
  expect(visibleText()).toContain(generationText);
  expect(adviceLogs.getRecent(group.id)).toHaveLength(2);
});
