// Offline validation of dated FX persistence, real quote timestamps and historical provider boundaries.
import { beforeEach, expect, spyOn, test } from 'bun:test';
import { database } from '../../database';
import { updateExchangeRates } from '../currency/converter';
import { ensureBankProposalFxForMonth, persistCurrentBankFx } from './proposal-fx';

beforeEach(() => {
  database.exec('DELETE FROM bank_fx_rates');
});
const now = new Date('2026-12-04T12:00:00Z');
const current = {
  result: 'success',
  base_code: 'EUR',
  time_last_update_unix: Date.parse('2026-12-03T00:02:00Z') / 1000,
  rates: { EUR: 1, USD: 1.1, RSD: 117.2 },
};
function saved() {
  return database.queryAll<{
    rate_date: string;
    currency: string;
    usd_per_unit: number;
    source: string;
  }>('SELECT * FROM bank_fx_rates ORDER BY rate_date, currency');
}
function quote(date: string, currency = 'EUR', rate = 0.9) {
  return { date, base: 'USD', quote: currency, rate, providers: [{ key: 'ECB', date, rate }] };
}

test('stores successful current quotes under provider timestamp rather than retrieval date and omits fallback currencies', () => {
  expect(persistCurrentBankFx(current, now)).toBe(3);
  expect(saved().map((row) => row.rate_date)).toEqual(['2026-12-03', '2026-12-03', '2026-12-03']);
  expect(saved().find((row) => row.currency === 'EUR')?.usd_per_unit).toBeCloseTo(1.1);
  expect(saved().find((row) => row.currency === 'RSD')?.usd_per_unit).toBeCloseTo(1.1 / 117.2);
  expect(saved().find((row) => row.currency === 'RUB')).toBeUndefined();
  expect(saved()[0]?.source).toContain('2026-12-03T00:02:00.000Z');
});

test('rejects undated, future or unsuccessful snapshots and never turns hardcoded rates into evidence', () => {
  expect(persistCurrentBankFx({ ...current, time_last_update_unix: undefined }, now)).toBe(0);
  expect(
    persistCurrentBankFx({ ...current, time_last_update_unix: now.getTime() / 1000 + 60 }, now),
  ).toBe(0);
  expect(persistCurrentBankFx({ ...current, result: 'error' }, now)).toBe(0);
  expect(saved()).toHaveLength(0);
});

test('existing startup/cron converter fetch persists the actual provider response', async () => {
  const network = spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify(current)),
  );
  try {
    await updateExchangeRates();
    expect(saved().find((row) => row.currency === 'EUR')?.usd_per_unit).toBeCloseTo(1.1);
  } finally {
    network.mockRestore();
  }
});

test('loads a bounded historical month from public quotes and reuses persisted complete coverage', async () => {
  const rows = Array.from({ length: 30 }, (_, index) =>
    quote(`2026-11-${String(index + 1).padStart(2, '0')}`),
  );
  const urls: string[] = [];
  const request = async (url: string) => {
    urls.push(url);
    return new Response(JSON.stringify(rows));
  };
  const result = await ensureBankProposalFxForMonth('2026-11', '2026-12-04', {
    fetchFn: request,
    now,
    currencies: ['EUR'],
  });
  expect(result).toMatchObject({ status: 'ready', stored: 30, missingQuotes: 0 });
  expect(new URL(urls[0] ?? '').searchParams.get('from')).toBe('2026-10-28');
  expect(new URL(urls[0] ?? '').searchParams.get('to')).toBe('2026-11-30');
  expect(new URL(urls[0] ?? '').searchParams.get('expand')).toBe('providers');
  expect(saved()[0]?.usd_per_unit).toBeCloseTo(1 / 0.9);
  expect(saved()[0]?.source).toContain('ECB');
  await ensureBankProposalFxForMonth('2026-11', '2026-12-04', {
    fetchFn: request,
    now,
    currencies: ['EUR'],
  });
  expect(urls).toHaveLength(1);
});

test('keeps prior observation dates and reports missing coverage instead of manufacturing daily quotes', async () => {
  let calls = 0;
  const request = async () => {
    calls++;
    return new Response(JSON.stringify([quote('2026-10-30')]));
  };
  const result = await ensureBankProposalFxForMonth('2026-10', '2026-12-04', {
    fetchFn: request,
    now,
    currencies: ['EUR'],
  });
  expect(result.status).toBe('partial');
  expect(result.missingQuotes).toBeGreaterThan(0);
  expect(saved().map((row) => row.rate_date)).toEqual(['2026-10-30']);
  await ensureBankProposalFxForMonth('2026-10', '2026-12-04', {
    fetchFn: request,
    now,
    currencies: ['EUR'],
  });
  expect(calls).toBe(1);
});

test('does not persist a future observation returned in a historical response', async () => {
  const result = await ensureBankProposalFxForMonth('2026-09', '2026-12-04', {
    fetchFn: async () => new Response(JSON.stringify([quote('2026-10-01')])),
    now,
    currencies: ['EUR'],
  });
  expect(result.status).toBe('unavailable');
  expect(saved()).toHaveLength(0);
});

test('reports unavailable HTTP transport without creating a fallback rate', async () => {
  const result = await ensureBankProposalFxForMonth('2026-08', '2026-12-04', {
    fetchFn: async () => new Response('unavailable', { status: 503 }),
    now,
    currencies: ['EUR'],
  });
  expect(result).toMatchObject({ status: 'unavailable', reason: 'http_503' });
  expect(saved()).toHaveLength(0);
});
