// ZenMoney API shim — standalone lib used by the bot and CLI runner.
import type { Database } from 'bun:sqlite';
import { createLogger } from '../src/utils/logger.ts';

const logger = createLogger('zen-runtime');

export interface ZenMoneyShim {
  /** Private TBC adapter extension; ordinary ZenMoney clients do not receive this metadata. */
  features: { tbcOperationMetadata: true };
  getData(key: string): unknown;
  /** Stage data to be persisted. In our shim, writes immediately (same as saveData). */
  setData(key: string, value: unknown): void;
  saveData(key?: string, value?: unknown): void;
  getPreferences(): Record<string, string>;
  addAccount(account: unknown): void;
  addTransaction(tx: unknown): void;
  readLine(prompt: string): Promise<string>;
  takePicture(format: string): Promise<Blob>;
  setResult(data: unknown): void;
  trustCertificates(): void;
  clearData(): void;
  isAccountSkipped(id: string): boolean;
  /** Stub: cookie management used by legacy plugin flows. No-op in background sync. */
  getCookies(): Promise<
    Array<{
      name: string;
      value: string;
      domain: string;
      path: string;
      persistent: boolean;
      secure: string | null;
      expires: string | null;
    }>
  >;
  setCookie(domain: string, name: string, value: string | null): Promise<void>;
  clearCookies(): Promise<void>;
  saveCookies(): Promise<void>;
  restoreCookies(): Promise<void>;
  /** Stub: mTLS — no-op in background sync. */
  setClientPfx(pfx: Uint8Array | null, domain: string): void;
  /** Stub: analytics event — no-op. */
  logEvent(type: string, data?: Record<string, unknown>): void;
  locale: string;
  application: { platform: string; version: string; build: string };
  device: {
    id: string;
    manufacturer: string;
    model: string;
    brand: string;
    os: { name: string; version: string };
  };
  _getCollectedAccounts(): unknown[];
  _getCollectedTransactions(): unknown[];
  _getSetResult(): unknown;
}

export function createZenMoneyShim(
  connectionId: number,
  db: Database,
  preferences: Record<string, string>,
  readLineImpl?: (prompt: string) => Promise<string>,
  takePictureImpl?: (format: string) => Promise<Blob>,
  keepLease?: () => boolean,
): ZenMoneyShim {
  const collectedAccounts: unknown[] = [];
  const collectedTransactions: unknown[] = [];
  let setResultValue: unknown;

  const getState = db.query<{ value: string }, [number, string]>(
    'SELECT value FROM bank_plugin_state WHERE connection_id = ? AND key = ?',
  );
  const upsertState = db.query<void, [number, string, string]>(`
    INSERT INTO bank_plugin_state (connection_id, key, value)
    VALUES (?, ?, ?)
    ON CONFLICT(connection_id, key) DO UPDATE SET value = excluded.value
  `);
  const clearState = db.query<void, [number]>(
    'DELETE FROM bank_plugin_state WHERE connection_id = ?',
  );

  // On the shared bot DB, renewing the lease and mutating state must be atomic.
  const writeState = keepLease
    ? db.transaction((write: () => void) => {
        if (!keepLease()) throw new Error('Bank sync lease lost');
        write();
      })
    : (write: () => void) => write();

  return {
    features: { tbcOperationMetadata: true },
    getData(key: string): unknown {
      const row = getState.get(connectionId, key);
      if (!row) return undefined;
      try {
        return JSON.parse(row.value);
      } catch {
        return row.value;
      }
    },

    setData(key: string, value: unknown): void {
      const serialized = JSON.stringify(value);
      if (serialized === undefined) return; // JSON.stringify(undefined) === undefined — skip
      writeState(() => upsertState.run(connectionId, key, serialized));
    },

    saveData(key?: string, value?: unknown): void {
      if (key !== undefined) {
        const serialized = JSON.stringify(value);
        if (serialized !== undefined)
          writeState(() => upsertState.run(connectionId, key, serialized));
      }
      // No-arg variant: all writes are synchronous, nothing to flush.
    },

    getPreferences(): Record<string, string> {
      return preferences;
    },

    addAccount(account: unknown): void {
      collectedAccounts.push(account);
    },

    addTransaction(tx: unknown): void {
      collectedTransactions.push(tx);
    },

    readLine(prompt: string): Promise<string> {
      if (readLineImpl) return readLineImpl(prompt);
      logger.warn({ prompt }, 'ZenMoney.readLine called but no readLine handler registered');
      return Promise.resolve('');
    },

    takePicture(format: string): Promise<Blob> {
      if (takePictureImpl) return takePictureImpl(format);
      return Promise.reject(
        new Error('ZenMoney.takePicture is not supported in automated sync mode'),
      );
    },

    setResult(data: unknown): void {
      setResultValue = data;
    },

    trustCertificates(): void {
      // no-op: Bun handles SSL natively
    },

    isAccountSkipped(_id: string): boolean {
      return false;
    },

    async getCookies() {
      return [];
    },

    async setCookie(_domain: string, _name: string, _value: string | null) {},

    async clearCookies() {},

    async saveCookies() {},

    async restoreCookies() {},

    setClientPfx(_pfx: Uint8Array | null, _domain: string) {},

    logEvent(_type: string, _data?: Record<string, unknown>) {},

    locale: 'en',

    application: { platform: 'Android', version: '6.66.3', build: '6663' },

    device: {
      id: 'expensesyncbot_device',
      manufacturer: 'Samsung',
      model: 'SM-G991B',
      brand: 'Samsung',
      os: { name: 'Android', version: '13' },
    },

    clearData(): void {
      writeState(() => clearState.run(connectionId));
    },

    _getCollectedAccounts(): unknown[] {
      return collectedAccounts;
    },

    _getCollectedTransactions(): unknown[] {
      return collectedTransactions;
    },

    _getSetResult(): unknown {
      return setResultValue;
    },
  };
}
