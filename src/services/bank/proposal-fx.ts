// Persists public FX observations with their actual dates; current fallbacks never become historical evidence.
import Big from 'big.js';
import { z } from 'zod';
import {
  type CurrencyCode,
  isSupportedCurrency,
  SUPPORTED_CURRENCIES,
} from '../../config/constants';
import { database } from '../../database';
import { createLogger } from '../../utils/logger';

const logger = createLogger('bank-proposal-fx');
const CURRENT_URL = 'https://open.er-api.com/v6/latest/EUR';
const HISTORY_URL = 'https://api.frankfurter.dev/v2/rates';
// Aligned with subscription-data: Friday quotes cover weekends and common holiday gaps, never a future quote.
const LOOKBACK_DAYS = 4;
const DAY = 86_400_000;
const MAX_BODY = 4_000_000;
interface Observation {
  date: string;
  currency: CurrencyCode;
  usdPerUnit: number;
  source: string;
}
export interface BankProposalFxResult {
  status: 'ready' | 'partial' | 'unavailable';
  stored: number;
  missingQuotes: number;
  reason?: string;
}
interface Options {
  fetchFn?: (url: string, init: RequestInit) => Promise<Response>;
  now?: Date;
  currencies?: readonly CurrencyCode[];
}
interface Period {
  start: string;
  end: string;
  from: string;
  to: string;
  currencies: CurrencyCode[];
}
const inFlight = new Map<string, Promise<BankProposalFxResult>>();
const nextAttempt = new Map<string, { at: number; reason?: string }>();
const currentSchema = z.object({
  result: z.literal('success'),
  base_code: z.literal('EUR'),
  time_last_update_unix: z.number().int().positive(),
  rates: z.record(z.string(), z.number().finite().positive()),
});
const historicalSchema = z
  .array(
    z.object({
      date: z.string(),
      base: z.literal('USD'),
      quote: z.string(),
      rate: z.number().finite().positive(),
      providers: z
        .array(
          z.object({
            key: z.string().max(40),
            date: z.string(),
            rate: z.number().finite().positive(),
            excluded: z.boolean().optional(),
          }),
        )
        .max(150)
        .optional(),
    }),
  )
  .max(1500);

function validDate(value: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value
  );
}
function shifted(date: string, days: number): string {
  return new Date(Date.parse(date) + days * DAY).toISOString().slice(0, 10);
}
function persist(observations: Observation[]): number {
  return database.transaction(() => {
    let stored = 0;
    for (const row of observations) {
      if (!Number.isFinite(row.usdPerUnit) || row.usdPerUnit <= 0) continue;
      // A recorded observation is immutable; a later provider revision cannot rewrite booked evidence.
      database.exec(
        `INSERT OR IGNORE INTO bank_fx_rates (rate_date, currency, usd_per_unit, source)
        VALUES (?, ?, ?, ?)`,
        row.date,
        row.currency,
        row.usdPerUnit,
        row.source,
      );
      stored += database.queryOne<{ n: number }>('SELECT changes() AS n')?.n ?? 0;
    }
    return stored;
  });
}

/** Called only with the successful raw response of the existing startup/daily rate fetch. */
export function persistCurrentBankFx(raw: unknown, now = new Date()): number {
  const result = currentSchema.safeParse(raw);
  if (!result.success) return 0;
  const data = result.data;
  const timestamp = data.time_last_update_unix * 1000;
  const usd = data.rates['USD'];
  if (timestamp > now.getTime() || !Number.isFinite(timestamp) || data.rates['EUR'] !== 1 || !usd)
    return 0;
  const quotedAt = new Date(timestamp).toISOString();
  const rows: Observation[] = [];
  for (const currency of SUPPORTED_CURRENCIES) {
    const quote = data.rates[currency];
    if (!quote) continue;
    rows.push({
      date: quotedAt.slice(0, 10),
      currency,
      usdPerUnit: new Big(usd).div(quote).toNumber(),
      source: JSON.stringify({
        provider: 'ExchangeRate-API',
        url: CURRENT_URL,
        quotedAt,
        base: 'EUR',
        baseToCurrency: quote,
        baseToUsd: usd,
      }),
    });
  }
  return persist(rows);
}

function periodFor(month: string, asOf: string, options: Options): Period | null {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || !validDate(asOf)) return null;
  const start = `${month}-01`;
  const today = (options.now ?? new Date()).toISOString().slice(0, 10);
  if (start > asOf || asOf > shifted(today, 1)) return null;
  const monthEnd = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0))
    .toISOString()
    .slice(0, 10);
  const end = monthEnd < asOf ? monthEnd : asOf;
  return {
    start,
    end,
    from: shifted(start, -LOOKBACK_DAYS),
    to: end < today ? end : today,
    currencies: [...new Set(options.currencies ?? SUPPORTED_CURRENCIES)]
      .filter(isSupportedCurrency)
      .sort(),
  };
}

function missingCoverage(period: Period): number {
  const rows = database.queryAll<{ date: string; currency: string }>(
    `
    SELECT rate_date AS date, currency FROM bank_fx_rates
    WHERE rate_date >= ? AND rate_date <= ? AND usd_per_unit > 0 AND trim(source) != ''
  `,
    period.from,
    period.to,
  );
  let missing = 0;
  for (let date = period.start; date <= period.end; date = shifted(date, 1)) {
    const earliest = shifted(date, -LOOKBACK_DAYS);
    for (const currency of period.currencies) {
      if (currency === 'USD') continue;
      if (
        !rows.some((row) => row.currency === currency && row.date <= date && row.date >= earliest)
      )
        missing++;
    }
  }
  return missing;
}

function report(period: Period, stored: number, reason?: string): BankProposalFxResult {
  const missingQuotes = missingCoverage(period);
  const existing =
    database.queryOne<{ n: number }>(
      'SELECT COUNT(*) AS n FROM bank_fx_rates WHERE rate_date >= ? AND rate_date <= ?',
      period.from,
      period.to,
    )?.n ?? 0;
  return {
    status: missingQuotes === 0 ? 'ready' : existing > 0 ? 'partial' : 'unavailable',
    stored,
    missingQuotes,
    ...(reason ? { reason } : {}),
  };
}

async function load(period: Period, url: string, options: Options): Promise<BankProposalFxResult> {
  let stored = 0;
  let reason: string | undefined;
  try {
    const response = await (options.fetchFn ?? fetch)(url, {
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) reason = `http_${response.status}`;
    else if (Number(response.headers.get('content-length') ?? 0) > MAX_BODY)
      reason = 'response_too_large';
    else {
      const text = await response.text();
      if (text.length > MAX_BODY) reason = 'response_too_large';
      else {
        const parsed = historicalSchema.safeParse(JSON.parse(text));
        if (!parsed.success) reason = 'invalid_response';
        else {
          const rows: Observation[] = [];
          for (const row of parsed.data) {
            if (
              !validDate(row.date) ||
              row.date < period.from ||
              row.date > period.to ||
              !isSupportedCurrency(row.quote) ||
              !period.currencies.includes(row.quote) ||
              row.providers?.some((source) => !validDate(source.date) || source.date > row.date)
            )
              continue;
            rows.push({
              date: row.date,
              currency: row.quote,
              usdPerUnit: new Big(1).div(row.rate).toNumber(),
              source: JSON.stringify({
                provider: 'Frankfurter v2 reference blend',
                url: HISTORY_URL,
                date: row.date,
                base: row.base,
                quote: row.quote,
                rate: row.rate,
                providers: row.providers ?? [],
              }),
            });
          }
          stored = persist(rows);
          if (rows.length === 0) reason = 'no_dated_quotes';
        }
      }
    }
  } catch {
    reason = 'fetch_failed';
  }
  const result = report(period, stored, reason);
  nextAttempt.set(url, {
    at: (options.now ?? new Date()).getTime() + (reason ? 10 * 60_000 : 6 * 60 * 60_000),
    ...(reason ? { reason } : {}),
  });
  if (reason)
    logger.warn(
      { reason },
      'Dated bank FX quotes unavailable; unresolved conversions remain visible',
    );
  return result;
}

/** Load one month plus the four-day prior window; network sees public dates/currencies only. */
export async function ensureBankProposalFxForMonth(
  month: string,
  asOf: string,
  options: Options = {},
): Promise<BankProposalFxResult> {
  const period = periodFor(month, asOf, options);
  if (!period)
    return { status: 'unavailable', stored: 0, missingQuotes: 0, reason: 'invalid_period' };
  if (missingCoverage(period) === 0) return { status: 'ready', stored: 0, missingQuotes: 0 };
  const url = new URL(HISTORY_URL);
  url.search = new URLSearchParams({
    from: period.from,
    to: period.to,
    base: 'USD',
    quotes: period.currencies.filter((currency) => currency !== 'USD').join(','),
    expand: 'providers',
  }).toString();
  const key = url.href;
  const pending = inFlight.get(key);
  if (pending) return pending;
  const retry = nextAttempt.get(key);
  if (retry && retry.at > (options.now ?? new Date()).getTime())
    return report(period, 0, retry.reason);
  const run = load(period, key, options);
  inFlight.set(key, run);
  try {
    return await run;
  } finally {
    if (inFlight.get(key) === run) inFlight.delete(key);
  }
}
