// Tests for the durable provider circuit: what a quota/limit answer says about WHEN the provider
// recovers (z.ai's real 429/1310 text included), which scope it opens, the half-open lease, and
// that an open circuit survives a restart because it lives in a sidecar SQLite file.

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMockLogger } from '../../test-utils/mocks/logger';

const logMock = createMockLogger();

mock.module('../../utils/logger', () => ({
  createLogger: () => logMock,
  logger: logMock,
}));

const {
  CIRCUIT_LEASE_MS,
  TRANSIENT_OPEN_THRESHOLD,
  admitProvider,
  circuitBackoffMs,
  classifyCircuitFailure,
  configureProviderCircuit,
  openProviderCircuitStore,
  parseStatedResetMs,
  peekProvider,
  providerCircuitClock,
  providerCircuitKey,
  resetProviderCircuit,
  settleAnswered,
  settleFailure,
  settleInconclusive,
  settleResponded,
} = await import('./provider-circuit');

/** The body z.ai really answered on 2026-10-23/24 (HTTP 429, code 1310, no Retry-After header). */
const ZAI_1310 = 'Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-10-26 05:58:34';
/** z.ai quotes its stamps in Beijing time: 2026-10-26 05:58:34 +08:00 = 2026-10-25 21:58:34 UTC. */
const ZAI_1310_RESET_AT = Date.parse('2026-10-25T21:58:34Z');
/** When the failing request in production ran (the response's `date` header). */
const NOW = Date.parse('2026-10-23T20:04:11Z');
const DAY_MS = 24 * 60 * 60_000;

let clock = NOW;
const realNow = providerCircuitClock.now;
beforeEach(() => {
  clock = NOW;
  providerCircuitClock.now = () => clock;
  resetProviderCircuit();
  logMock.warn.mockClear();
  logMock.error.mockClear();
});
afterEach(() => {
  providerCircuitClock.now = realNow;
  resetProviderCircuit();
});

const ctxFor = (model: string, provider: 'zai' | 'claude' | 'hf' = 'zai') => ({
  provider,
  key: providerCircuitKey(provider, `https://api.example/v1#${model}`, 'secret-key'),
  accountKey: providerCircuitKey(provider, 'https://api.example/v1', 'secret-key'),
  label: `${provider} (${model})`,
});

describe('classifyCircuitFailure', () => {
  it('reads the real z.ai 1310 reset as Beijing time (UTC+8), not UTC', () => {
    const verdict = classifyCircuitFailure(
      {
        provider: 'zai',
        status: 429,
        code: '1310',
        message: `429 ${ZAI_1310}`,
        providerDown: false,
      },
      NOW,
    );
    expect(verdict).toMatchObject({ failureClass: 'quota_exhausted', status: 429, scope: 'model' });
    expect(verdict?.retryAtMs).toBe(ZAI_1310_RESET_AT);
    // Reading it as UTC would reopen the provider 8 hours before its quota is back.
    expect(verdict?.retryAtMs).not.toBe(Date.parse('2026-10-26T05:58:34Z'));
  });

  it('honors a reset that names its zone, for every provider', () => {
    for (const stamp of ['2026-10-26T05:58:34Z', '2026-10-26 07:58:34+02:00']) {
      const verdict = classifyCircuitFailure(
        {
          provider: 'claude',
          status: 429,
          message: `quota exhausted, resets at ${stamp}`,
          providerDown: false,
        },
        NOW,
      );
      expect(verdict?.retryAtMs).toBe(Date.parse('2026-10-26T05:58:34Z'));
    }
  });

  it('ignores a zone-less stamp from a provider whose zone is unknown (backoff instead)', () => {
    const verdict = classifyCircuitFailure(
      { provider: 'claude', status: 429, message: ZAI_1310, providerDown: false },
      NOW,
    );
    expect(verdict?.failureClass).toBe('quota_exhausted');
    expect(verdict?.retryAtMs).toBeNull();
  });

  it('prefers Retry-After over a stated reset, in seconds and as an HTTP date', () => {
    const seconds = classifyCircuitFailure(
      {
        provider: 'zai',
        status: 429,
        message: ZAI_1310,
        headers: { 'retry-after': '120' },
        providerDown: false,
      },
      NOW,
    );
    expect(seconds?.retryAtMs).toBe(NOW + 120_000);
    const date = classifyCircuitFailure(
      {
        provider: 'claude',
        status: 429,
        message: 'rate limited',
        headers: new Headers({ 'retry-after': new Date(NOW + 90_000).toUTCString() }),
        providerDown: false,
      },
      NOW,
    );
    expect(date?.retryAtMs).toBe(Math.floor((NOW + 90_000) / 1000) * 1000);
  });

  it('drops a reset in the past and caps one that is absurdly far away', () => {
    const past = classifyCircuitFailure(
      {
        provider: 'zai',
        status: 429,
        message: 'Your limit will reset at 2026-10-20 05:58:34',
        providerDown: false,
      },
      NOW,
    );
    expect(past?.retryAtMs).toBeNull();
    const far = classifyCircuitFailure(
      {
        provider: 'zai',
        status: 429,
        message: 'Your limit will reset at 2031-01-01 00:00:00',
        providerDown: false,
      },
      NOW,
    );
    expect(far?.retryAtMs).toBe(NOW + 32 * DAY_MS);
  });

  it('402 is a spent key: account scope, with or without a stated reset', () => {
    expect(
      classifyCircuitFailure(
        { provider: 'hf', status: 402, message: 'no remaining credits', providerDown: false },
        NOW,
      ),
    ).toMatchObject({
      failureClass: 'quota_exhausted',
      status: 402,
      scope: 'account',
      retryAtMs: null,
    });
  });

  it('401 and a non-moderation 403 are a rejected key; a moderation 403 says nothing about it', () => {
    for (const status of [401, 403]) {
      expect(
        classifyCircuitFailure(
          { provider: 'claude', status, message: 'invalid x-api-key', providerDown: false },
          NOW,
        ),
      ).toMatchObject({ failureClass: 'auth_failed', scope: 'account' });
    }
    expect(
      classifyCircuitFailure(
        { provider: 'claude', status: 403, message: 'input was flagged', providerDown: false },
        NOW,
      ),
    ).toBeNull();
  });

  it('z.ai 429 for a spent balance or an expired plan (no reset quoted) is account-wide', () => {
    for (const message of [
      'Insufficient balance or no resource package. Please recharge.',
      'Your package has expired',
    ]) {
      expect(
        classifyCircuitFailure(
          { provider: 'zai', status: 429, code: '1113', message, providerDown: false },
          NOW,
        ),
      ).toMatchObject({ failureClass: 'quota_exhausted', scope: 'account' });
    }
  });

  it('z.ai rate-limit / overload 429s (1302, 1305) are not a quota: no circuit', () => {
    for (const [code, message] of [
      ['1302', 'Rate limit reached for requests'],
      ['1305', 'The service may be temporarily overloaded, please try again later'],
    ] as const) {
      expect(
        classifyCircuitFailure(
          { provider: 'zai', status: 429, code, message, providerDown: false },
          NOW,
        ),
      ).toBeNull();
    }
  });

  it('a request-size 429 is about the request, not the account', () => {
    expect(
      classifyCircuitFailure(
        {
          provider: 'claude',
          status: 429,
          message: 'request too large for this model',
          providerDown: false,
        },
        NOW,
      ),
    ).toBeNull();
  });

  it('error text alone (no status) never opens a quota circuit — a user could echo it', () => {
    expect(
      classifyCircuitFailure(
        { provider: 'zai', status: undefined, message: ZAI_1310, providerDown: false },
        NOW,
      ),
    ).toBeNull();
  });

  it('an unreachable or erroring provider is an availability fault', () => {
    expect(
      classifyCircuitFailure(
        { provider: 'zai', status: undefined, message: 'Connection error.', providerDown: true },
        NOW,
      ),
    ).toMatchObject({ failureClass: 'unavailable', status: null, scope: 'model', retryAtMs: null });
  });

  it('a plain 400 is nothing', () => {
    expect(
      classifyCircuitFailure(
        { provider: 'zai', status: 400, message: 'bad request', providerDown: false },
        NOW,
      ),
    ).toBeNull();
  });
});

describe('a plain 429 (no stated reset, no quota wording) — issue #205', () => {
  it('is a short rate-limit bench, not the quota backoff', () => {
    const verdict = classifyCircuitFailure(
      { provider: 'claude', status: 429, message: 'Too many requests', providerDown: false },
      NOW,
    );
    expect(verdict).toMatchObject({
      failureClass: 'rate_limited',
      retryAtMs: null,
      scope: 'model',
    });
    expect(circuitBackoffMs('rate_limited', 0)).toBe(15_000);
    expect(circuitBackoffMs('rate_limited', 40)).toBe(5 * 60_000);
  });

  it('the last live provider is back within seconds after one transient 429', () => {
    const claudeKey = providerCircuitKey('claude', 'https://api.example/v1', 'secret-key');
    const claude = {
      provider: 'claude' as const,
      key: claudeKey,
      accountKey: claudeKey,
      label: 'claude',
    };
    settleFailure(claude, admitProvider(claude), {
      status: 429,
      message: 'Too many requests',
      providerDown: false,
    });
    expect(admitProvider(claude).kind).toBe('skip');
    clock = NOW + 15_000;
    expect(admitProvider(claude).kind).toBe('probe');
  });

  it('honors Retry-After on it', () => {
    const verdict = classifyCircuitFailure(
      {
        provider: 'claude',
        status: 429,
        message: 'Too many requests',
        headers: { 'retry-after': '120' },
        providerDown: false,
      },
      NOW,
    );
    expect(verdict).toMatchObject({ failureClass: 'rate_limited', retryAtMs: NOW + 120_000 });
  });

  it.each([
    'You exceeded your current quota',
    'Usage limit reached for 5 hours',
    'Insufficient balance or no resource package. Please recharge.',
    'Your credit balance is too low',
  ])('a 429 worded as a spent quota ("%s") keeps the quota backoff', (message) => {
    expect(
      classifyCircuitFailure(
        { provider: 'claude', status: 429, message, providerDown: false },
        NOW,
      ),
    ).toMatchObject({ failureClass: 'quota_exhausted' });
  });
});

describe('parseStatedResetMs: the shapes of a stated reset', () => {
  const AT = Date.parse('2026-10-26T05:58:34Z');
  const AT_BEIJING = Date.parse('2026-10-25T21:58:34Z');

  it('z.ai 1310/1308: zone-less "reset at YYYY-MM-DD HH:MM:SS" is Beijing time', () => {
    expect(parseStatedResetMs(`429 ${ZAI_1310}`, 'zai')).toBe(AT_BEIJING);
  });

  it('z.ai 1316-1321: "Resets at …" after a sentence, zone-less, is Beijing time too', () => {
    expect(
      parseStatedResetMs(
        'Usage limit reached for the past 5 hours. Insufficient balance for extra usage. Resets at 2026-10-26 05:58:34.',
        'zai',
      ),
    ).toBe(AT_BEIJING);
  });

  it('an ISO stamp with Z or an offset means what it says, for any provider', () => {
    expect(parseStatedResetMs('quota exhausted, resets at 2026-10-26T05:58:34Z', 'claude')).toBe(
      AT,
    );
    expect(parseStatedResetMs('reset at 2026-10-26 07:58:34+02:00', 'hf')).toBe(AT);
    expect(parseStatedResetMs('reset at 2026-10-26 07:58:34+0200', 'hf')).toBe(AT);
    expect(parseStatedResetMs('will reset at 2026-10-26T05:58:34.250Z', 'zai')).toBe(AT + 250);
    // A named zone beats the provider's own.
    expect(parseStatedResetMs('reset at 2026-10-26T05:58:34Z', 'zai')).toBe(AT);
  });

  it('a stamp without seconds is read at :00', () => {
    expect(parseStatedResetMs('reset at 2026-10-26 05:58', 'zai')).toBe(AT_BEIJING - 34_000);
  });

  it('a zone-less stamp of a provider whose zone is unknown, a date alone and non-dates are null', () => {
    expect(parseStatedResetMs(ZAI_1310, 'claude')).toBeNull();
    expect(parseStatedResetMs('reset at 2026-10-26', 'zai')).toBeNull();
    expect(parseStatedResetMs('your limit resets tomorrow', 'zai')).toBeNull();
    expect(parseStatedResetMs('reset at 2026-13-45 99:99:99', 'zai')).toBeNull();
  });
});

describe('providerCircuitKey', () => {
  it('names the account without containing the credential or the endpoint', () => {
    const key = providerCircuitKey('zai', 'https://api.example/v1', 'sk-very-secret');
    expect(key.startsWith('zai:')).toBe(true);
    expect(key).not.toContain('sk-very-secret');
    expect(key).not.toContain('example');
  });

  it('a rotated key, another endpoint or another model is a different circuit', () => {
    const base = providerCircuitKey('zai', 'https://api.example/v1#glm-5.1', 'a');
    expect(providerCircuitKey('zai', 'https://api.example/v1#glm-5.1', 'b')).not.toBe(base);
    expect(providerCircuitKey('zai', 'https://other/v1#glm-5.1', 'a')).not.toBe(base);
    expect(providerCircuitKey('zai', 'https://api.example/v1#glm-4.7-flash', 'a')).not.toBe(base);
  });
});

describe('the circuit around one z.ai quota answer', () => {
  const zai1310 = {
    status: 429,
    code: '1310',
    message: `429 ${ZAI_1310}`,
    providerDown: false,
  };

  it('skips the model until the stated reset — no request, no probe — and probes once after it', () => {
    const premium = ctxFor('glm-5.1');
    const admission = admitProvider(premium);
    expect(admission.kind).toBe('allow');
    expect(settleFailure(premium, admission, zai1310)).toBe(true);

    for (const at of [NOW, NOW + 3_600_000, ZAI_1310_RESET_AT - 1_000]) {
      clock = at;
      const skipped = admitProvider(premium);
      expect(skipped).toMatchObject({ kind: 'skip', status: 429, failureClass: 'quota_exhausted' });
      expect(peekProvider(premium)).toBe('skip');
    }

    clock = ZAI_1310_RESET_AT;
    expect(peekProvider(premium)).toBe('probe');
    const probe = admitProvider(premium);
    expect(probe.kind).toBe('probe');
    // The probe is a lease: a second caller in the same instant is skipped, not sent out as well.
    expect(admitProvider(premium).kind).toBe('skip');
    expect(peekProvider(premium)).toBe('skip');
  });

  it('a probe that answers closes the circuit; one that is refused again stays open to the new reset', () => {
    const premium = ctxFor('glm-5.1');
    settleFailure(premium, admitProvider(premium), zai1310);

    clock = ZAI_1310_RESET_AT + 1_000;
    const failedProbe = admitProvider(premium);
    expect(failedProbe.kind).toBe('probe');
    const nextReset = '2026-11-02 05:58:34';
    settleFailure(premium, failedProbe, {
      ...zai1310,
      message: `429 Weekly/Monthly Limit Exhausted. Your limit will reset at ${nextReset}`,
    });
    expect(admitProvider(premium)).toMatchObject({ kind: 'skip' });
    clock = Date.parse('2026-11-01T21:58:33Z');
    expect(admitProvider(premium).kind).toBe('skip');
    clock = Date.parse('2026-11-01T21:58:34Z');
    const probe = admitProvider(premium);
    expect(probe.kind).toBe('probe');
    settleAnswered(premium);
    expect(admitProvider(premium).kind).toBe('allow');
  });

  it('quota on the premium model leaves the flash model of the same account open for traffic', () => {
    const premium = ctxFor('glm-5.1');
    const flash = ctxFor('glm-4.7-flash');
    settleFailure(premium, admitProvider(premium), zai1310);
    expect(admitProvider(premium).kind).toBe('skip');
    expect(admitProvider(flash).kind).toBe('allow');
  });

  it('a spent key (402) silences every model of the account at once', () => {
    const premium = ctxFor('glm-5.1', 'hf');
    const flash = ctxFor('glm-4.7-flash', 'hf');
    settleFailure(premium, admitProvider(premium), {
      status: 402,
      message: 'no remaining credits',
      providerDown: false,
    });
    expect(admitProvider(flash)).toMatchObject({ kind: 'skip', status: 402 });
    expect(admitProvider(premium).kind).toBe('skip');
  });

  it('without a stated reset the quota backs off, doubling per refused probe up to the cap', () => {
    const hf = ctxFor('m', 'hf');
    const body = { status: 402, message: 'no remaining credits', providerDown: false };
    settleFailure(hf, admitProvider(hf), body);
    clock = NOW + circuitBackoffMs('quota_exhausted', 0);
    const probe = admitProvider(hf);
    expect(probe.kind).toBe('probe');
    settleFailure(hf, probe, body);
    clock += circuitBackoffMs('quota_exhausted', 1) - 1;
    expect(admitProvider(hf).kind).toBe('skip');
    clock += 1;
    expect(admitProvider(hf).kind).toBe('probe');
    expect(circuitBackoffMs('quota_exhausted', 40)).toBe(6 * 60 * 60_000);
  });

  it('a provider whose models share one limit (key = accountKey) is one circuit with one probe', () => {
    const accountKey = providerCircuitKey('claude', 'https://api.example/v1', 'secret-key');
    const claude = {
      provider: 'claude' as const,
      key: accountKey,
      accountKey,
      label: 'claude (sonnet)',
    };
    settleFailure(claude, admitProvider(claude), {
      status: 429,
      message: 'rate limited',
      headers: { 'retry-after': '60' },
      providerDown: false,
    });
    expect(admitProvider(claude).kind).toBe('skip');
    clock = NOW + 60_000;
    expect(admitProvider(claude).kind).toBe('probe');
    expect(admitProvider(claude).kind).toBe('skip');
  });

  it('a crashed probe holder loses its lease after CIRCUIT_LEASE_MS', () => {
    const premium = ctxFor('glm-5.1');
    settleFailure(premium, admitProvider(premium), zai1310);
    clock = ZAI_1310_RESET_AT;
    expect(admitProvider(premium).kind).toBe('probe');
    clock += CIRCUIT_LEASE_MS - 1;
    expect(admitProvider(premium).kind).toBe('skip');
    clock += 1;
    expect(admitProvider(premium).kind).toBe('probe');
  });

  it('a probe handed back without a verdict (caller abort) can be taken again at once', () => {
    const premium = ctxFor('glm-5.1');
    settleFailure(premium, admitProvider(premium), zai1310);
    clock = ZAI_1310_RESET_AT;
    const probe = admitProvider(premium);
    settleInconclusive(probe, { pushBack: false });
    expect(admitProvider(premium).kind).toBe('probe');
  });

  it('a failure that was already in flight when the circuit opened does not move the incident', () => {
    const premium = ctxFor('glm-5.1');
    const first = admitProvider(premium);
    const second = admitProvider(premium); // two concurrent requests, both allowed
    settleFailure(premium, first, zai1310);
    clock = NOW + 5_000;
    settleFailure(premium, second, {
      ...zai1310,
      message: '429 Your limit will reset at 2031-01-01 00:00:00',
    });
    clock = ZAI_1310_RESET_AT - 1;
    expect(admitProvider(premium).kind).toBe('skip');
    clock = ZAI_1310_RESET_AT;
    expect(admitProvider(premium).kind).toBe('probe');
  });

  it('opens an availability circuit only after a streak, and an answer clears the streak', () => {
    const zai = ctxFor('glm-5.1');
    const down = { status: undefined, message: 'Connection error.', providerDown: true };
    for (let i = 0; i < TRANSIENT_OPEN_THRESHOLD - 1; i++) {
      settleFailure(zai, admitProvider(zai), down);
      expect(admitProvider(zai).kind).toBe('allow');
    }
    settleAnswered(zai);
    for (let i = 0; i < TRANSIENT_OPEN_THRESHOLD - 1; i++) {
      settleFailure(zai, admitProvider(zai), down);
    }
    expect(admitProvider(zai).kind).toBe('allow');
    settleFailure(zai, admitProvider(zai), down);
    expect(admitProvider(zai)).toMatchObject({ kind: 'skip', failureClass: 'unavailable' });
  });

  it('a failure the circuit has no verdict for hands the probe back, pushed out by the backoff', () => {
    const premium = ctxFor('glm-5.1');
    settleFailure(premium, admitProvider(premium), zai1310);
    clock = ZAI_1310_RESET_AT;
    const probe = admitProvider(premium);
    const owned = settleFailure(premium, probe, {
      status: 400,
      message: 'bad request',
      providerDown: false,
    });
    expect(owned).toBe(false);
    expect(admitProvider(premium).kind).toBe('skip');
    clock += circuitBackoffMs('quota_exhausted', 0);
    expect(admitProvider(premium).kind).toBe('probe');
  });

  it('a probe that meets a connection error keeps the quota class and backs off further', () => {
    const premium = ctxFor('glm-5.1');
    settleFailure(premium, admitProvider(premium), zai1310);
    clock = ZAI_1310_RESET_AT;
    settleFailure(premium, admitProvider(premium), {
      status: undefined,
      message: 'Connection error.',
      providerDown: true,
    });
    expect(admitProvider(premium)).toMatchObject({ kind: 'skip', failureClass: 'quota_exhausted' });
    clock += circuitBackoffMs('quota_exhausted', 1) - 1;
    expect(admitProvider(premium).kind).toBe('skip');
    clock += 1;
    expect(admitProvider(premium).kind).toBe('probe');
  });

  it('connection errors a day apart do not add up to a circuit', () => {
    const zai = ctxFor('glm-5.1');
    const down = { status: undefined, message: 'Connection error.', providerDown: true };
    for (let i = 0; i < TRANSIENT_OPEN_THRESHOLD + 1; i++) {
      settleFailure(zai, admitProvider(zai), down);
      clock += 24 * 60 * 60_000;
    }
    expect(admitProvider(zai).kind).toBe('allow');
  });

  it('a probe that keeps failing without a verdict is retried at a growing interval', () => {
    const premium = ctxFor('glm-5.1');
    settleFailure(premium, admitProvider(premium), zai1310);
    clock = ZAI_1310_RESET_AT;
    const refused = { status: 400, message: 'bad request', providerDown: false };
    settleFailure(premium, admitProvider(premium), refused);
    clock += circuitBackoffMs('quota_exhausted', 0);
    settleFailure(premium, admitProvider(premium), refused);
    clock += circuitBackoffMs('quota_exhausted', 1) - 1;
    expect(admitProvider(premium).kind).toBe('skip');
    clock += 1;
    expect(admitProvider(premium).kind).toBe('probe');
  });

  it('an answer that is not a verdict breaks an availability streak (settleResponded)', () => {
    const zai = ctxFor('glm-5.1');
    const down = { status: undefined, message: 'Connection error.', providerDown: true };
    for (let i = 0; i < TRANSIENT_OPEN_THRESHOLD - 1; i++) {
      settleFailure(zai, admitProvider(zai), down);
    }
    settleResponded(zai, admitProvider(zai));
    settleFailure(zai, admitProvider(zai), down);
    expect(admitProvider(zai).kind).toBe('allow');
  });

  describe('a model circuit under an account circuit', () => {
    const premium = ctxFor('glm-5.1');
    const flash = ctxFor('glm-4.7-flash');
    const rateLimit = {
      status: 429,
      message: 'rate limited',
      headers: { 'retry-after': '3600' },
      providerDown: false,
    };
    const spentKey = { status: 402, message: 'no remaining credits', providerDown: false };

    it('an account probe is handed back when the model circuit still skips', () => {
      settleFailure(premium, admitProvider(premium), rateLimit); // model circuit, one hour
      settleFailure(flash, admitProvider(flash), spentKey); // account circuit, 5 minutes
      clock = NOW + circuitBackoffMs('quota_exhausted', 0);
      expect(admitProvider(premium).kind).toBe('skip'); // its own circuit decides
      expect(admitProvider(flash).kind).toBe('probe'); // the account lease was not kept
    });

    it('a request that probes both circuits settles each by the scope of the verdict', () => {
      settleFailure(premium, admitProvider(premium), {
        ...rateLimit,
        headers: { 'retry-after': '300' },
      });
      settleFailure(flash, admitProvider(flash), spentKey);
      clock = NOW + 300_000;
      const both = admitProvider(premium);
      expect(both).toMatchObject({ kind: 'probe', companion: expect.any(Object) });
      // A model-scope refusal moves the model circuit; the account lease goes back at once.
      settleFailure(premium, both, { ...rateLimit, headers: { 'retry-after': '600' } });
      expect(admitProvider(premium).kind).toBe('skip');
      expect(admitProvider(flash).kind).toBe('probe');
      // Closing the account circuit on an answer leaves the model circuit alone.
      settleAnswered(flash);
      expect(admitProvider(flash).kind).toBe('allow');
      expect(admitProvider(premium).kind).toBe('skip');
    });

    it('a rejected key (401) met on a model moves the account backoff', () => {
      settleFailure(flash, admitProvider(flash), spentKey);
      clock = NOW + circuitBackoffMs('quota_exhausted', 0);
      const probe = admitProvider(premium);
      expect(probe.kind).toBe('probe');
      settleFailure(premium, probe, { status: 401, message: 'invalid key', providerDown: false });
      expect(admitProvider(flash)).toMatchObject({ kind: 'skip', failureClass: 'auth_failed' });
      clock += circuitBackoffMs('auth_failed', 1) - 1;
      expect(admitProvider(flash).kind).toBe('skip');
      clock += 1;
      expect(admitProvider(flash).kind).toBe('probe');
    });
  });

  it('two store handles on one file (two processes) hand out exactly one probe', () => {
    const dir = mkdtempSync(join(tmpdir(), 'provider-circuit-lease-'));
    try {
      const path = join(dir, 'state.sqlite');
      const first = openProviderCircuitStore(path);
      const second = openProviderCircuitStore(path);
      const ctx = ctxFor('glm-5.1');
      first.recordFailure(
        ctx.key,
        ctx,
        {
          failureClass: 'quota_exhausted',
          status: 429,
          retryAtMs: NOW + 1_000,
          readySource: 'stated_reset',
          scope: 'model',
        },
        null,
        NOW,
      );
      expect(second.admit(ctx.key, NOW + 500).kind).toBe('skip');
      const kinds = [
        first.admit(ctx.key, NOW + 1_000).kind,
        second.admit(ctx.key, NOW + 1_000).kind,
      ];
      expect(kinds.sort()).toEqual(['probe', 'skip']);
      first.close();
      second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('restart survival', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'provider-circuit-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('an open circuit is still open in a fresh process reading the same sidecar file', () => {
    const databasePath = join(dir, 'expenses.db');
    configureProviderCircuit(`${databasePath}.provider-state.sqlite`);
    const premium = ctxFor('glm-5.1');
    settleFailure(premium, admitProvider(premium), {
      status: 429,
      code: '1310',
      message: `429 ${ZAI_1310}`,
      providerDown: false,
    });

    // "Restart": drop every in-memory handle, then open the file again from scratch.
    resetProviderCircuit();
    configureProviderCircuit(`${databasePath}.provider-state.sqlite`);
    clock = NOW + 12 * 60 * 60_000;
    expect(admitProvider(premium).kind).toBe('skip');

    const inspector = openProviderCircuitStore(`${databasePath}.provider-state.sqlite`);
    const row = inspector.read(premium.key);
    expect(row).toMatchObject({
      state: 'open',
      failure_class: 'quota_exhausted',
      status: 429,
      ready_at: ZAI_1310_RESET_AT,
      ready_source: 'stated_reset',
    });
    inspector.close();

    clock = ZAI_1310_RESET_AT;
    expect(admitProvider(premium).kind).toBe('probe');
  });

  it('the sidecar is owner-only and holds no credential, endpoint or error body', () => {
    const path = join(dir, 'expenses.db.provider-state.sqlite');
    configureProviderCircuit(path);
    const premium = ctxFor('glm-5.1');
    settleFailure(premium, admitProvider(premium), {
      status: 429,
      code: '1310',
      message: `429 ${ZAI_1310}`,
      providerDown: false,
    });
    expect(existsSync(path)).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const store = openProviderCircuitStore(path);
    expect(JSON.stringify(store.read(premium.key))).not.toMatch(
      /secret-key|api\.example|Exhausted/,
    );
    store.close();
  });

  it('an unusable sidecar path degrades to memory instead of throwing', () => {
    expect(() => configureProviderCircuit(join(dir, 'file', 'x', '\0bad'))).not.toThrow();
    const premium = ctxFor('glm-5.1');
    expect(admitProvider(premium).kind).toBe('allow');
    expect(logMock.error).toHaveBeenCalled();
  });
});
