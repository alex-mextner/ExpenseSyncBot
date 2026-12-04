// Bank AI tools preserve account identity across renames and expose scoped bank data.

import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { BankAccount, BankTransaction, OwnAccountTransfer } from '../../database/types';
import { makeBankTransaction } from '../../test-utils/fixtures';
import { mockDatabase } from '../../test-utils/mocks/database';
import { createMockLogger } from '../../test-utils/mocks/logger';

type FindByGroupIdFn = (groupId: number, includeExcluded?: boolean) => unknown[];

const mockFindByGroupId: { impl: FindByGroupIdFn } = { impl: () => [] };
const mockFindById: { impl: (id: number) => unknown } = { impl: () => null };
let transactions: BankTransaction[] = [];
const logMock = createMockLogger();
mock.module('../../utils/logger', () => ({ createLogger: () => logMock, logger: logMock }));

mock.module('../../database', () => ({
  database: mockDatabase({
    bankAccounts: {
      findByGroupId: mock((groupId: number, includeExcluded?: boolean) =>
        mockFindByGroupId.impl(groupId, includeExcluded),
      ),
    },
    bankTransactions: {
      findByGroupId: mock(() => transactions),
      findUnmatched: mock(() => []),
    },
    bankConnections: {
      findById: mock((id: number) => mockFindById.impl(id)),
      findActiveByGroupId: mock(() => []),
    },
    expenses: { findByDateRange: mock(() => []) },
  }),
}));

import { executeTool } from './tool-executor';
import type { AgentContext } from './types';

const TEST_GROUP_ID = 1;

const ctx: AgentContext = {
  groupId: TEST_GROUP_ID,
  userId: 1,
  telegramUserId: 99,
  chatId: TEST_GROUP_ID,
  userName: 'test',
  userFullName: 'Test User',
  customPrompt: null,
  telegramGroupId: TEST_GROUP_ID,
};

function account(overrides: Partial<BankAccount> = {}): BankAccount {
  return {
    id: 1,
    connection_id: 4,
    account_id: 'eur-account',
    title: 'Family EUR',
    balance: 100,
    currency: 'EUR',
    type: 'ccard',
    is_excluded: 0,
    updated_at: '',
    ...overrides,
  };
}

describe('bank AI tools', () => {
  beforeEach(() => {
    mockFindByGroupId.impl = () => [];
    mockFindById.impl = () => null;
    transactions = [];
    logMock.error.mockClear();
    logMock.warn.mockClear();
  });

  afterEach(() => {
    expect(logMock.error).not.toHaveBeenCalled();
    expect(logMock.warn).not.toHaveBeenCalled();
  });

  test('get_bank_balances exposes the stable connection and account identity', async () => {
    mockFindByGroupId.impl = () => [account()];
    const result = await executeTool('get_bank_balances', {}, ctx);
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject([
      { connection_id: 4, account_id: 'eur-account', account_title: 'Family EUR' },
    ]);
  });

  test('renamed transfer legs join current balances by scoped IDs and retain their original titles', async () => {
    const accounts = [
      account(),
      account({
        id: 2,
        account_id: 'usd-account',
        title: 'Family USD',
        currency: 'USD',
        is_excluded: 1,
      }),
      account({ id: 3, connection_id: 5, title: 'Unrelated EUR' }),
    ];
    mockFindByGroupId.impl = (groupId, includeExcluded) =>
      groupId === TEST_GROUP_ID
        ? accounts.filter((a) => includeExcluded || a.is_excluded === 0)
        : [];
    const oldTransfer: OwnAccountTransfer = {
      date: '2026-11-30',
      from: {
        accountId: 'eur-account',
        externalId: 'out',
        title: 'Card EUR',
        amount: 100,
        currency: 'EUR',
      },
      to: {
        accountId: 'usd-account',
        externalId: 'in',
        title: 'Card USD',
        amount: 105,
        currency: 'USD',
      },
    };
    const currentTransfer: OwnAccountTransfer = {
      ...oldTransfer,
      from: { ...oldTransfer.from, title: 'Family EUR' },
      to: { ...oldTransfer.to, title: 'Family USD' },
    };
    transactions = [oldTransfer, currentTransfer].map((transfer, index) =>
      makeBankTransaction({
        id: index + 1,
        connection_id: 4,
        account_id: 'eur-account',
        status: 'skipped',
        raw_data: JSON.stringify({ own_transfer: transfer }),
      }),
    );
    const originalRaw = transactions.map((tx) => tx.raw_data);

    const result = await executeTool('get_bank_transactions', {}, ctx);
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject([
      {
        connection_id: 4,
        account_id: 'eur-account',
        account_title: 'Family EUR',
        own_transfer: {
          from: {
            account_id: 'eur-account',
            title: 'Family EUR',
            original_title: 'Card EUR',
            amount: 100,
            currency: 'EUR',
          },
          to: {
            account_id: 'usd-account',
            title: 'Family USD',
            original_title: 'Card USD',
            amount: 105,
            currency: 'USD',
          },
        },
      },
      {
        connection_id: 4,
        own_transfer: {
          from: { account_id: 'eur-account', title: 'Family EUR', amount: 100, currency: 'EUR' },
          to: { account_id: 'usd-account', title: 'Family USD', amount: 105, currency: 'USD' },
        },
      },
    ]);
    const rows = result.data as {
      own_transfer: { from: { original_title?: string }; to: { original_title?: string } };
    }[];
    expect(rows[1]?.own_transfer.from).not.toHaveProperty('original_title');
    expect(rows[1]?.own_transfer.to).not.toHaveProperty('original_title');
    expect(transactions.map((tx) => tx.raw_data)).toEqual(originalRaw);
  });

  test('technical card conversion preserves its purchase link instead of looking like an ordinary own transfer', async () => {
    const transfer: OwnAccountTransfer = {
      date: '2026-12-01',
      from: {
        accountId: 'eur',
        externalId: 'out',
        title: 'Card EUR',
        amount: 42.5,
        currency: 'EUR',
      },
      to: { accountId: 'usd', externalId: 'in', title: 'Card USD', amount: 45, currency: 'USD' },
    };
    transactions = [
      { ...transfer, kind: 'card_conversion', purchaseMovementId: 'd_purchase' },
      { ...transfer, kind: 'transfer' },
      { ...transfer, kind: 'currency_exchange', classificationReason: 'ambiguous' },
      transfer,
    ].map((own_transfer, index) =>
      makeBankTransaction({
        id: index + 1,
        status: 'skipped',
        raw_data: JSON.stringify({ own_transfer }),
      }),
    );
    transactions.push(
      makeBankTransaction({ id: 5, external_id: 'd_purchase', status: 'confirmed' }),
      makeBankTransaction({
        id: 6,
        connection_id: 2,
        external_id: 'd_purchase',
        status: 'confirmed',
      }),
    );

    const result = await executeTool('get_bank_transactions', {}, ctx);
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject([
      {
        own_transfer: {
          kind: 'card_conversion',
          purchase_movement_id: 'd_purchase',
          classification_reason: null,
        },
      },
      {
        own_transfer: { kind: 'transfer', purchase_movement_id: null, classification_reason: null },
      },
      {
        own_transfer: {
          kind: 'currency_exchange',
          purchase_movement_id: null,
          classification_reason: 'ambiguous',
        },
      },
      { own_transfer: { kind: null, purchase_movement_id: null, classification_reason: null } },
      { connection_id: 1, external_id: 'd_purchase', own_transfer: null },
      { connection_id: 2, external_id: 'd_purchase', own_transfer: null },
    ]);
  });

  test('an unavailable account keeps its historical label instead of borrowing another connection title', async () => {
    mockFindByGroupId.impl = () => [account({ connection_id: 5, title: 'Unrelated EUR' })];
    transactions = [
      makeBankTransaction({
        connection_id: 4,
        account_id: null,
        status: 'skipped',
        raw_data: JSON.stringify({
          own_transfer: {
            from: {
              accountId: 'closed',
              externalId: 'out',
              title: 'Closed reserve',
              amount: 30,
              currency: 'EUR',
            },
            to: {
              accountId: 'eur-account',
              externalId: 'in',
              title: 'Card EUR',
              amount: 30,
              currency: 'EUR',
            },
          },
        }),
      }),
    ];

    const result = await executeTool('get_bank_transactions', {}, ctx);
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject([
      {
        connection_id: 4,
        account_id: null,
        account_title: null,
        own_transfer: {
          from: { account_id: 'closed', title: 'Closed reserve', amount: 30, currency: 'EUR' },
          to: { account_id: 'eur-account', title: 'Card EUR', amount: 30, currency: 'EUR' },
        },
      },
    ]);
  });

  test('get_bank_balances returns empty list when no connections', async () => {
    mockFindByGroupId.impl = () => [];
    const result = await executeTool('get_bank_balances', { bank_name: 'all' }, ctx);
    expect(result.success).toBe(true);
    expect(Array.isArray(result.data)).toBe(true);
    expect(result.data).toEqual([]);
  });

  test('get_bank_balances always returns all accounts including hidden ones', async () => {
    const accounts = [
      {
        id: 1,
        connection_id: 1,
        title: 'Card USD',
        balance: 100,
        currency: 'USD',
        type: null,
        is_excluded: 0,
      },
      {
        id: 2,
        connection_id: 1,
        title: 'Lena',
        balance: 1639,
        currency: 'USD',
        type: null,
        is_excluded: 1,
      },
    ];
    mockFindByGroupId.impl = () => accounts;
    mockFindById.impl = () => ({ bank_name: 'tbc-ge', display_name: 'TBC Georgia' });

    const result = await executeTool('get_bank_balances', { bank_name: 'all' }, ctx);
    expect(result.success).toBe(true);
    const data = result.data as Array<{ hidden: boolean; account_title: string }>;
    expect(data.length).toBe(2);
    expect(data.find((a) => a.account_title === 'Card USD')?.hidden).toBe(false);
    expect(data.find((a) => a.account_title === 'Lena')?.hidden).toBe(true);
  });

  test('get_bank_balances with bank_name filter does case-insensitive substring match', async () => {
    const account = {
      id: 1,
      connection_id: 1,
      title: 'Card USD',
      balance: 100,
      currency: 'USD',
      type: null,
      is_excluded: 0,
    };
    mockFindByGroupId.impl = () => [account];
    mockFindById.impl = () => ({ bank_name: 'tbc-ge', display_name: 'TBC Georgia' });

    const result = await executeTool('get_bank_balances', { bank_name: 'TBC' }, ctx);
    expect(result.success).toBe(true);
    expect((result.data as unknown[]).length).toBe(1);
  });

  test('get_bank_balances with non-matching bank_name returns helpful error with available banks', async () => {
    const account = {
      id: 1,
      connection_id: 1,
      title: 'Card USD',
      balance: 100,
      currency: 'USD',
      type: null,
      is_excluded: 0,
    };
    mockFindByGroupId.impl = () => [account];
    mockFindById.impl = () => ({ bank_name: 'tbc-ge', display_name: 'TBC Georgia' });

    const result = await executeTool('get_bank_balances', { bank_name: 'kaspi' }, ctx);
    expect(result.success).toBe(true);
    expect(result.data).toEqual([]);
    expect(result.summary).toContain('tbc-ge');
    expect(result.summary).toContain('kaspi');
  });

  test('get_bank_transactions returns empty list when no transactions', async () => {
    const result = await executeTool(
      'get_bank_transactions',
      { period: 'current_month', bank_name: 'all' },
      ctx,
    );
    expect(result.success).toBe(true);
    expect(Array.isArray(result.data)).toBe(true);
    expect(result.data).toEqual([]);
  });

  test('find_missing_expenses returns no missing when no transactions', async () => {
    const result = await executeTool('find_missing_expenses', { period: 'current_month' }, ctx);
    expect(result.success).toBe(true);
    expect(Array.isArray(result.data)).toBe(true);
    expect(result.data).toEqual([]);
  });
});
