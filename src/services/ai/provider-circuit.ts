// src/services/ai/provider-circuit.ts
//
// A durable circuit per provider ACCOUNT or MODEL. When a provider says it cannot serve requests —
// credits spent, quota window spent, key rejected — asking again changes nothing until the provider's
// own reset, yet every request of every chain used to pay that rejection before reaching a provider that
// works. This remembers "that slot is out" so the chain skips it without sending a request.
// (Same contract as HyperCalendarBot's provider-circuit.ts, minus its admin notices.)
//
// Contract:
//
//   • Scope. Every circuit key is a fingerprint of provider id, endpoint and credential (a rotated key
//     starts with a clean record). `CircuitContext.key` adds the MODEL to the endpoint: a quota window
//     (z.ai 1310 "Weekly/Monthly Limit Exhausted" limits its premium models while its flash model still
//     answers), a rate limit and an outage belong to one model. `CircuitContext.accountKey` is the whole
//     key: a rejected or spent key (401, 402, a 403 that is not a moderation rejection; z.ai's 429 for a
//     spent balance or an expired plan) opens it once for every model behind the credential.
//   • Opening is immediate for quota and auth failures and needs a streak of TRANSIENT_OPEN_THRESHOLD
//     for availability faults (connection errors) — one blip must not silence a provider. A size
//     rejection, a bad request, a z.ai rate-limit/overload 429 (1302/1305) and a caller abort say nothing
//     about the account and never open one.
//   • Open means skipped. When the slot may be tried again is decided by an explicit signal —
//     Retry-After, or a reset timestamp whose zone is named or known (z.ai quotes UTC+8) — or by
//     bounded exponential backoff. The deadline only makes a probe ALLOWED: the circuit closes when the
//     provider actually answers, never because time passed.
//   • Half-open is a lease. One UPDATE hands the probe to exactly one caller, across processes sharing
//     the file; a crashed holder's lease expires.
//   • Healthy traffic takes no write lock: the ready path is one SELECT per key, and an answer writes
//     only when a row exists.
//
// State lives in a sidecar SQLite file (`<DATABASE_PATH>.provider-state.sqlite`, mode 0600), not in the
// bot database, so it needs no migration and survives restarts and deploys. Tests default to memory.
// Storage errors fail open — a broken sidecar must not take the AI chain down with it. Nothing the
// provider said is stored: no error body, endpoint or credential.
//
// Clearing by hand (e.g. after a plan upgrade on the same key, before the stated reset):
//   sqlite3 <DATABASE_PATH>.provider-state.sqlite "DELETE FROM provider_circuit"

import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { createLogger } from '../../utils/logger';
import type { ProviderId } from './provider-ids';

const circuitLogger = createLogger('ai-circuit');

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** Longest an explicit reset is trusted; bounds damage from a malformed timestamp. */
const MAX_EXPLICIT_RESET_MS = 32 * DAY_MS;
/** How long a probe holder owns the half-open attempt before it is presumed crashed. */
export const CIRCUIT_LEASE_MS = 2 * MINUTE_MS;
/** Consecutive availability faults, with no answer in between, that open a circuit. */
export const TRANSIENT_OPEN_THRESHOLD = 3;
/** An availability streak older than this is forgotten: two errors a day apart are not an outage. */
const TRANSIENT_STREAK_WINDOW_MS = 10 * MINUTE_MS;

export type CircuitFailureClass =
  | 'quota_exhausted'
  | 'rate_limited'
  | 'auth_failed'
  | 'unavailable';

/** Where a circuit's retry time came from — kept so an operator can tell a stated reset from a guess. */
export type ReadySource = 'retry_after' | 'stated_reset' | 'backoff';

const BACKOFF: { [failureClass in CircuitFailureClass]: { baseMs: number; capMs: number } } = {
  quota_exhausted: { baseMs: 5 * MINUTE_MS, capMs: 6 * 60 * MINUTE_MS },
  // A 429 that states neither a reset nor a spent quota: one blip must not bench the last working provider.
  rate_limited: { baseMs: 15_000, capMs: 5 * MINUTE_MS },
  auth_failed: { baseMs: 5 * MINUTE_MS, capMs: 6 * 60 * MINUTE_MS },
  unavailable: { baseMs: 15_000, capMs: 10 * MINUTE_MS },
};

/** The retry delay after `step` failed probes: exponential, capped per class. */
export function circuitBackoffMs(failureClass: CircuitFailureClass, step: number): number {
  const { baseMs, capMs } = BACKOFF[failureClass];
  return Math.min(baseMs * 2 ** Math.min(step, 30), capMs);
}

/** Test seam for the clock; production reads the wall clock. */
export const providerCircuitClock = { now: (): number => Date.now() };

// ── Classification ─────────────────────────────────────────────────────────

export interface CircuitFailureInput {
  status: number | undefined;
  /** The provider's own error code (z.ai: "1310"), when it sent one. */
  code?: string | undefined;
  message: string;
  headers?: unknown;
  /** The provider looked unreachable (a connection error with no response at all). */
  providerDown: boolean;
}

export type CircuitScope = 'model' | 'account';

export interface CircuitVerdict {
  failureClass: CircuitFailureClass;
  status: number | null;
  /** When the provider itself said it recovers; null means "use backoff". */
  retryAtMs: number | null;
  readySource: ReadySource | null;
  scope: CircuitScope;
}

/**
 * The zone a provider's zone-less reset stamps are written in. z.ai answers "Your limit will reset at
 * 2026-10-26 05:58:34" with no zone; its responses carry `x-log-id: <local time>` next to a GMT `date`
 * header, and the local time is UTC+8 (checked 2026-10-24). Reading the stamp as UTC would reopen the
 * provider 8 hours early. A provider missing here has its zone-less stamps ignored: backoff, never a guess.
 */
export const STATED_RESET_ZONE: { [provider in ProviderId]?: string } = { zai: '+08:00' };

const STATED_RESET =
  /(?:resets?|restored)(?:\s+\w+){0,4}\s+(?:at|on)\s+(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2})?/i;

/** The reset instant a provider quotes in its message, or null when it is absent or its zone unknown. */
export function parseStatedResetMs(message: string, provider: ProviderId): number | null {
  const found = message.match(STATED_RESET);
  if (!found) return null;
  const [, date, time, zone] = found;
  const offset = zone ?? STATED_RESET_ZONE[provider];
  if (!date || !time || !offset) return null;
  const zoned = /^[+-]\d{4}$/.test(offset) ? `${offset.slice(0, 3)}:${offset.slice(3)}` : offset;
  const at = Date.parse(`${date}T${time.length === 5 ? `${time}:00` : time}${zoned}`);
  return Number.isNaN(at) ? null : at;
}

function readHeader(headers: unknown, name: string): string | null {
  if (typeof headers !== 'object' || headers === null) return null;
  if ('get' in headers && typeof headers.get === 'function') {
    const value: unknown = headers.get(name);
    return typeof value === 'string' ? value : null;
  }
  const found = Object.entries(headers).find(([key]) => key.toLowerCase() === name);
  return typeof found?.[1] === 'string' ? found[1] : null;
}

/** Retry-After as a delay: it legally carries seconds or an HTTP date. */
function retryAfterMs(headers: unknown, now: number): number | null {
  const raw = readHeader(headers, 'retry-after');
  if (raw === null) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return seconds > 0 ? seconds * 1000 : null;
  const at = Date.parse(raw);
  if (Number.isNaN(at)) return null;
  return at > now ? at - now : null;
}

interface ExplicitReset {
  retryAtMs: number;
  readySource: ReadySource;
}

function explicitReset(
  input: CircuitFailureInput,
  provider: ProviderId,
  now: number,
): ExplicitReset | null {
  const header = retryAfterMs(input.headers, now);
  if (header !== null) {
    return { retryAtMs: now + Math.min(header, MAX_EXPLICIT_RESET_MS), readySource: 'retry_after' };
  }
  const stated = parseStatedResetMs(input.message, provider);
  if (stated === null || stated <= now) return null;
  return { retryAtMs: Math.min(stated, now + MAX_EXPLICIT_RESET_MS), readySource: 'stated_reset' };
}

/** A rejection of THIS request (too big for the model), not a statement about the account. */
const REQUEST_REJECTION =
  /request (?:is )?too (?:large|big)|context (?:length|window)|maximum (?:context|input)/i;
/** A moderation 403 rejects one input, never the key. */
const MODERATION_REJECTION =
  /content policy|safety (?:policy|filter)|requires moderation|input was flagged/i;
/** z.ai codes 1302 (rate limit) and 1305 (overloaded): back-pressure, not a spent quota. */
const ZAI_BACKPRESSURE_CODES = new Set(['1302', '1305']);
/** z.ai 429 for a spent balance (1113) or an expired plan (1309): about the key, with no reset to wait for. */
const KEY_WIDE_429 = /insufficient balance|no resource package|package has expired/i;

/** Wording of a spent quota, balance or plan — as opposed to plain per-minute rate limiting. */
const SPENT_QUOTA =
  /quota|credit|usage limit|limit (?:exhausted|reached)|limit will reset|insufficient balance|no resource package|package has expired|resets? at/i;

/**
 * Decides whether a failure is a statement about the slot. The status must be present for quota and
 * auth classes: error text echoes the request, which makes text alone a way for a user to open a circuit.
 */
export function classifyCircuitFailure(
  input: CircuitFailureInput & { provider: ProviderId },
  now: number,
): CircuitVerdict | null {
  const { status, provider } = input;
  if (status === undefined) {
    return input.providerDown
      ? {
          failureClass: 'unavailable',
          status: null,
          retryAtMs: null,
          readySource: null,
          scope: 'model',
        }
      : null;
  }
  if (status === 429 && REQUEST_REJECTION.test(input.message)) return null;
  if (status === 403 && MODERATION_REJECTION.test(input.message)) return null;
  if (status === 429 && provider === 'zai' && ZAI_BACKPRESSURE_CODES.has(input.code ?? '')) {
    return null;
  }

  if (status === 401 || status === 403) {
    return {
      failureClass: 'auth_failed',
      status,
      retryAtMs: null,
      readySource: null,
      scope: 'account',
    };
  }
  if (status === 402 || status === 429) {
    const reset = explicitReset(input, provider, now);
    // A quoted reset belongs to a window (z.ai's 1310 limits premium models while flash answers); only a
    // 429 that names a spent balance or plan and quotes no reset is about the whole key.
    const accountWide = status === 402 || (reset === null && KEY_WIDE_429.test(input.message));
    // A 429 that says nothing about a spent quota or a reset is plain rate limiting (z.ai 1311/1313 and
    // the like): a short bench, so one blip cannot take the last working provider out for minutes.
    const spent =
      status === 402 || reset?.readySource === 'stated_reset' || SPENT_QUOTA.test(input.message);
    return {
      failureClass: spent ? 'quota_exhausted' : 'rate_limited',
      status,
      retryAtMs: reset?.retryAtMs ?? null,
      readySource: reset?.readySource ?? null,
      scope: accountWide ? 'account' : 'model',
    };
  }
  return null;
}

// ── Keys ───────────────────────────────────────────────────────────────────

/** Identifies one provider account (or, with the model in `baseUrl`, one model). Contains neither the endpoint nor the credential. */
export function providerCircuitKey(provider: ProviderId, baseUrl: string, apiKey: string): string {
  // An API key is a random high-entropy token, not a user-chosen password; this digest is only a
  // stable account fingerprint used as a map key, and the key itself is never stored.
  const digest = createHash('sha256').update([provider, baseUrl, apiKey].join('\0')).digest('hex');
  return `${provider}:${digest.slice(0, 32)}`;
}

export interface CircuitContext {
  provider: ProviderId;
  /** The model's circuit: endpoint + model + credential. */
  key: string;
  /**
   * The whole credential's circuit: a rejected or spent key opens it for every model. Equal to `key`
   * for a provider whose models share one limit (Claude, HF): then there is a single circuit.
   */
  accountKey: string;
  /** Provider slot name including the model, e.g. `z.ai (glm-5.1)`. */
  label: string;
}

// ── Store ──────────────────────────────────────────────────────────────────

interface CircuitRow {
  key: string;
  provider: string;
  label: string;
  state: 'closed' | 'open';
  failure_class: CircuitFailureClass;
  status: number | null;
  consecutive_failures: number;
  backoff_step: number;
  opened_at: number;
  ready_at: number;
  ready_source: ReadySource | null;
  lease_owner: string | null;
  lease_until: number;
}

/** `key` names the circuit that decided: the lease of a probe sits on it. */
export type Admission =
  | { kind: 'allow' }
  | { kind: 'probe'; owner: string; key: string; companion?: { key: string; owner: string } }
  | {
      kind: 'skip';
      key: string;
      status: number | null;
      failureClass: CircuitFailureClass;
      readyAt: number;
    };

/** Every probe lease an admission holds. */
function leasesOf(admission: Admission): { key: string; owner: string }[] {
  if (admission.kind !== 'probe') return [];
  return [
    { key: admission.key, owner: admission.owner },
    ...(admission.companion ? [admission.companion] : []),
  ];
}

const SCHEMA = `CREATE TABLE IF NOT EXISTS provider_circuit (
  key TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  label TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('closed', 'open')),
  failure_class TEXT NOT NULL,
  status INTEGER,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  backoff_step INTEGER NOT NULL DEFAULT 0,
  opened_at INTEGER NOT NULL DEFAULT 0,
  ready_at INTEGER NOT NULL DEFAULT 0,
  ready_source TEXT,
  lease_owner TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0
)`;

const INSERT_ROW = `INSERT OR REPLACE INTO provider_circuit
  (key, provider, label, state, failure_class, status, consecutive_failures, backoff_step,
   opened_at, ready_at, ready_source, lease_owner, lease_until)
  VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, NULL, 0)`;

export class ProviderCircuitStore {
  constructor(private readonly db: Database) {}

  read(key: string): CircuitRow | null {
    return this.db
      .query<CircuitRow, [string]>('SELECT * FROM provider_circuit WHERE key = ?')
      .get(key);
  }

  /** Whether a request would be admitted, without taking the probe lease. */
  peek(key: string, now: number): 'allow' | 'probe' | 'skip' {
    const row = this.read(key);
    if (!row || row.state !== 'open') return 'allow';
    return now < row.ready_at || now < row.lease_until ? 'skip' : 'probe';
  }

  /** Decides whether a request may use the slot. Writes only to hand out a probe. */
  admit(key: string, now: number): Admission {
    const row = this.read(key);
    if (!row || row.state !== 'open') return { kind: 'allow' };
    const skip: Admission = {
      kind: 'skip',
      key,
      status: row.status,
      failureClass: row.failure_class,
      readyAt: Math.max(row.ready_at, row.lease_until),
    };
    if (now < row.ready_at || now < row.lease_until) return skip;
    const owner = randomUUID();
    const claimed = this.db.run(
      `UPDATE provider_circuit SET lease_owner = ?, lease_until = ?
       WHERE key = ? AND state = 'open' AND ready_at <= ? AND lease_until <= ?`,
      [owner, now + CIRCUIT_LEASE_MS, key, now, now],
    );
    return claimed.changes === 1 ? { kind: 'probe', owner, key } : skip;
  }

  /** Records a failure. Returns true when this call opened a new incident. */
  recordFailure(
    key: string,
    ctx: CircuitContext,
    verdict: CircuitVerdict,
    leaseOwner: string | null,
    now: number,
  ): boolean {
    return this.db
      .transaction(() => {
        const row = this.read(key);
        if (row?.state === 'open') {
          // A failure that was already in flight when the circuit opened is the same
          // incident; only the probe holder's failure moves the backoff along.
          if (leaseOwner !== null && row.lease_owner === leaseOwner) {
            // A connection error met by a probe of a quota/auth circuit says nothing new about the quota
            // or the key: the class and the stated reset stay, the next probe is just pushed out.
            if (verdict.failureClass === 'unavailable' && row.failure_class !== 'unavailable') {
              this.releaseLease(
                key,
                leaseOwner,
                now + circuitBackoffMs(row.failure_class, row.backoff_step + 1),
              );
            } else {
              this.reopen(row, verdict, now);
            }
          }
          return false;
        }
        if (verdict.failureClass === 'unavailable') {
          const streak =
            row && now - row.opened_at <= TRANSIENT_STREAK_WINDOW_MS
              ? row.consecutive_failures + 1
              : 1;
          if (streak < TRANSIENT_OPEN_THRESHOLD) {
            this.insert(key, ctx, verdict, 'closed', streak, now);
            return false;
          }
        }
        this.insert(key, ctx, verdict, 'open', 0, now);
        return true;
      })
      .immediate();
  }

  private insert(
    key: string,
    ctx: CircuitContext,
    verdict: CircuitVerdict,
    state: 'closed' | 'open',
    streak: number,
    now: number,
  ): void {
    const readyAt = verdict.retryAtMs ?? now + circuitBackoffMs(verdict.failureClass, 0);
    this.db.run(INSERT_ROW, [
      key,
      ctx.provider,
      key === ctx.accountKey ? ctx.label.replace(/ \(.*\)$/, ' (all models)') : ctx.label,
      state,
      verdict.failureClass,
      verdict.status,
      streak,
      now,
      state === 'open' ? readyAt : 0,
      state === 'open' ? (verdict.readySource ?? 'backoff') : null,
    ]);
  }

  private reopen(row: CircuitRow, verdict: CircuitVerdict, now: number): void {
    const step = row.backoff_step + 1;
    const readyAt = verdict.retryAtMs ?? now + circuitBackoffMs(verdict.failureClass, step);
    this.db.run(
      `UPDATE provider_circuit
       SET backoff_step = ?, ready_at = ?, ready_source = ?, lease_owner = NULL, lease_until = 0,
           failure_class = ?, status = ?
       WHERE key = ?`,
      [
        step,
        readyAt,
        verdict.readySource ?? 'backoff',
        verdict.failureClass,
        verdict.status,
        row.key,
      ],
    );
  }

  /** An answer closes the incident. Writes only when there is something to close. */
  recordSuccess(key: string): boolean {
    const row = this.read(key);
    if (!row) return false;
    this.db.run('DELETE FROM provider_circuit WHERE key = ?', [key]);
    return row.state === 'open';
  }

  /** The provider was reachable: a streak of availability faults is over. An open circuit is untouched. */
  clearStreak(key: string): void {
    this.db.run("DELETE FROM provider_circuit WHERE key = ? AND state = 'closed'", [key]);
  }

  /** Gives the probe back without a verdict; `retryAt` postpones the next one. */
  releaseLease(key: string, owner: string, retryAt: number | null): void {
    this.db.run(
      `UPDATE provider_circuit
       SET lease_owner = NULL, lease_until = 0, ready_at = COALESCE(?, ready_at),
           backoff_step = backoff_step + CASE WHEN ? IS NULL THEN 0 ELSE 1 END
       WHERE key = ? AND lease_owner = ?`,
      [retryAt, retryAt, key, owner],
    );
  }

  close(): void {
    this.db.close();
  }
}

/** Opens (creating if needed) the sidecar file with owner-only permissions. */
export function openProviderCircuitStore(path: string): ProviderCircuitStore {
  const onDisk = path !== ':memory:';
  if (onDisk) {
    mkdirSync(dirname(path), { recursive: true });
    // Created 0600 before SQLite touches it: the -wal and -shm files copy the mode.
    closeSync(openSync(path, 'a', 0o600));
  }
  const db = new Database(path, { create: true });
  try {
    if (onDisk) chmodSync(path, 0o600);
    db.exec('PRAGMA busy_timeout = 3000');
    if (onDisk) db.exec('PRAGMA journal_mode = WAL');
    db.exec(SCHEMA);
    return new ProviderCircuitStore(db);
  } catch (error) {
    db.close();
    throw error;
  }
}

// ── Process-wide circuit ───────────────────────────────────────────────────

let activeStore: ProviderCircuitStore | null = null;

function store(): ProviderCircuitStore {
  activeStore ??= openProviderCircuitStore(':memory:');
  return activeStore;
}

/** Call once at startup with the sidecar path. An unusable path degrades to memory. */
export function configureProviderCircuit(sidecarPath: string): void {
  resetProviderCircuit();
  try {
    activeStore = openProviderCircuitStore(sidecarPath);
  } catch (err) {
    circuitLogger.error(
      { err },
      'Provider circuit file unusable — keeping the state in memory for this process',
    );
  }
}

/** Closes the store and forgets every circuit held in memory. For tests and reconfiguration. */
export function resetProviderCircuit(): void {
  activeStore?.close();
  activeStore = null;
}

/** Runs one storage operation, failing open: a broken sidecar must not stop the chain. */
function guarded<T>(operation: string, fallback: T, run: () => T): T {
  try {
    return run();
  } catch (err) {
    circuitLogger.warn(
      { err, operation },
      'Provider circuit storage failed — treating the provider as available',
    );
    return fallback;
  }
}

// ── Attempt lifecycle ──────────────────────────────────────────────────────

/**
 * Whether a request may use the slot now: allow, probe (holds the lease) or skip. A request needs BOTH
 * circuits (model and account) to let it through: an open circuit of either skips it, so a half-open
 * account probe is never spent on a model whose own circuit is still cooling down. A lease claimed on
 * the circuit that did not decide is handed back at once.
 */
export function admitProvider(ctx: CircuitContext): Admission {
  return guarded<Admission>('admit', { kind: 'allow' }, () => {
    const circuits = store();
    const now = providerCircuitClock.now();
    if (ctx.accountKey === ctx.key) return circuits.admit(ctx.key, now);
    const account = circuits.admit(ctx.accountKey, now);
    if (account.kind === 'skip') return account;
    const model = circuits.admit(ctx.key, now);
    if (model.kind === 'skip') {
      if (account.kind === 'probe') circuits.releaseLease(account.key, account.owner, null);
      return model;
    }
    if (account.kind === 'probe') {
      // Both are half-open: keep both leases, so whichever circuit the verdict belongs to advances its own backoff.
      return model.kind === 'probe'
        ? { ...account, companion: { key: model.key, owner: model.owner } }
        : account;
    }
    return model;
  });
}

/**
 * What admitProvider would decide, without taking a probe lease: for callers that only ask which slot
 * would run next (the agent's handoff target).
 */
export function peekProvider(ctx: CircuitContext): 'allow' | 'probe' | 'skip' {
  return guarded<'allow' | 'probe' | 'skip'>('peek', 'allow', () => {
    const now = providerCircuitClock.now();
    const verdicts = [store().peek(ctx.accountKey, now), store().peek(ctx.key, now)];
    if (verdicts.includes('skip')) return 'skip';
    return verdicts.includes('probe') ? 'probe' : 'allow';
  });
}

/** The provider answered: the incident, if any, is over. An answer proves the key as well as the model. */
export function settleAnswered(ctx: CircuitContext): void {
  guarded('answered', undefined, () => {
    let closed = false;
    for (const key of [ctx.key, ctx.accountKey]) {
      closed = store().recordSuccess(key) || closed;
    }
    if (closed) {
      circuitLogger.info(
        { provider: ctx.provider, label: ctx.label },
        'Provider circuit closed — provider answered',
      );
    }
  });
}

/**
 * The attempt failed. Returns true when the failure is one the circuit now owns (it opened, extended
 * or counted toward one).
 */
export function settleFailure(
  ctx: CircuitContext,
  admission: Admission,
  input: CircuitFailureInput,
): boolean {
  return guarded('failure', false, () => {
    const now = providerCircuitClock.now();
    const verdict = classifyCircuitFailure({ ...input, provider: ctx.provider }, now);
    if (!verdict) {
      if (!input.providerDown) store().clearStreak(ctx.key);
      settleInconclusive(admission, { pushBack: true });
      return false;
    }
    const key = verdict.scope === 'account' ? ctx.accountKey : ctx.key;
    const leases = leasesOf(admission);
    for (const lease of leases.filter((held) => held.key !== key)) {
      // A lease on the circuit this verdict does not settle goes back untouched.
      store().releaseLease(lease.key, lease.owner, null);
    }
    const lease = leases.find((held) => held.key === key)?.owner ?? null;
    const opened = store().recordFailure(key, ctx, verdict, lease, now);
    if (opened) {
      const row = store().read(key);
      circuitLogger.warn(
        {
          provider: ctx.provider,
          label: ctx.label,
          scope: verdict.scope,
          failureClass: verdict.failureClass,
          status: verdict.status,
          readyAt: row ? new Date(row.ready_at).toISOString() : null,
          readySource: row?.ready_source ?? null,
        },
        'Provider circuit opened — the slot is skipped until then',
      );
    }
    return true;
  });
}

/**
 * The provider was reached but this attempt proved nothing about its health (it streamed text and then
 * died, answered empty): a streak of availability faults is broken, a probe lease goes back.
 */
export function settleResponded(ctx: CircuitContext, admission: Admission): void {
  guarded('responded', undefined, () => {
    store().clearStreak(ctx.key);
    settleInconclusive(admission, { pushBack: true });
  });
}

/**
 * The attempt proved nothing (caller abort, a per-request rejection). A probe lease is handed back;
 * `pushBack` delays the next probe by the current backoff when the provider was actually contacted
 * and misbehaved.
 */
export function settleInconclusive(admission: Admission, options: { pushBack: boolean }): void {
  guarded('release', undefined, () => {
    for (const { key, owner } of leasesOf(admission)) {
      const row = store().read(key);
      const retryAt =
        options.pushBack && row
          ? providerCircuitClock.now() + circuitBackoffMs(row.failure_class, row.backoff_step)
          : null;
      store().releaseLease(key, owner, retryAt);
    }
  });
}
