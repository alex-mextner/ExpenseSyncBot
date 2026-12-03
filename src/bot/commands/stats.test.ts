// Tests for /stats — per-currency totals, last N expenses, error path

import { Database } from 'bun:sqlite';
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type Big from 'big.js';
import type { CurrencyCode } from '../../config/constants';
import type { Expense, Group } from '../../database/types';
import { createMockLogger } from '../../test-utils/mocks/logger';
import type { Ctx } from '../types';

// ── Logger (stats.ts imports from '../../utils/logger.ts') ────────────────

const logMock = createMockLogger();
mock.module('../../utils/logger.ts', () => ({
  createLogger: () => logMock,
  logger: logMock,
}));

// ── Database ──────────────────────────────────────────────────────────────

const mockExpenses = {
  findByGroupId: mock((_groupId: number, _limit?: number): Expense[] => []),
  getTotalsByCurrency: mock((_groupId: number): Record<string, number> => ({})),
  getTotalInEUR: mock((_groupId: number): number => 0),
};

const queryAllMock = mock(
  (
    _sql: string,
    ..._params: unknown[]
  ): Array<{ currency: string; amount: number; eur_amount: number }> => [],
);
mock.module('../../database', () => ({
  database: { expenses: mockExpenses, queryAll: queryAllMock },
}));

// The default synthetic quote is 1:1; boundary regressions provide an explicit decimal quote.
const convertCurrencyBigMock = mock((amount: Big) => amount);

mock.module('../../services/currency/converter', () => ({
  convertCurrency: mock((amount: number) => amount),
  convertCurrencyBig: convertCurrencyBigMock,
  formatAmount: mock((amount: number, currency: string) => `${amount} ${currency}`),
}));

// ── Mini App URL ──────────────────────────────────────────────────────────

const buildMiniAppUrlMock = mock((_tab?: string, _gid?: number): string | null => null);

mock.module('../../utils/miniapp-url', () => ({
  buildMiniAppUrl: buildMiniAppUrlMock,
}));

// ── maybeSmartAdvice — no-op ──────────────────────────────────────────────

const maybeSmartAdviceMock = mock(async (_groupId: number): Promise<void> => undefined);

mock.module('./ask', () => ({
  maybeSmartAdvice: maybeSmartAdviceMock,
}));

// ── Telegram sender ───────────────────────────────────────────────────────

const sendMessageMock = mock(
  (_text: string, _options?: unknown): Promise<null> => Promise.resolve(null),
);

mock.module('../../services/bank/telegram-sender', () => ({
  sendMessage: sendMessageMock,
  withChatContext: async <T>(_c: number, _t: number | null, fn: () => Promise<T>) => fn(),
  editMessageText: mock(() => Promise.resolve()),
  sendDirect: mock(() => Promise.resolve(null)),
  deleteMessage: mock(() => Promise.resolve()),
}));

// ── Import after mocks ────────────────────────────────────────────────────

const { handleStatsCommand } = await import('./stats');

// ── Fixtures ──────────────────────────────────────────────────────────────

function fakeCtx(): Ctx['Command'] {
  return { chat: { id: -100, type: 'supergroup' }, from: { id: 1 } } as unknown as Ctx['Command'];
}

function fakeGroup(overrides: Partial<Group> = {}): Group {
  return {
    id: 1,
    telegram_group_id: -100,
    title: null,
    invite_link: null,
    google_refresh_token: null,
    spreadsheet_id: null,
    default_currency: 'EUR' as CurrencyCode,
    enabled_currencies: ['EUR'] as CurrencyCode[],
    custom_prompt: null,
    active_topic_id: null,
    oauth_client: 'current',
    bank_panel_summary_message_id: null,
    created_at: '',
    updated_at: '',
    ...overrides,
  } as Group;
}

function makeExpense(overrides: Partial<Expense> = {}): Expense {
  return {
    id: 1,
    group_id: 1,
    user_id: 1,
    date: '2026-03-29',
    category: 'Food',
    comment: '',
    amount: 100,
    currency: 'EUR' as CurrencyCode,
    eur_amount: 100,
    receipt_id: null,
    receipt_file_id: null,
    created_at: '2026-03-29T00:00:00Z',
    ...overrides,
  };
}

beforeEach(() => {
  sendMessageMock.mockReset().mockResolvedValue(null);
  convertCurrencyBigMock.mockReset().mockImplementation((amount: Big) => amount);
  mockExpenses.findByGroupId.mockReset().mockReturnValue([]);
  mockExpenses.getTotalsByCurrency.mockReset().mockReturnValue({});
  mockExpenses.getTotalInEUR.mockReset().mockReturnValue(0);
  queryAllMock.mockReset().mockReturnValue([]);
  buildMiniAppUrlMock.mockReset().mockReturnValue(null);
  maybeSmartAdviceMock.mockReset().mockResolvedValue(undefined);
  logMock.error.mockReset();
});

// ── Tests ─────────────────────────────────────────────────────────────────

describe('/stats', () => {
  test.each([
    [0, '0.43'],
    [0.01, '0.44'],
  ])('rounds exact row decimals once with native USD amount %s', async (nativeAmount, expected) => {
    const sqlite = new Database(':memory:');
    try {
      sqlite.exec(
        'CREATE TABLE expenses (group_id INTEGER, currency TEXT, amount REAL, eur_amount REAL)',
      );
      const insert = sqlite.query('INSERT INTO expenses VALUES (?, ?, ?, ?)');
      insert.run(1, 'EUR', 0.1, 0.1);
      insert.run(1, 'EUR', 0.24, 0.24);
      insert.run(1, 'USD', nativeAmount, 0.01);
      insert.run(2, 'EUR', 999, 999);
      convertCurrencyBigMock.mockImplementation((amount: Big) => amount.times('1.25'));
      queryAllMock.mockImplementation((sql, ...params) => {
        const groupId = params[0];
        if (typeof groupId !== 'number') throw new Error('Expected a bound group id.');
        return sqlite
          .query<{ currency: string; amount: number; eur_amount: number }, [number]>(sql)
          .all(groupId);
      });

      await handleStatsCommand(fakeCtx(), fakeGroup({ default_currency: 'USD' }));

      expect(sendMessageMock).toHaveBeenCalledTimes(1);
      expect(sendMessageMock.mock.calls[0]?.[0]).toContain(`<b>Всего:</b> ${expected} USD`);
      expect(logMock.error).not.toHaveBeenCalled();
    } finally {
      sqlite.close();
    }
  });

  test('OMR grand total includes native baisa and foreign stored EUR beyond recent rows', async () => {
    mockExpenses.findByGroupId.mockReturnValue([
      makeExpense({ amount: 0.001, currency: 'OMR', eur_amount: 0 }),
    ]);
    mockExpenses.getTotalsByCurrency.mockReturnValue({ OMR: 1.235, USD: 999 });
    mockExpenses.getTotalInEUR.mockReturnValue(4.46);
    queryAllMock.mockReturnValue([
      { currency: 'OMR', amount: 1.235, eur_amount: 2.46 },
      { currency: 'USD', amount: 999, eur_amount: 2 },
    ]);

    await handleStatsCommand(fakeCtx(), fakeGroup({ default_currency: 'OMR' }));
    const msg = sendMessageMock.mock.calls[0]?.[0];
    expect(msg).toContain('<b>Всего:</b> 3.235 OMR');
    expect(logMock.error).not.toHaveBeenCalled();
    expect(logMock.warn).not.toHaveBeenCalled();
  });

  test('KHR grand total combines native riels and foreign stored EUR beyond recent rows', async () => {
    mockExpenses.findByGroupId.mockReturnValue([
      makeExpense({ amount: 1, currency: 'KHR', eur_amount: 0 }),
    ]);
    mockExpenses.getTotalsByCurrency.mockReturnValue({ KHR: 1001.25, USD: 999 });
    mockExpenses.getTotalInEUR.mockReturnValue(2.22);
    queryAllMock.mockReturnValue([
      { currency: 'KHR', amount: 1001.25, eur_amount: 0.22 },
      { currency: 'USD', amount: 999, eur_amount: 2 },
    ]);
    await handleStatsCommand(fakeCtx(), fakeGroup({ default_currency: 'KHR' }));
    expect(sendMessageMock.mock.calls[0]?.[0]).toContain('<b>Всего:</b> 1003.25 KHR');
    expect(logMock.error).not.toHaveBeenCalled();
    expect(logMock.warn).not.toHaveBeenCalled();
  });

  test('empty state — no expenses, no totals', async () => {
    mockExpenses.findByGroupId.mockReturnValue([]);
    mockExpenses.getTotalsByCurrency.mockReturnValue({});
    mockExpenses.getTotalInEUR.mockReturnValue(0);

    await handleStatsCommand(fakeCtx(), fakeGroup());

    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    const msg = sendMessageMock.mock.calls[0]?.[0] as string;
    expect(msg).toContain('Статистика расходов');
    expect(msg).toContain('По валютам');
    // "Последние 0 расходов"
    expect(msg).toContain('0 расходов');
    expect(logMock.error).not.toHaveBeenCalled();
  });

  test('renders per-currency totals and grand total in default currency', async () => {
    mockExpenses.findByGroupId.mockReturnValue([
      makeExpense({
        currency: 'EUR' as CurrencyCode,
        amount: 50,
        eur_amount: 50,
        date: '2026-03-29',
        category: 'Food',
      }),
    ]);
    mockExpenses.getTotalsByCurrency.mockReturnValue({ EUR: 50, USD: 20 });
    mockExpenses.getTotalInEUR.mockReturnValue(70);
    queryAllMock.mockReturnValue([
      { currency: 'EUR', amount: 50, eur_amount: 50 },
      { currency: 'USD', amount: 20, eur_amount: 20 },
    ]);

    await handleStatsCommand(fakeCtx(), fakeGroup({ default_currency: 'EUR' as CurrencyCode }));

    const msg = sendMessageMock.mock.calls[0]?.[0] as string;
    expect(msg).toContain('50 EUR');
    expect(msg).toContain('20 USD');
    expect(msg).toContain('Всего:');
    expect(msg).toContain('<b>Всего:</b> 70 EUR');
    expect(mockExpenses.findByGroupId).toHaveBeenCalledWith(1, 10);
    expect(queryAllMock).toHaveBeenCalledWith(
      'SELECT currency, amount, eur_amount FROM expenses WHERE group_id = ?',
      1,
    );
    expect(mockExpenses.getTotalInEUR).not.toHaveBeenCalled();
  });

  test('uses Russian pluralization for recent-count header', async () => {
    // 3 expenses → "3 расхода"
    mockExpenses.findByGroupId.mockReturnValue([
      makeExpense({ id: 1 }),
      makeExpense({ id: 2 }),
      makeExpense({ id: 3 }),
    ]);

    await handleStatsCommand(fakeCtx(), fakeGroup());

    const msg = sendMessageMock.mock.calls[0]?.[0] as string;
    expect(msg).toContain('Последние 3 расхода');
  });

  test('lists individual recent expenses with date/symbol/amount/category', async () => {
    mockExpenses.findByGroupId.mockReturnValue([
      makeExpense({
        date: '2026-03-29',
        amount: 12.5,
        currency: 'EUR' as CurrencyCode,
        category: 'Еда',
      }),
      makeExpense({
        date: '2026-03-28',
        amount: 100,
        currency: 'USD' as CurrencyCode,
        category: 'Транспорт',
      }),
    ]);

    await handleStatsCommand(fakeCtx(), fakeGroup());

    const msg = sendMessageMock.mock.calls[0]?.[0] as string;
    expect(msg).toContain('2026-03-29');
    expect(msg).toContain('€12.5');
    expect(msg).toContain('Еда');
    expect(msg).toContain('2026-03-28');
    expect(msg).toContain('$100');
    expect(msg).toContain('Транспорт');
  });

  test('attaches Mini App dashboard button when URL is available', async () => {
    buildMiniAppUrlMock.mockReturnValue('https://t.me/ExpenseSyncBot/app?startapp=dashboard_-100');

    await handleStatsCommand(fakeCtx(), fakeGroup());

    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    const opts = sendMessageMock.mock.calls[0]?.[1] as { reply_markup?: unknown } | undefined;
    expect(opts?.reply_markup).toBeDefined();
  });

  test('omits reply_markup when Mini App URL is null', async () => {
    buildMiniAppUrlMock.mockReturnValue(null);

    await handleStatsCommand(fakeCtx(), fakeGroup());

    const opts = sendMessageMock.mock.calls[0]?.[1] as { reply_markup?: unknown } | undefined;
    expect(opts?.reply_markup).toBeUndefined();
  });

  test('triggers maybeSmartAdvice after sending stats', async () => {
    const group = fakeGroup();
    group.id = 77;

    await handleStatsCommand(fakeCtx(), group);

    expect(maybeSmartAdviceMock).toHaveBeenCalledWith(77);
  });

  test('logs error and sends friendly message when repo throws', async () => {
    mockExpenses.findByGroupId.mockImplementation(() => {
      throw new Error('sqlite disk full');
    });

    await handleStatsCommand(fakeCtx(), fakeGroup());

    expect(logMock.error).toHaveBeenCalled();
    const msg = sendMessageMock.mock.calls.at(-1)?.[0] as string;
    expect(msg).toContain('непредвиденная');
    // maybeSmartAdvice should NOT run when the try-block throws
    expect(maybeSmartAdviceMock).not.toHaveBeenCalled();
  });
});
