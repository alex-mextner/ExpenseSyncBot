// Tests for sync-service — core bank sync loop behaviours:
// happy path, per-connection mutex, OTP pause, failure counter, old-tx filtering, dedup.

import { afterEach, beforeEach, describe, expect, it, mock, setSystemTime, spyOn } from 'bun:test';
import type {
  BankAccount,
  BankConnection,
  BankTransaction,
  CreateBankTransactionData,
  Group,
} from '../../database/types';
import { makeBankTransaction } from '../../test-utils/fixtures';
import { createMockLogger } from '../../test-utils/mocks/logger';
import { sanitizeHtmlForTelegram } from '../../utils/html';
import type { Transaction as ZenPluginsTransaction } from './zenmoney-types';

// ── Logger ─────────────────────────────────────────────────────────────────

const logMock = createMockLogger();

mock.module('../../utils/logger.ts', () => ({
  createLogger: () => logMock,
  logger: logMock,
}));

// ── Env ────────────────────────────────────────────────────────────────────

mock.module('../../config/env', () => ({
  env: {
    BOT_TOKEN: 'test',
    LARGE_TX_THRESHOLD_EUR: 500,
    NODE_ENV: 'test',
  },
}));

// ── node-cron: don't actually schedule ─────────────────────────────────────

const scheduleMock = mock((_pattern: string, _tick: () => void) => {});
mock.module('node-cron', () => ({ default: { schedule: scheduleMock } }));

// ── Crypto: bypass real decrypt ────────────────────────────────────────────

mock.module('../../utils/crypto', () => ({
  decryptData: (ciphertext: string) => ciphertext,
}));

// ── Currency converter ─────────────────────────────────────────────────────

mock.module('../currency/converter', () => ({
  convertAnyToEUR: (amount: number) => amount,
  formatAmount: (amount: number, currency: string) => `${amount.toFixed(2)} ${currency}`,
}));

// ── Panel + summary text builders (pure, but avoid deep deps) ──────────────

mock.module('./panel-builder', () => ({
  buildBankStatusText: () => 'status',
  buildBankManageKeyboard: () => [],
}));
mock.module('./transaction-summary', () => ({
  buildOldTxSummaryText: () => 'summary',
}));
mock.module('./otp-hints', () => ({
  getOtpHint: () => null,
}));

// ── OTP manager ────────────────────────────────────────────────────────────

const otpRegisterMock = mock(
  (_connId: number, _groupTgId: number): Promise<string> => Promise.resolve('123456'),
);
const otpCancelMock = mock((_connId: number) => undefined);
mock.module('./otp-manager', () => ({
  registerOtpRequest: otpRegisterMock,
  cancelOtpRequest: otpCancelMock,
}));

// ── Prefill ────────────────────────────────────────────────────────────────

const prefillMock = mock(
  async (txs: BankTransaction[]): Promise<{ category: string }[]> =>
    txs.map(() => ({ category: 'Food' })),
);
mock.module('./prefill', () => ({
  preFillTransactions: prefillMock,
}));

// ── Telegram sender ────────────────────────────────────────────────────────

const sendMessageMock = mock(
  async (_text: string, _opts?: unknown): Promise<{ message_id: number } | null> => ({
    message_id: 42,
  }),
);
const editMessageTextMock = mock(async (..._args: unknown[]) => undefined);
const withChatContextMock = mock(async <T>(_c: number, _t: number | null, fn: () => Promise<T>) =>
  fn(),
);
const sendDirectMock = mock(async (..._args: unknown[]) => null);
mock.module('./telegram-sender', () => ({
  sendMessage: sendMessageMock,
  editMessageText: editMessageTextMock,
  withChatContext: withChatContextMock,
  sendDirect: sendDirectMock,
}));

// ── Registry: a single fake bank plugin we control per test ────────────────

// The default plugin scrapes an empty result. Tests override via scrapeImpl.
const scrapeImpl: {
  fn: (args: {
    preferences: Record<string, string>;
    fromDate: Date;
    toDate: Date;
  }) => Promise<{ accounts?: unknown[]; transactions?: unknown[] }>;
} = { fn: async () => ({ accounts: [], transactions: [] }) };

const fakePlugin = {
  name: 'test-bank',
  plugin: async () => ({
    scrape: (args: { preferences: Record<string, string>; fromDate: Date; toDate: Date }) =>
      scrapeImpl.fn(args),
  }),
  fields: [] as const,
};

mock.module('./registry', () => ({
  BANK_REGISTRY: {
    'test-bank': fakePlugin,
    'tbc-ge': fakePlugin,
    'bankofgeorgia-ge': fakePlugin,
  } as Record<string, typeof fakePlugin>,
}));

// ── Runtime: minimal ZenMoney shim stub ────────────────────────────────────

mock.module('./runtime', () => ({
  createZenMoneyShim: () => ({
    _getCollectedAccounts: () => [],
    _getCollectedTransactions: () => [],
    _getSetResult: () => undefined,
    // rest of interface not exercised by these tests
  }),
}));

// ── Database ───────────────────────────────────────────────────────────────

// In-memory stores for the test db fakes.
const store: {
  connections: Map<number, BankConnection>;
  groups: Map<number, Group>;
  accounts: BankAccount[];
  transactions: BankTransaction[];
  nextTxId: number;
  pluginState: Map<number, Map<string, string>>;
  credentials: Map<number, string>;
  syncLeases: Map<number, string>;
} = {
  connections: new Map(),
  groups: new Map(),
  accounts: [],
  transactions: [],
  nextTxId: 1,
  pluginState: new Map(),
  credentials: new Map(),
  syncLeases: new Map(),
};

function buildConnection(overrides: Partial<BankConnection> = {}): BankConnection {
  return {
    id: 1,
    group_id: 1,
    bank_name: 'test-bank',
    display_name: 'Test Bank',
    status: 'active',
    consecutive_failures: 0,
    last_sync_at: null,
    last_error: null,
    panel_message_id: null,
    panel_message_thread_id: null,
    created_at: '',
    ...overrides,
  };
}

function buildGroup(overrides: Partial<Group> = {}): Group {
  return {
    id: 1,
    telegram_group_id: -1001,
    title: null,
    invite_link: null,
    google_refresh_token: null,
    spreadsheet_id: null,
    default_currency: 'EUR',
    enabled_currencies: ['EUR'],
    custom_prompt: null,
    active_topic_id: null,
    bank_panel_summary_message_id: null,
    // On by default in fixtures: the existing suite asserts cards/prefill fire.
    // The opt-out behaviour is covered by its own describe block with an explicit 0.
    bank_cards_enabled: 1,
    oauth_client: 'current',
    created_at: '',
    updated_at: '',
    ...overrides,
  };
}

const renewSyncLeaseMock = mock((id: number, owner: string) => store.syncLeases.get(id) === owner);

const bankConnectionsUpdateMock = mock((id: number, data: Partial<BankConnection>) => {
  const existing = store.connections.get(id);
  if (existing) store.connections.set(id, { ...existing, ...data } as BankConnection);
});

const bankTxInsertIgnoreMock = mock(
  (data: {
    connection_id: number;
    external_id: string;
    account_id: string | null;
    date: string;
    time: string | null;
    amount: number;
    sign_type: 'debit' | 'credit' | 'reversal';
    currency: string;
    merchant: string | null;
    merchant_normalized: string | null;
    mcc: number | null;
    raw_data: string;
    status: BankTransaction['status'];
  }): BankTransaction | null => {
    const already = store.transactions.find(
      (t) => t.connection_id === data.connection_id && t.external_id === data.external_id,
    );
    if (already) return null;
    const inserted = makeBankTransaction({
      ...data,
      id: store.nextTxId++,
      invoice_amount: null,
      invoice_currency: null,
    });
    store.transactions.push(inserted);
    return inserted;
  },
);

const bankTxSetPrefillMock = mock((id: number, category: string, comment: string) => {
  const tx = store.transactions.find((t) => t.id === id);
  if (tx) {
    tx.prefill_category = category;
    tx.prefill_comment = comment;
  }
});

const bankTxSetMessageIdMock = mock((id: number, messageId: number) => {
  const tx = store.transactions.find((t) => t.id === id);
  if (tx) tx.telegram_message_id = messageId;
});

const bankAccountsUpsertMock = mock(
  (data: {
    connection_id: number;
    account_id: string;
    title: string;
    balance: number;
    currency: string;
    type: string | null;
  }) => {
    const existing = store.accounts.find(
      (a) => a.connection_id === data.connection_id && a.account_id === data.account_id,
    );
    if (existing) {
      existing.title = data.title;
      existing.balance = data.balance;
      existing.currency = data.currency;
    } else {
      store.accounts.push({
        id: store.accounts.length + 1,
        connection_id: data.connection_id,
        account_id: data.account_id,
        title: data.title,
        balance: data.balance,
        currency: data.currency,
        type: data.type ?? null,
        is_excluded: 0,
        updated_at: '',
      });
    }
  },
);

mock.module('./proposal-service', () => ({ processBankProposals: async () => undefined }));

mock.module('../../database', () => ({
  database: {
    bankConnections: {
      findAllActive: () => [...store.connections.values()].filter((c) => c.status === 'active'),
      findById: (id: number) => store.connections.get(id) ?? null,
      update: bankConnectionsUpdateMock,
      acquireSyncLease: (id: number, owner: string) => {
        if (store.connections.get(id)?.status !== 'active' || store.syncLeases.has(id))
          return false;
        store.syncLeases.set(id, owner);
        return true;
      },
      renewSyncLease: renewSyncLeaseMock,
      releaseSyncLease: (id: number, owner: string) => {
        if (store.syncLeases.get(id) === owner) store.syncLeases.delete(id);
      },
    },
    bankCredentials: {
      findByConnectionId: (id: number) => {
        const encrypted = store.credentials.get(id);
        if (!encrypted) return null;
        return { connection_id: id, encrypted_data: encrypted };
      },
    },
    bankAccounts: {
      upsert: bankAccountsUpsertMock,
      findByConnectionId: (id: number) => store.accounts.filter((a) => a.connection_id === id),
    },
    bankTransactions: {
      storeEvidence: bankTxInsertIgnoreMock,
      insertIgnore: bankTxInsertIgnoreMock,
      storeOwnTransfer: (data: Omit<CreateBankTransactionData, 'status'>) => {
        const old = store.transactions.find(
          (tx) => tx.connection_id === data.connection_id && tx.external_id === data.external_id,
        );
        if (!old) {
          bankTxInsertIgnoreMock({
            ...data,
            account_id: data.account_id ?? null,
            time: data.time ?? null,
            merchant: null,
            merchant_normalized: null,
            mcc: null,
            status: 'skipped',
          });
        } else if (old.status === 'pending') {
          Object.assign(old, data, { status: 'skipped', telegram_message_id: null });
        }
      },
      setPrefill: bankTxSetPrefillMock,
      setTelegramMessageId: bankTxSetMessageIdMock,
      findUnsentOwnTransfers: (id: number) =>
        store.transactions.filter(
          (tx) =>
            tx.connection_id === id &&
            tx.telegram_message_id === null &&
            JSON.parse(tx.raw_data).notify === true,
        ),
      setOwnTransferMessageId: bankTxSetMessageIdMock,
      findPendingByConnectionId: (id: number) =>
        store.transactions.filter((t) => t.connection_id === id && t.status === 'pending'),
      updateStatus: mock(() => undefined),
    },
    merchantRules: {
      findApproved: () => [],
    },
    groups: {
      findById: (id: number) => store.groups.get(id) ?? null,
    },
    queryOne: <T>(sql: string, ..._params: unknown[]): T | null => {
      // The query under test checks whether the plugin has initialized.
      if (sql.includes('bank_plugin_state')) {
        const connId = _params[0] as number;
        const count = store.pluginState.get(connId)?.size ?? 0;
        return { cnt: count } as T;
      }
      return null;
    },
    queryAll: <T>(_sql: string, ..._params: unknown[]): T[] => [],
    exec: () => undefined,
    getDb: () => ({ transaction: (fn: () => unknown) => fn }) as never,
  },
}));

// ─────────────────────────────────────────────────────────────────────────
// Import module under test AFTER all mocks are registered.
// ─────────────────────────────────────────────────────────────────────────

const { triggerManualSync, activateNewConnection, startSyncService } = await import(
  './sync-service'
);

// ─────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────

const todayStr = (): string => {
  const d = new Date();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
};

function seedConnection(
  overrides: Partial<BankConnection> = {},
  groupOverrides: Partial<Group> = {},
): BankConnection {
  const conn = buildConnection(overrides);
  store.connections.set(conn.id, conn);
  store.credentials.set(conn.id, JSON.stringify({ login: 'u', password: 'p' }));
  // Populate plugin state so cron sync path is allowed.
  store.pluginState.set(conn.id, new Map([['auth', '{}']]));
  store.groups.set(conn.group_id, buildGroup({ id: conn.group_id, ...groupOverrides }));
  return conn;
}

function resetMocks(): void {
  scheduleMock.mockClear();
  logMock.info.mockClear();
  logMock.warn.mockClear();
  logMock.error.mockClear();
  logMock.debug.mockClear();
  otpRegisterMock.mockClear();
  otpCancelMock.mockClear();
  prefillMock.mockClear();
  sendMessageMock.mockClear();
  editMessageTextMock.mockClear();
  withChatContextMock.mockClear();
  sendDirectMock.mockClear();
  renewSyncLeaseMock.mockClear();
  bankConnectionsUpdateMock.mockClear();
  bankTxInsertIgnoreMock.mockClear();
  bankTxSetPrefillMock.mockClear();
  bankTxSetMessageIdMock.mockClear();
  bankAccountsUpsertMock.mockClear();

  // Re-arm default impls that describe blocks may have altered
  prefillMock.mockImplementation(async (txs: BankTransaction[]) =>
    txs.map(() => ({ category: 'Food' })),
  );
  sendMessageMock.mockImplementation(async () => ({
    message_id: 42,
    chat: { id: -100, type: 'supergroup' },
    date: 0,
    text: '',
  }));
  otpRegisterMock.mockImplementation(async () => '123456');
  scrapeImpl.fn = async () => ({ accounts: [], transactions: [] });
}

function resetStore(): void {
  store.connections.clear();
  store.groups.clear();
  store.accounts.length = 0;
  store.transactions.length = 0;
  store.nextTxId = 1;
  store.pluginState.clear();
  store.credentials.clear();
  store.syncLeases.clear();
}

beforeEach(() => {
  resetStore();
  resetMocks();
});

// ─────────────────────────────────────────────────────────────────────────
// Tests
// ─────────────────────────────────────────────────────────────────────────

describe('runSyncCycle — happy path', () => {
  it('upserts accounts, inserts new tx, sends confirmation card, resets failures', async () => {
    const conn = seedConnection();

    const today = todayStr();
    scrapeImpl.fn = async () => ({
      accounts: [{ id: 'acc1', title: 'Main', balance: 100, instrument: 'EUR', type: 'checking' }],
      transactions: [
        {
          id: 'tx-1',
          date: `${today}T12:00:00Z`,
          sum: -25,
          currency: 'EUR',
          account: 'acc1',
          merchant: 'Store',
        },
      ],
    });

    await triggerManualSync(conn.id);

    // Account upserted
    expect(bankAccountsUpsertMock).toHaveBeenCalledTimes(1);
    expect(bankAccountsUpsertMock.mock.calls[0]?.[0]).toMatchObject({
      account_id: 'acc1',
      balance: 100,
      currency: 'EUR',
    });

    // Transaction inserted
    expect(bankTxInsertIgnoreMock).toHaveBeenCalledTimes(1);
    expect(store.transactions.length).toBe(1);
    expect(store.transactions[0]?.external_id).toBe('tx-1');
    expect(store.transactions[0]?.status).toBe('pending');

    // Prefill invoked for the new pending tx, category applied
    expect(prefillMock).toHaveBeenCalledTimes(1);
    expect(store.transactions[0]?.prefill_category).toBe('Food');

    // Confirmation card sent with reply_markup (today's tx)
    const cardCall = sendMessageMock.mock.calls.find(
      (c) => typeof c[0] === 'string' && c[0].includes('Store'),
    );
    expect(cardCall).toBeTruthy();
    const cardOpts = cardCall?.[1] as { reply_markup?: unknown } | undefined;
    expect(cardOpts?.reply_markup).toBeDefined();

    // setTelegramMessageId called with returned message_id
    expect(bankTxSetMessageIdMock).toHaveBeenCalled();
    const [, msgId] = bankTxSetMessageIdMock.mock.calls[0] ?? [];
    expect(msgId).toBe(42);

    // consecutive_failures reset to 0 on success
    const updateCall = bankConnectionsUpdateMock.mock.calls.find(
      (c) => (c[1] as { consecutive_failures?: number })?.consecutive_failures === 0,
    );
    expect(updateCall).toBeTruthy();
    expect((updateCall?.[1] as { last_error?: null })?.last_error).toBe(null);

    // Happy path — no error logs
    expect(logMock.error).not.toHaveBeenCalled();
  });
});

describe('runSyncCycle — mutex', () => {
  it('skips when a sync for the same connection is already in flight', async () => {
    const conn = seedConnection();

    // Make scrape hang until we release it — simulates in-flight sync.
    let release: (value: { accounts: unknown[]; transactions: unknown[] }) => void = () => {};
    const gate = new Promise<{ accounts: unknown[]; transactions: unknown[] }>((resolve) => {
      release = resolve;
    });
    const scrape = mock(() => gate);
    scrapeImpl.fn = scrape;

    const first = triggerManualSync(conn.id);
    // Yield so the first call acquires the mutex and starts scraping
    await Promise.resolve();
    await Promise.resolve();

    // Second call while first is still running — should be a no-op
    await triggerManualSync(conn.id);

    // Release the first scrape
    release({ accounts: [], transactions: [] });
    await first;

    // "Sync already in progress" must have been logged
    const skipLog = logMock.info.mock.calls.find(
      (c) => typeof c[1] === 'string' && c[1].includes('Sync already in progress'),
    );
    expect(skipLog).toBeTruthy();

    expect(scrape).toHaveBeenCalledTimes(1);
  });
});

describe('published bank status snapshots', () => {
  it('updates balances at startup and on schedule without touching an earlier status', async () => {
    const conn = seedConnection({ panel_message_id: 5000 });
    const scrape = mock(async () => ({
      accounts: [{ id: 'acc1', title: 'Main', balance: 100, instrument: 'EUR' }],
    }));
    scrapeImpl.fn = scrape;

    startSyncService();
    await new Promise<void>((resolve) => setImmediate(resolve));
    scheduleMock.mock.calls[0]?.[1]();
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(scrape).toHaveBeenCalledTimes(2);
    expect(store.accounts[0]?.balance).toBe(100);
    expect(store.connections.get(conn.id)?.last_sync_at).not.toBeNull();
    expect(editMessageTextMock).not.toHaveBeenCalled();
    expect(sendMessageMock).not.toHaveBeenCalled();
    expect(logMock.error).not.toHaveBeenCalled();
  });

  it('finalizes only the new setup prompt during initial sync', async () => {
    const conn = seedConnection({ panel_message_id: 5000 });

    await activateNewConnection(conn.id, 7000);

    expect(editMessageTextMock).toHaveBeenCalledTimes(1);
    expect(editMessageTextMock).toHaveBeenCalledWith(
      7000,
      'status',
      expect.objectContaining({ reply_markup: { inline_keyboard: [] } }),
    );
    expect(sendMessageMock).not.toHaveBeenCalled();
    expect(logMock.error).not.toHaveBeenCalled();
  });

  it('offers to retry the initial sync instead of leaving the setup prompt waiting', async () => {
    const conn = seedConnection({ panel_message_id: 5000 });
    store.credentials.clear();

    await activateNewConnection(conn.id, 7000);

    expect(editMessageTextMock).toHaveBeenCalledTimes(1);
    expect(editMessageTextMock).toHaveBeenCalledWith(
      7000,
      expect.stringContaining('не удалось'),
      expect.objectContaining({
        reply_markup: {
          inline_keyboard: [
            [{ text: '🔄 Синхронизировать', callback_data: `bank_sync:${conn.id}` }],
          ],
        },
      }),
    );
    expect(sendMessageMock).not.toHaveBeenCalled();
  });

  it('finalizes the setup prompt even when a scheduled sync has already claimed the bank', async () => {
    const conn = seedConnection({ panel_message_id: 5000 });
    const scrape = mock(async () => ({ accounts: [], transactions: [] }));
    scrapeImpl.fn = scrape;
    store.syncLeases.set(conn.id, 'scheduled');

    await activateNewConnection(conn.id, 7000);

    expect(scrape).not.toHaveBeenCalled();
    expect(editMessageTextMock).toHaveBeenCalledTimes(1);
    expect(editMessageTextMock).toHaveBeenCalledWith(
      7000,
      expect.stringContaining('синхронизация уже выполняется'),
      expect.anything(),
    );
    expect(logMock.error).not.toHaveBeenCalled();
  });

  it('keeps the status snapshot intact when a background sync fails', async () => {
    const conn = seedConnection({ panel_message_id: 5000 });
    scrapeImpl.fn = async () => {
      throw new Error('Network timeout');
    };

    startSyncService();
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(store.connections.get(conn.id)?.consecutive_failures).toBe(1);
    expect(editMessageTextMock).not.toHaveBeenCalled();
    expect(sendMessageMock).not.toHaveBeenCalled();
    expect(logMock.error).toHaveBeenCalled();
  });
});

describe('runSyncCycle — lease renewal', () => {
  it('keeps its heartbeat through a transient database error and stops on confirmed loss', async () => {
    const conn = seedConnection();
    const interval = spyOn(globalThis, 'setInterval');
    const clear = spyOn(globalThis, 'clearInterval');
    let finishScrape: (() => void) | undefined;
    scrapeImpl.fn = async () => {
      await new Promise<void>((resolve) => {
        finishScrape = resolve;
      });
      return { accounts: [], transactions: [] };
    };
    const sync = triggerManualSync(conn.id);

    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      const pulse = interval.mock.calls.find(([, delay]) => delay === 60_000)?.[0];
      if (typeof pulse !== 'function') throw new Error('Missing sync lease heartbeat');

      renewSyncLeaseMock.mockImplementationOnce(() => {
        throw new Error('SQLITE_BUSY');
      });
      pulse();
      expect(clear).not.toHaveBeenCalled();

      pulse();
      expect(clear).not.toHaveBeenCalled();
      store.syncLeases.delete(conn.id);
      pulse();
      expect(clear).toHaveBeenCalledTimes(1);
    } finally {
      finishScrape?.();
      await sync;
      interval.mockRestore();
      clear.mockRestore();
    }
  });

  it('does not count an unconfirmed lease as a bank failure when renewal later works', async () => {
    const conn = seedConnection({ consecutive_failures: 2 }, { active_topic_id: 77 });
    scrapeImpl.fn = async () => {
      throw new Error('Bank sync lease lost');
    };

    expect(await triggerManualSync(conn.id)).toBeNull();
    expect(store.connections.get(conn.id)?.consecutive_failures).toBe(2);
    expect(store.connections.get(conn.id)?.last_error).toBeNull();
    expect(sendMessageMock).not.toHaveBeenCalled();
  });
});

describe('runSyncCycle — scrape deadline', () => {
  afterEach(() => setSystemTime());

  it('does not reclaim an expired lease from a scrape still blocked in this process', async () => {
    setSystemTime(new Date('2026-05-25T00:00:00.000Z'));
    const conn = seedConnection();
    let finishScrape: (() => void) | undefined;
    scrapeImpl.fn = async () => {
      await new Promise<void>((resolve) => {
        finishScrape = resolve;
      });
      return { accounts: [], transactions: [] };
    };

    startSyncService();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(finishScrape).toBeDefined();

    try {
      setSystemTime(new Date('2026-05-25T00:31:00.000Z'));
      // The shared database's lease is now eligible for another process.
      store.syncLeases.delete(conn.id);
      scheduleMock.mock.calls[0]?.[1]();
      expect(store.syncLeases.has(conn.id)).toBe(false);
    } finally {
      scrapeImpl.fn = async () => ({ accounts: [], transactions: [] });
      finishScrape?.();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    scheduleMock.mock.calls[0]?.[1]();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(store.connections.get(conn.id)?.last_sync_at).toBe('2026-05-25T00:31:00.000Z');
  });

  it('ignores late scrape results after the lease deadline', async () => {
    setSystemTime(new Date('2026-05-25T00:00:00.000Z'));
    const conn = seedConnection();
    scrapeImpl.fn = async () => {
      setSystemTime(new Date('2026-05-25T00:31:00.000Z'));
      return {
        accounts: [{ id: 'acc1', title: 'Old result', balance: 100, instrument: 'EUR' }],
      };
    };

    expect(await triggerManualSync(conn.id)).toBeNull();
    expect(store.accounts).toHaveLength(0);
    expect(store.connections.get(conn.id)?.last_sync_at).toBeNull();
    expect(store.syncLeases.has(conn.id)).toBe(false);
  });
});

describe('runSyncCycle — OTP pause on cron sync', () => {
  it('does not mark a reconnected bank as needing OTP when the old notice completes', async () => {
    const conn = seedConnection();
    scrapeImpl.fn = async () => {
      throw new Error('OTP required — use manual sync button');
    };
    let finishSend: (() => void) | undefined;
    sendMessageMock.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        finishSend = resolve;
      });
      return { message_id: 42 };
    });

    startSyncService();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(finishSend).toBeDefined();

    // Model the real repository revoking the previous lease on reconnect.
    store.syncLeases.delete(conn.id);
    scrapeImpl.fn = async () => ({ accounts: [], transactions: [] });
    await triggerManualSync(conn.id);
    expect(store.connections.get(conn.id)?.last_error).toBeNull();

    finishSend?.();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(store.connections.get(conn.id)?.last_error).toBeNull();
  });

  it('sends one separate retry notice without editing the panel or counting a failure', async () => {
    const conn = seedConnection({ panel_message_id: 5000 }, { active_topic_id: 71 });

    scrapeImpl.fn = async () => {
      throw new Error('OTP required — use manual sync button');
    };

    let leaseHeldDuringSend = false;
    sendMessageMock.mockImplementationOnce(async () => {
      leaseHeldDuringSend = store.syncLeases.has(conn.id);
      return { message_id: 42 };
    });

    startSyncService();
    await new Promise<void>((resolve) => setImmediate(resolve));
    scheduleMock.mock.calls[0]?.[1]();
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(leaseHeldDuringSend).toBe(true);
    expect(store.syncLeases.has(conn.id)).toBe(false);
    expect(store.connections.get(conn.id)?.last_error).toBe('Требуется код подтверждения');
    expect(otpCancelMock).not.toHaveBeenCalled();
    expect(editMessageTextMock).not.toHaveBeenCalled();
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(sendMessageMock).toHaveBeenCalledWith(
      expect.stringContaining('для синхронизации нужен код'),
      {
        reply_markup: {
          inline_keyboard: [
            [{ text: '🔄 Синхронизировать', callback_data: `bank_sync:${conn.id}` }],
          ],
        },
      },
    );
    expect(withChatContextMock).toHaveBeenCalledWith(-1001, 71, expect.any(Function));

    // OTP requests do not count as bank failures.
    const failureCall = bankConnectionsUpdateMock.mock.calls.find(
      (c) => typeof (c[1] as { consecutive_failures?: number })?.consecutive_failures === 'number',
    );
    // The only update expected is the "notify user" path, not a failure increment.
    // Verify consecutive_failures was NOT incremented.
    expect((failureCall?.[1] as { consecutive_failures?: number })?.consecutive_failures).toBe(
      undefined,
    );

    // logger.error must not be called for this benign path
    expect(logMock.error).not.toHaveBeenCalled();

    // info log about OTP required present
    const infoCall = logMock.info.mock.calls.find(
      (c) => typeof c[1] === 'string' && c[1].includes('OTP required'),
    );
    expect(infoCall).toBeTruthy();
  });
});

describe('runSyncCycle — failure handling', () => {
  it('increments consecutive_failures and stores last_error on plugin throw', async () => {
    const conn = seedConnection({ consecutive_failures: 0 });

    scrapeImpl.fn = async () => {
      throw new Error('Network timeout');
    };

    await triggerManualSync(conn.id);

    // Update call with consecutive_failures: 1
    const failureUpdate = bankConnectionsUpdateMock.mock.calls.find(
      (c) => (c[1] as { consecutive_failures?: number })?.consecutive_failures === 1,
    );
    expect(failureUpdate).toBeTruthy();
    expect((failureUpdate?.[1] as { last_error?: string })?.last_error).toContain(
      'Network timeout',
    );

    // Logger.error fired
    expect(logMock.error).toHaveBeenCalled();
  });

  it('on 3rd consecutive failure sends an escalation alert to the group', async () => {
    const conn = seedConnection({ consecutive_failures: 2 });

    scrapeImpl.fn = async () => {
      throw new Error('Still broken');
    };

    await triggerManualSync(conn.id);

    const failureUpdate = bankConnectionsUpdateMock.mock.calls.find(
      (c) => (c[1] as { consecutive_failures?: number })?.consecutive_failures === 3,
    );
    expect(failureUpdate).toBeTruthy();

    // Escalation message sent — contains "3 раза подряд"
    const escalation = sendMessageMock.mock.calls.find(
      (c) => typeof c[0] === 'string' && c[0].includes('3 раза подряд'),
    );
    expect(escalation).toBeTruthy();
  });

  it('maps known ZenPlugin error classes to human-readable Russian text', async () => {
    const conn = seedConnection({ consecutive_failures: 0 });

    class InvalidLoginOrPasswordError {
      message = 'raw plugin text';
    }
    scrapeImpl.fn = async () => {
      throw new InvalidLoginOrPasswordError();
    };

    await triggerManualSync(conn.id);

    const failureUpdate = bankConnectionsUpdateMock.mock.calls.find(
      (c) => (c[1] as { consecutive_failures?: number })?.consecutive_failures === 1,
    );
    expect((failureUpdate?.[1] as { last_error?: string })?.last_error).toBe(
      'Неверный логин или пароль',
    );
  });
});

describe('runSyncCycle — deduplication via insertIgnore', () => {
  it('does not send a second card when the same external_id is returned twice', async () => {
    const conn = seedConnection();

    const today = todayStr();
    // Pre-seed a tx with the same external_id as the one the plugin will return.
    store.transactions.push(
      makeBankTransaction({
        id: 999,
        connection_id: conn.id,
        external_id: 'tx-dup',
        date: today,
        status: 'pending',
      }),
    );

    scrapeImpl.fn = async () => ({
      accounts: [],
      transactions: [
        {
          id: 'tx-dup',
          date: `${today}T10:00:00Z`,
          sum: -10,
          currency: 'EUR',
          account: 'acc1',
          merchant: 'Dup',
        },
      ],
    });

    await triggerManualSync(conn.id);

    // insertIgnore was called, but returned null — so no new card and no new DB row.
    expect(bankTxInsertIgnoreMock).toHaveBeenCalledTimes(1);
    // The confirmation-card send has a keyboard. Filter by that.
    const cardSend = sendMessageMock.mock.calls.find((c) => {
      const opts = c[1] as { reply_markup?: { inline_keyboard?: unknown[][] } } | undefined;
      const kb = opts?.reply_markup?.inline_keyboard;
      const firstRow = kb?.[0] as Array<{ callback_data?: string }> | undefined;
      return firstRow?.[0]?.callback_data?.startsWith('bank_confirm:') ?? false;
    });
    expect(cardSend).toBeUndefined();
  });
});

describe('runSyncCycle — old-tx filtering', () => {
  it('does not send confirmation card for transactions older than today', async () => {
    const conn = seedConnection();

    scrapeImpl.fn = async () => ({
      accounts: [],
      transactions: [
        {
          id: 'old-tx',
          date: '2020-01-15T12:00:00Z',
          sum: -15,
          currency: 'EUR',
          account: 'acc1',
          merchant: 'Ancient',
        },
      ],
    });

    await triggerManualSync(conn.id);

    // Tx was inserted (important — we don't lose history)
    expect(store.transactions.length).toBe(1);
    expect(store.transactions[0]?.external_id).toBe('old-tx');

    // But no confirmation card was sent for it — look for the bank_confirm keyboard
    const cardSend = sendMessageMock.mock.calls.find((c) => {
      const opts = c[1] as { reply_markup?: { inline_keyboard?: unknown[][] } } | undefined;
      const kb = opts?.reply_markup?.inline_keyboard;
      const firstRow = kb?.[0] as Array<{ callback_data?: string }> | undefined;
      return firstRow?.[0]?.callback_data?.startsWith('bank_confirm:') ?? false;
    });
    expect(cardSend).toBeUndefined();

    // Old-tx summary (show/skip) keyboard should have been offered instead
    const summarySend = sendMessageMock.mock.calls.find((c) => {
      const opts = c[1] as { reply_markup?: { inline_keyboard?: unknown[][] } } | undefined;
      const kb = opts?.reply_markup?.inline_keyboard;
      const firstRow = kb?.[0] as Array<{ callback_data?: string }> | undefined;
      return firstRow?.[0]?.callback_data?.startsWith('bank_show_old:') ?? false;
    });
    expect(summarySend).toBeTruthy();
  });

  it('credit/incoming transactions are stored as skipped_reversal (no card)', async () => {
    const conn = seedConnection();

    const today = todayStr();
    scrapeImpl.fn = async () => ({
      accounts: [],
      transactions: [
        {
          id: 'income-1',
          date: `${today}T12:00:00Z`,
          sum: 500, // positive = credit
          currency: 'EUR',
          account: 'acc1',
          merchant: 'Salary',
        },
      ],
    });

    await triggerManualSync(conn.id);

    expect(store.transactions.length).toBe(1);
    expect(store.transactions[0]?.status).toBe('skipped_reversal');

    // Prefill is only invoked for pending (debit) tx — expect empty txs array
    const call = prefillMock.mock.calls[0];
    expect(call?.[0]).toEqual([]);
  });
});

describe('runSyncCycle — skipped setup (no plugin state)', () => {
  it('leaves the connection available for setup while a scheduled sync skips it', async () => {
    const conn = seedConnection({ last_sync_at: null });
    store.pluginState.clear();
    const scrape = mock(async () => ({ accounts: [], transactions: [] }));
    scrapeImpl.fn = scrape;

    startSyncService();
    await activateNewConnection(conn.id, 7000);

    expect(scrape).toHaveBeenCalledTimes(1);
    expect(store.connections.get(conn.id)?.last_sync_at).not.toBeNull();
    expect(editMessageTextMock).toHaveBeenCalledWith(7000, 'status', expect.anything());
    expect(logMock.error).not.toHaveBeenCalled();
  });
});

describe('runSyncCycle — unknown bank', () => {
  it('logs a warning and returns when bank_name is not in registry', async () => {
    const conn = seedConnection({ bank_name: 'does-not-exist' });

    await triggerManualSync(conn.id);

    expect(logMock.warn).toHaveBeenCalled();
    // No scrape, no inserts
    expect(bankTxInsertIgnoreMock).not.toHaveBeenCalled();
    expect(prefillMock).not.toHaveBeenCalled();
  });
});

describe('runSyncCycle — fromDate normalization', () => {
  it('floors last_sync_at to start of previous UTC day', async () => {
    const conn = seedConnection({ last_sync_at: '2026-05-21T14:00:00.000Z' });

    let capturedFromDate: Date | undefined;
    scrapeImpl.fn = async (args) => {
      capturedFromDate = args.fromDate;
      return { accounts: [], transactions: [] };
    };

    await triggerManualSync(conn.id);

    // 2026-05-21 minus 1 day = 2026-05-20, start of UTC day = 00:00:00.000Z
    expect(capturedFromDate?.toISOString()).toBe('2026-05-20T00:00:00.000Z');
    expect(logMock.error).not.toHaveBeenCalled();
  });

  it('uses start-of-day 30 days ago when last_sync_at is null', async () => {
    const conn = seedConnection({ last_sync_at: null });

    let capturedFromDate: Date | undefined;
    scrapeImpl.fn = async (args) => {
      capturedFromDate = args.fromDate;
      return { accounts: [], transactions: [] };
    };

    const before = new Date();
    await triggerManualSync(conn.id);
    const after = new Date();

    // Expected: start of UTC day 30 days ago.
    // Compute bounds: floor(before - 30d) .. floor(after - 30d) — same day in practice.
    const msPerDay = 24 * 60 * 60 * 1000;
    const lowerBound = new Date(
      Math.floor((before.getTime() - 30 * msPerDay) / msPerDay) * msPerDay,
    );
    const upperBound = new Date(
      Math.floor((after.getTime() - 30 * msPerDay) / msPerDay) * msPerDay,
    );

    expect(capturedFromDate).toBeDefined();
    expect(capturedFromDate?.getTime()).toBeGreaterThanOrEqual(lowerBound.getTime());
    expect(capturedFromDate?.getTime()).toBeLessThanOrEqual(upperBound.getTime());
    // Time component must be exactly midnight UTC.
    expect(capturedFromDate?.getUTCHours()).toBe(0);
    expect(capturedFromDate?.getUTCMinutes()).toBe(0);
    expect(capturedFromDate?.getUTCSeconds()).toBe(0);
    expect(capturedFromDate?.getUTCMilliseconds()).toBe(0);
    expect(logMock.error).not.toHaveBeenCalled();
  });
});

describe('runSyncCycle — inactive connection', () => {
  it('returns early when connection status is not active', async () => {
    const conn = seedConnection({ status: 'disconnected' });

    await triggerManualSync(conn.id);

    expect(prefillMock).not.toHaveBeenCalled();
    expect(bankTxInsertIgnoreMock).not.toHaveBeenCalled();
  });

  it('returns early when connection is missing from DB', async () => {
    // No seeding — store is empty.
    await triggerManualSync(9999);

    expect(prefillMock).not.toHaveBeenCalled();
    expect(logMock.error).not.toHaveBeenCalled();
  });
});

describe('runSyncCycle — bank_cards_enabled toggle', () => {
  function findConfirmationCard() {
    return sendMessageMock.mock.calls.find((c) => {
      const opts = c[1] as { reply_markup?: { inline_keyboard?: unknown[][] } } | undefined;
      const firstRow = opts?.reply_markup?.inline_keyboard?.[0] as
        | Array<{ callback_data?: string }>
        | undefined;
      return firstRow?.[0]?.callback_data?.startsWith('bank_confirm:') ?? false;
    });
  }

  function findOldTxSummaryCard() {
    return sendMessageMock.mock.calls.find((c) => {
      const opts = c[1] as { reply_markup?: { inline_keyboard?: unknown[][] } } | undefined;
      const firstRow = opts?.reply_markup?.inline_keyboard?.[0] as
        | Array<{ callback_data?: string }>
        | undefined;
      return firstRow?.[0]?.callback_data?.startsWith('bank_show_old:') ?? false;
    });
  }

  it('cards disabled: retains purchases while avoiding prefill and confirmation messages', async () => {
    const conn = seedConnection({}, { bank_cards_enabled: 0 });

    const today = todayStr();
    scrapeImpl.fn = async () => ({
      accounts: [{ id: 'acc1', title: 'Main', balance: 100, instrument: 'EUR', type: 'checking' }],
      transactions: [
        {
          id: 'tx-today',
          date: `${today}T12:00:00Z`,
          sum: -25,
          currency: 'EUR',
          account: 'acc1',
          merchant: 'TodayStore',
        },
        {
          id: 'tx-old',
          date: '2020-01-15T12:00:00Z',
          sum: -15,
          currency: 'EUR',
          account: 'acc1',
          merchant: 'OldStore',
        },
      ],
    });

    await triggerManualSync(conn.id);

    // Balance still syncs — account upserted so /bank can show the balance.
    expect(bankAccountsUpsertMock).toHaveBeenCalledTimes(1);
    expect(bankAccountsUpsertMock.mock.calls[0]?.[0]).toMatchObject({
      account_id: 'acc1',
      balance: 100,
    });

    // Card visibility does not erase the history used for reconciliation and subscriptions.
    expect(bankTxInsertIgnoreMock).toHaveBeenCalledTimes(2);
    expect(store.transactions.length).toBe(2);

    // No AI prefill, no confirmation card, no old-tx summary.
    expect(prefillMock).not.toHaveBeenCalled();
    expect(findConfirmationCard()).toBeUndefined();
    expect(findOldTxSummaryCard()).toBeUndefined();

    const expensesSkippedLog = logMock.info.mock.calls.find(
      (c) => typeof c[1] === 'string' && c[1].includes('automatic cards skipped'),
    );
    expect(expensesSkippedLog).toBeTruthy();

    // Success path — failures still reset, no error logs.
    expect(logMock.error).not.toHaveBeenCalled();
  });

  it('cards enabled: prefill runs, confirmation card and old-tx summary are sent', async () => {
    const conn = seedConnection({}, { bank_cards_enabled: 1 });

    const today = todayStr();
    scrapeImpl.fn = async () => ({
      accounts: [],
      transactions: [
        {
          id: 'tx-today',
          date: `${today}T12:00:00Z`,
          sum: -25,
          currency: 'EUR',
          account: 'acc1',
          merchant: 'TodayStore',
        },
        {
          id: 'tx-old',
          date: '2020-01-15T12:00:00Z',
          sum: -15,
          currency: 'EUR',
          account: 'acc1',
          merchant: 'OldStore',
        },
      ],
    });

    await triggerManualSync(conn.id);

    expect(prefillMock).toHaveBeenCalledTimes(1);
    expect(findConfirmationCard()).toBeTruthy();
    expect(findOldTxSummaryCard()).toBeTruthy();
    expect(logMock.error).not.toHaveBeenCalled();
  });
});

describe('runSyncCycle — own-account transfers', () => {
  afterEach(() => setSystemTime());

  const accounts = [
    { id: 'source', title: 'Main & Savings', instrument: 'EUR' },
    { id: 'destination', title: 'Travel <b>Card</b>', instrument: 'USD' },
  ];

  function ownTransfer(date: Date, hold = false) {
    return {
      date,
      hold,
      merchant: null,
      comment: null,
      movements: [
        { id: 'out', account: { id: 'source' }, sum: -100, fee: 0, invoice: null },
        { id: 'in', account: { id: 'destination' }, sum: 109, fee: 0, invoice: null },
      ],
    } satisfies ZenPluginsTransaction;
  }

  function transferNotices() {
    return sendMessageMock.mock.calls.filter(([text]) =>
      text.startsWith('🔁 Перевод между своими счетами'),
    );
  }

  it('records both currency legs and notifies once with expense cards disabled', async () => {
    const conn = seedConnection({}, { bank_cards_enabled: 0, active_topic_id: 12 });
    const date = new Date();
    const transfer = ownTransfer(date);
    const reversed: ZenPluginsTransaction = {
      ...transfer,
      movements: [transfer.movements[1], transfer.movements[0]],
    };
    const purchase = {
      id: 'purchase',
      date: date.toISOString(),
      sum: -36,
      currency: 'EUR',
      account: 'source',
      merchant: 'Store',
    };
    scrapeImpl.fn = async () => ({ accounts, transactions: [transfer, reversed, purchase] });

    await triggerManualSync(conn.id);
    await triggerManualSync(conn.id);

    expect(store.transactions).toHaveLength(2);
    expect(store.transactions[1]).toMatchObject({
      external_id: 'purchase',
      status: 'pending',
      telegram_message_id: null,
    });
    expect(store.transactions[0]).toMatchObject({
      connection_id: conn.id,
      external_id: 'out',
      amount: 100,
      currency: 'EUR',
      status: 'skipped',
      telegram_message_id: 42,
    });
    expect(JSON.parse(store.transactions[0]?.raw_data ?? '{}')).toMatchObject({
      own_transfer: {
        from: { accountId: 'source', amount: 100, currency: 'EUR' },
        to: { accountId: 'destination', amount: 109, currency: 'USD' },
      },
    });
    expect(transferNotices()).toHaveLength(1);
    expect(transferNotices()[0]?.[0]).toContain('Main &amp; Savings');
    const notice = sanitizeHtmlForTelegram(transferNotices()[0]?.[0] ?? '');
    expect(notice).toContain('Travel ‹b›Card‹/b›');
    expect(notice).not.toContain('<b>');
    expect(transferNotices()[0]?.[0]).toContain('100.00 EUR');
    expect(transferNotices()[0]?.[0]).toContain('109.00 USD');
    expect(transferNotices()[0]?.[1]).toBeUndefined();
    expect(withChatContextMock).toHaveBeenCalledWith(-1001, 12, expect.any(Function));
    expect(prefillMock).not.toHaveBeenCalled();
    expect(logMock.error).not.toHaveBeenCalled();
  });

  it('retains inferred card conversion legs without a transfer notice when expense cards are disabled', async () => {
    const conn = seedConnection({ bank_name: 'tbc-ge' }, { bank_cards_enabled: 0 });
    const transfer = {
      ...ownTransfer(new Date()),
      tbcOperation: { kind: 'card_conversion' as const, purchaseMovementId: 'purchase' },
    };
    scrapeImpl.fn = async () => ({ accounts, transactions: [transfer] });

    await triggerManualSync(conn.id);
    await triggerManualSync(conn.id);

    expect(store.transactions).toHaveLength(1);
    expect(store.transactions[0]).toMatchObject({ status: 'skipped', telegram_message_id: null });
    expect(JSON.parse(store.transactions[0]?.raw_data ?? '{}')).toMatchObject({
      own_transfer: {
        kind: 'card_conversion',
        purchaseMovementId: 'purchase',
        from: { amount: 100, currency: 'EUR' },
        to: { amount: 109, currency: 'USD' },
      },
      notify: false,
    });
    expect(transferNotices()).toHaveLength(0);
    expect(prefillMock).not.toHaveBeenCalled();
    expect(logMock.warn).not.toHaveBeenCalled();
    expect(logMock.error).not.toHaveBeenCalled();
  });

  it('keeps the separate purchase once when an inferred conversion is silent', async () => {
    const conn = seedConnection({ bank_name: 'tbc-ge' }, { bank_cards_enabled: 1 });
    const date = new Date();
    const transfer = {
      ...ownTransfer(date),
      tbcOperation: { kind: 'card_conversion' as const, purchaseMovementId: 'purchase' },
    };
    const purchase = {
      id: 'purchase',
      date: date.toISOString(),
      sum: -109,
      currency: 'USD',
      account: 'destination',
      merchant: 'Test merchant',
    };
    scrapeImpl.fn = async () => ({ accounts, transactions: [transfer, purchase] });

    await triggerManualSync(conn.id);
    await triggerManualSync(conn.id);

    expect(store.transactions).toHaveLength(2);
    const storedPurchases = store.transactions.filter((row) => row.external_id === 'purchase');
    expect(storedPurchases).toHaveLength(1);
    expect(storedPurchases[0]).toMatchObject({ amount: 109, currency: 'USD', status: 'pending' });
    expect(transferNotices()).toHaveLength(0);
    expect(prefillMock.mock.calls.flatMap(([txs]) => txs).map((tx) => tx.external_id)).toEqual([
      'purchase',
    ]);
    expect(logMock.warn).not.toHaveBeenCalled();
    expect(logMock.error).not.toHaveBeenCalled();
  });

  it('announces an unclassified currency exchange without claiming it was automatic', async () => {
    const conn = seedConnection({ bank_name: 'tbc-ge' }, { bank_cards_enabled: 0 });
    const transfer = {
      ...ownTransfer(new Date()),
      tbcOperation: { kind: 'currency_exchange' as const, reason: 'unmatched' as const },
    };
    scrapeImpl.fn = async () => ({ accounts, transactions: [transfer] });

    await triggerManualSync(conn.id);

    expect(store.transactions).toHaveLength(1);
    expect(store.transactions[0]?.telegram_message_id).toBe(42);
    const notices = sendMessageMock.mock.calls.filter(([text]) =>
      text.startsWith('💱 Обмен валют между своими счетами'),
    );
    expect(notices).toHaveLength(1);
    expect(notices[0]?.[0]).not.toContain('автомат');
    expect(transferNotices()).toHaveLength(0);
    expect(logMock.warn).not.toHaveBeenCalled();
    expect(logMock.error).not.toHaveBeenCalled();
  });

  it('keeps a small deliberate TBC transfer eligible without an amount threshold', async () => {
    const conn = seedConnection({ bank_name: 'tbc-ge' }, { bank_cards_enabled: 0 });
    const transfer = ownTransfer(new Date());
    transfer.movements[0].sum = -0.55;
    transfer.movements[1].sum = 0.55;
    scrapeImpl.fn = async () => ({
      accounts: accounts.map((account) => ({ ...account, instrument: 'EUR' })),
      transactions: [transfer],
    });

    await triggerManualSync(conn.id);

    expect(transferNotices()).toHaveLength(1);
    expect(transferNotices()[0]?.[0]).toContain('0.55 EUR');
    expect(JSON.parse(store.transactions[0]?.raw_data ?? '{}').own_transfer.kind).toBe('transfer');
    expect(logMock.warn).not.toHaveBeenCalled();
    expect(logMock.error).not.toHaveBeenCalled();
  });

  it('ignores TBC classification metadata supplied by another bank', async () => {
    const conn = seedConnection({}, { bank_cards_enabled: 0 });
    const transfer = {
      ...ownTransfer(new Date()),
      tbcOperation: { kind: 'card_conversion' as const, purchaseMovementId: 'purchase' },
    };
    scrapeImpl.fn = async () => ({ accounts, transactions: [transfer] });

    await triggerManualSync(conn.id);

    expect(transferNotices()).toHaveLength(1);
    expect(JSON.parse(store.transactions[0]?.raw_data ?? '{}').own_transfer.kind).toBe('transfer');
    expect(logMock.warn).not.toHaveBeenCalled();
    expect(logMock.error).not.toHaveBeenCalled();
  });

  it('uses current account names when retrying a stored notice after an account refresh', async () => {
    const conn = seedConnection({ bank_name: 'tbc-ge' }, { bank_cards_enabled: 0 });
    scrapeImpl.fn = async () => ({ accounts, transactions: [ownTransfer(new Date())] });
    sendMessageMock.mockResolvedValueOnce(null);
    await triggerManualSync(conn.id);
    expect(store.transactions[0]?.telegram_message_id).toBeNull();

    scrapeImpl.fn = async () => ({
      accounts: [
        { ...accounts[0], id: 'source', title: 'Household EUR', instrument: 'EUR' },
        { ...accounts[1], id: 'destination', title: 'Virtual USD', instrument: 'USD' },
      ],
      transactions: [],
    });
    await triggerManualSync(conn.id);

    expect(transferNotices()).toHaveLength(2);
    expect(transferNotices()[1]?.[0]).toContain('Household EUR → Virtual USD');
    expect(transferNotices()[1]?.[0]).not.toContain('Savings');
    expect(logMock.warn).not.toHaveBeenCalled();
    expect(logMock.error).not.toHaveBeenCalled();
  });

  it('notifies TBC transfers from its current bank day before UTC midnight catches up', async () => {
    setSystemTime(new Date('2026-11-27T12:00:00Z'));
    const conn = seedConnection({ bank_name: 'tbc-ge' }, { bank_cards_enabled: 0 });
    scrapeImpl.fn = async () => ({
      accounts,
      transactions: [ownTransfer(new Date('2026-11-26T20:00:00Z'))],
    });

    await triggerManualSync(conn.id);

    expect(store.transactions).toHaveLength(1);
    expect(store.transactions[0]?.date).toBe('2026-11-27');
    expect(transferNotices()).toHaveLength(1);
    expect(logMock.error).not.toHaveBeenCalled();
  });

  it('compares offset timestamps against the same UTC calendar as the sync window', async () => {
    setSystemTime(new Date('2026-11-26T22:00:00Z'));
    const conn = seedConnection({}, { bank_cards_enabled: 0 });
    const transfer = { ...ownTransfer(new Date()), date: '2026-11-27T00:30:00+04:00' };
    scrapeImpl.fn = async () => ({ accounts, transactions: [transfer] });

    await triggerManualSync(conn.id);
    await triggerManualSync(conn.id);

    expect(store.transactions).toHaveLength(1);
    expect(store.transactions[0]).toMatchObject({ date: '2026-11-26', time: '20:30' });
    expect(transferNotices()).toHaveLength(1);
  });

  it('announces a booked Bank of Georgia transfer with a post date after the current UTC day', async () => {
    setSystemTime(new Date('2026-11-26T22:00:00Z'));
    const conn = seedConnection({ bank_name: 'bankofgeorgia-ge' }, { bank_cards_enabled: 0 });
    // The plugin parses bank-local postDate without an offset. In UTC the next
    // calendar day can already be booked at the bank while today is still the 26th.
    const booked = ownTransfer(new Date('2026-11-27T00:00:00Z'));
    scrapeImpl.fn = async () => ({ accounts, transactions: [booked] });

    await triggerManualSync(conn.id);

    expect(store.transactions).toHaveLength(1);
    expect(store.transactions[0]?.date).toBe('2026-11-27');
    expect(transferNotices()).toHaveLength(1);

    setSystemTime(new Date('2026-11-27T10:00:00Z'));
    await triggerManualSync(conn.id);
    expect(store.transactions).toHaveLength(1);
    expect(transferNotices()).toHaveLength(1);
  });

  it('treats a date-only TBC value as the bank calendar date', async () => {
    setSystemTime(new Date('2026-11-26T22:00:00Z'));
    const conn = seedConnection({ bank_name: 'tbc-ge' }, { bank_cards_enabled: 0 });
    const transfer = { ...ownTransfer(new Date()), date: '2026-11-27' };
    scrapeImpl.fn = async () => ({ accounts, transactions: [transfer] });

    await triggerManualSync(conn.id);

    expect(store.transactions[0]).toMatchObject({ date: '2026-11-27', time: null });
    expect(transferNotices()).toHaveLength(1);
    expect(logMock.error).not.toHaveBeenCalled();
  });

  it('announces transfers posted between the last successful bank day and midnight', async () => {
    setSystemTime(new Date('2026-11-27T20:05:00Z'));
    const conn = seedConnection(
      { bank_name: 'tbc-ge', last_sync_at: '2026-11-27T19:30:00Z' },
      { bank_cards_enabled: 0 },
    );
    scrapeImpl.fn = async () => ({
      accounts,
      transactions: [ownTransfer(new Date('2026-11-26T20:00:00Z'))],
    });

    await triggerManualSync(conn.id);
    await triggerManualSync(conn.id);

    expect(store.transactions).toHaveLength(1);
    expect(transferNotices()).toHaveLength(1);
    expect(logMock.error).not.toHaveBeenCalled();
  });

  it('announces a newly settled transfer dated inside the overlapping scrape window', async () => {
    setSystemTime(new Date('2026-11-27T20:05:00Z'));
    const conn = seedConnection({ bank_name: 'tbc-ge' }, { bank_cards_enabled: 0 });
    const date = new Date('2026-11-26T20:00:00Z');
    scrapeImpl.fn = async () => ({ accounts, transactions: [ownTransfer(date, true)] });
    await triggerManualSync(conn.id);
    expect(store.transactions).toHaveLength(0);

    setSystemTime(new Date('2026-11-27T21:00:00Z'));
    scrapeImpl.fn = async () => ({ accounts, transactions: [ownTransfer(date)] });
    await triggerManualSync(conn.id);

    expect(store.transactions).toHaveLength(1);
    expect(transferNotices()).toHaveLength(1);
    expect(logMock.error).not.toHaveBeenCalled();
  });

  it('records the covered query cursor and notifies a transfer fetched after bank midnight', async () => {
    const queryEnd = new Date('2026-11-27T19:59:00Z');
    setSystemTime(queryEnd);
    const conn = seedConnection({ bank_name: 'tbc-ge' }, { bank_cards_enabled: 0 });
    const transfer = ownTransfer(new Date('2026-11-27T20:00:00Z'));
    scrapeImpl.fn = async () => {
      setSystemTime(new Date('2026-11-27T20:01:00Z'));
      return { accounts, transactions: [transfer] };
    };

    await triggerManualSync(conn.id);
    expect(store.connections.get(conn.id)?.last_sync_at).toBe(queryEnd.toISOString());

    await triggerManualSync(conn.id);
    expect(store.transactions).toHaveLength(1);
    expect(transferNotices()).toHaveLength(1);
    expect(logMock.error).not.toHaveBeenCalled();
  });

  it('reclassifies an existing unconfirmed debit and replaces its expense notice state', async () => {
    const conn = seedConnection({}, { bank_cards_enabled: 0 });
    const date = new Date();
    store.transactions.push(
      makeBankTransaction({
        id: 912,
        connection_id: conn.id,
        external_id: 'out',
        account_id: 'source',
        date: todayStr(),
        status: 'pending',
        telegram_message_id: 31,
      }),
    );
    scrapeImpl.fn = async () => ({ accounts, transactions: [ownTransfer(date)] });

    await triggerManualSync(conn.id);
    await triggerManualSync(conn.id);

    expect(store.transactions).toHaveLength(1);
    expect(store.transactions[0]).toMatchObject({
      id: 912,
      status: 'skipped',
      telegram_message_id: 42,
    });
    expect(transferNotices()).toHaveLength(1);
    expect(prefillMock).not.toHaveBeenCalled();
    expect(logMock.error).not.toHaveBeenCalled();
  });

  it('keeps historical transfers out of both notifications and expense processing', async () => {
    const conn = seedConnection();
    scrapeImpl.fn = async () => ({
      accounts,
      transactions: [ownTransfer(new Date('2020-01-15T12:00:00Z'))],
    });

    await triggerManualSync(conn.id);

    expect(store.transactions.map((tx) => tx.status)).toEqual(['skipped']);
    expect(transferNotices()).toHaveLength(0);
    expect(prefillMock).not.toHaveBeenCalled();
    expect(logMock.error).not.toHaveBeenCalled();
  });

  it('respects per-account notification exclusions even with expense cards disabled', async () => {
    const conn = seedConnection({}, { bank_cards_enabled: 0 });
    scrapeImpl.fn = async () => ({ accounts, transactions: [] });
    await triggerManualSync(conn.id);
    const hidden = store.accounts.find((account) => account.account_id === 'destination');
    if (!hidden) throw new Error('Expected the destination account to exist');
    hidden.is_excluded = 1;
    scrapeImpl.fn = async () => ({ accounts, transactions: [ownTransfer(new Date())] });

    await triggerManualSync(conn.id);

    expect(store.transactions).toHaveLength(1);
    expect(transferNotices()).toHaveLength(0);
    expect(prefillMock).not.toHaveBeenCalled();
    expect(logMock.error).not.toHaveBeenCalled();
  });

  it('does not match unrelated debit and credit rows by amount and time', async () => {
    const conn = seedConnection();
    const date = new Date().toISOString();
    scrapeImpl.fn = async () => ({
      accounts,
      transactions: [
        { id: 'purchase', date, sum: -109, currency: 'USD', account: 'destination' },
        { id: 'credit', date, sum: 109, currency: 'USD', account: 'another' },
      ],
    });

    await triggerManualSync(conn.id);

    expect(store.transactions.map(({ status }) => status)).toEqual(['pending', 'skipped_reversal']);
    expect(transferNotices()).toHaveLength(0);
    expect(logMock.error).not.toHaveBeenCalled();
  });

  it('retries a failed notice after several days without a second transfer row', async () => {
    setSystemTime(new Date('2026-11-23T16:30:00Z'));
    const conn = seedConnection({}, { bank_cards_enabled: 0 });
    scrapeImpl.fn = async () => ({ accounts, transactions: [ownTransfer(new Date())] });
    sendMessageMock.mockResolvedValueOnce(null);

    await triggerManualSync(conn.id);
    expect(store.transactions).toHaveLength(1);
    expect(store.transactions[0]?.telegram_message_id).toBeNull();

    setSystemTime(new Date('2026-11-27T16:30:00Z'));
    scrapeImpl.fn = async () => ({ accounts, transactions: [] });
    await triggerManualSync(conn.id);
    await triggerManualSync(conn.id);

    expect(store.transactions).toHaveLength(1);
    expect(store.transactions[0]?.telegram_message_id).toBe(42);
    expect(transferNotices()).toHaveLength(2);
    expect(logMock.error).not.toHaveBeenCalled();
  });
});
