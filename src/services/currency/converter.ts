/** Currency converter — converts amounts between currencies using hardcoded EUR-based exchange rates */
import Big from 'big.js';
import {
  BASE_CURRENCY,
  type CurrencyCode,
  getCurrencyPrecision,
  getCurrencySymbol,
  SUPPORTED_CURRENCIES,
} from '../../config/constants';
import { createLogger } from '../../utils/logger.ts';
import { persistCurrentBankFx } from '../bank/proposal-fx';

const logger = createLogger('converter');

/**
 * Fallback exchange rates (to EUR), stored as strings for exact decimal representation.
 * Used when API is unavailable. Numbers derived from this via parseFloat.
 */
const FALLBACK_RATES_STR: Record<CurrencyCode, string> = {
  EUR: '1',
  USD: '0.93', // 1 USD = 0.93 EUR
  RUB: '0.0093', // 1 RUB = 0.0093 EUR (approx 108 RUB = 1 EUR)
  RSD: '0.0086', // 1 RSD = 0.0086 EUR (approx 117 RSD = 1 EUR)
  GBP: '1.18', // 1 GBP = 1.18 EUR
  BYN: '0.28', // 1 BYN = 0.28 EUR (approx 3.5 BYN = 1 EUR)
  CHF: '1.05', // 1 CHF = 1.05 EUR
  JPY: '0.0062', // 1 JPY = 0.0062 EUR (approx 161 JPY = 1 EUR)
  CNY: '0.13', // 1 CNY = 0.13 EUR (approx 7.7 CNY = 1 EUR)
  INR: '0.011', // 1 INR = 0.011 EUR (approx 90 INR = 1 EUR)
  LKR: '0.0028', // 1 LKR = 0.0028 EUR (approx 360 LKR = 1 EUR)
  AED: '0.25', // 1 AED = 0.25 EUR (approx 4 AED = 1 EUR)
  // Offline fallback snapshot: open.er-api.com/v6/latest/EUR, 2026-11-10 00:02:31 UTC.
  GEL: '0.34475340478462563', // 1 EUR = 2.900624 GEL
  OMR: '2.3211011303762503', // 1 EUR = 0.43083 OMR
  THB: '0.02667649713370375', // 1 EUR = 37.486181 THB
  MYR: '0.21989200224201885', // 1 EUR = 4.547687 MYR
  KHR: '0.000221004757402775', // 1 EUR = 4524.789474 KHR
  TRY: '0.017772842456903522', // 1 EUR = 56.26562 TRY
  EGP: '0.018', // 1 EGP = 0.018 EUR (approx 55.5 EGP = 1 EUR)
};

const FALLBACK_RATES: Record<CurrencyCode, number> = Object.fromEntries(
  Object.entries(FALLBACK_RATES_STR).map(([k, v]) => [k, parseFloat(v)]),
) as Record<CurrencyCode, number>;

/**
 * Fallback rates for currencies used by bank plugins but not in SUPPORTED_CURRENCIES.
 * These are approximate values for when the API is unavailable.
 */
const BANK_FALLBACK_RATES: Record<string, number> = {
  KZT: 1 / 514, // Kazakh Tenge
  AMD: 1 / 408, // Armenian Dram
  UAH: 1 / 44, // Ukrainian Hryvnia
  UZS: 1 / 13500, // Uzbek Som
  AZN: 1 / 1.84, // Azerbaijani Manat
  ILS: 1 / 3.96, // Israeli Shekel
  PLN: 1 / 4.28, // Polish Zloty
  CZK: 1 / 25.2, // Czech Koruna
  HUF: 1 / 400, // Hungarian Forint
  RON: 1 / 4.97, // Romanian Leu
  BGN: 1 / 1.96, // Bulgarian Lev
  HRK: 1 / 7.53, // Croatian Kuna
  MKD: 1 / 61.5, // Macedonian Denar
  BAM: 1 / 1.96, // Bosnian Mark
  RSD: 1 / 117, // Serbian Dinar (duplicate of SUPPORTED, kept for lookup convenience)
};

/**
 * Currencies to cache from the API. Starts with SUPPORTED_CURRENCIES.
 * Grows lazily — when convertAnyToEUR encounters a new code it registers it here
 * so the next scheduled fetch will include it.
 */
const knownCurrencies: Set<string> = new Set(SUPPORTED_CURRENCIES);

/**
 * Cache for API exchange rates
 */
let cachedRates: Record<CurrencyCode, number> | null = null;
// Rates for knownCurrencies fetched from API — used by convertAnyToEUR
let cachedAllRates: Record<string, number> | null = null;
// String-precision rates derived from API response via Big.js division (used by convertCurrencyBig)
let cachedRatesStr: Record<CurrencyCode, string> | null = null;
let cacheTimestamp: number = 0;
const CACHE_DURATION = 24 * 60 * 60 * 1000; // 24 hours in milliseconds

/**
 * API response type
 */
interface ExchangeRateAPIResponse {
  result: string;
  base_code: string;
  rates: Record<string, number>;
}

/** Currencies listed in the fetch log, with the decimals used to print each rate. */
const LOGGED_RATE_DECIMALS: ReadonlyArray<[CurrencyCode, number]> = [
  ['USD', 4],
  ['RSD', 6],
  ['RUB', 6],
  ['GBP', 4],
  ['BYN', 4],
  ['CHF', 4],
  ['JPY', 6],
  ['CNY', 4],
  ['INR', 6],
  ['LKR', 6],
  ['AED', 4],
  ['EGP', 6],
  ['GEL', 4],
  ['OMR', 4],
  ['THB', 6],
  ['MYR', 4],
  ['KHR', 6],
  ['TRY', 6],
];

/** Supported currencies other than the base, in the order rate tables are built. */
const NON_BASE_CURRENCIES = SUPPORTED_CURRENCIES.filter(
  (currency): currency is Exclude<CurrencyCode, 'EUR'> => currency !== 'EUR',
);

/** Invert API quotes; missing or invalid individual quotes retain the offline rate. */
function buildEurRates(apiRates: Record<string, number>): Record<CurrencyCode, number> {
  const rates = { EUR: 1.0 } as Record<CurrencyCode, number>;
  for (const currency of NON_BASE_CURRENCIES) {
    const quote = apiRates[currency];
    rates[currency] =
      typeof quote === 'number' && Number.isFinite(quote) && quote > 0
        ? 1 / quote
        : FALLBACK_RATES[currency];
  }
  return rates;
}

/**
 * String-precision rates for Big.js arithmetic: "1 currency = 1/X EUR" computed via Big.js
 * division to avoid float imprecision in convertCurrencyBig.
 */
function buildRateStrings(apiRates: Record<string, number>): Record<CurrencyCode, string> {
  const rates = { EUR: '1' } as Record<CurrencyCode, string>;
  for (const currency of NON_BASE_CURRENCIES) {
    const quote = apiRates[currency];
    rates[currency] =
      typeof quote === 'number' && Number.isFinite(quote) && quote > 0
        ? new Big(1).div(String(quote)).toFixed(15)
        : FALLBACK_RATES_STR[currency];
  }
  return rates;
}

/** Rates for known currencies only — populated lazily as new currencies are encountered. */
function buildKnownRates(apiRates: Record<string, number>): Record<string, number> {
  const allRates: Record<string, number> = { EUR: 1.0 };
  for (const currency of knownCurrencies) {
    const apiRate = apiRates[currency];
    if (typeof apiRate === 'number' && Number.isFinite(apiRate) && apiRate > 0) {
      allRates[currency] = 1 / apiRate;
    }
  }
  return allRates;
}

/**
 * Fetch exchange rates from API
 * Using exchangerate-api.com (free, no API key required)
 */
async function fetchExchangeRates(): Promise<Record<CurrencyCode, number> | null> {
  try {
    logger.info('[CURRENCY] Fetching exchange rates from API...');

    const response = await fetch('https://open.er-api.com/v6/latest/EUR', {
      headers: { Accept: 'application/json' },
    });

    if (!response.ok) {
      logger.error({ status: response.status }, '[CURRENCY] API returned error status');
      return null;
    }

    const data = (await response.json()) as ExchangeRateAPIResponse;

    if (data.result !== 'success' || !data.rates) {
      logger.error('[CURRENCY] Invalid API response format');
      return null;
    }

    // Persist only the API's own dated observations, never the offline fallback table.
    try {
      persistCurrentBankFx(data);
    } catch {
      logger.warn('[CURRENCY] Could not persist dated bank FX observations');
    }

    // Convert from "1 EUR = X OTHER" to "1 OTHER = X EUR"
    const rates = buildEurRates(data.rates);
    cachedRatesStr = buildRateStrings(data.rates);
    cachedAllRates = buildKnownRates(data.rates);

    logger.info('[CURRENCY] ✅ Successfully fetched exchange rates from API');
    logger.info('[CURRENCY] Exchange rates (to EUR):');
    for (const [currency, decimals] of LOGGED_RATE_DECIMALS) {
      logger.info(`  /1 ${currency} = €${(1 / rates[currency]).toFixed(decimals)}`);
    }

    return rates;
  } catch (error) {
    logger.error({ err: error }, '[CURRENCY] Failed to fetch exchange rates');
    return null;
  }
}

/**
 * Get current exchange rates (from cache or API)
 */
async function getExchangeRates(): Promise<Record<CurrencyCode, number>> {
  const now = Date.now();

  // Check if cache is still valid
  if (cachedRates && now - cacheTimestamp < CACHE_DURATION) {
    logger.info('[CURRENCY] Using cached exchange rates');
    return cachedRates;
  }

  // Try to fetch from API
  const apiRates = await fetchExchangeRates();

  if (apiRates) {
    cachedRates = apiRates;
    cacheTimestamp = now;
    return apiRates;
  }

  // API failed — reset caches so all callers fall back to hardcoded rates
  cachedRatesStr = null;
  cachedAllRates = null;

  // Fallback to hardcoded rates
  logger.info('[CURRENCY] Using fallback exchange rates');
  return FALLBACK_RATES;
}

/**
 * Convert amount to EUR
 */
export function convertToEUR(amount: number, fromCurrency: CurrencyCode): number {
  if (fromCurrency === BASE_CURRENCY) {
    return amount;
  }

  // Use cached rates if available, otherwise use fallback
  const rates = cachedRates || FALLBACK_RATES;
  const rate = rates[fromCurrency];

  if (!rate) {
    throw new Error(`Exchange rate not found for ${fromCurrency}`);
  }

  return Math.round(amount * rate * 100) / 100; // Round to 2 decimal places
}

/**
 * Convert amount between any two currencies
 * Uses EUR as intermediate currency
 */
export function convertCurrency(
  amount: number,
  fromCurrency: CurrencyCode,
  toCurrency: CurrencyCode,
): number {
  if (fromCurrency === toCurrency) {
    return amount;
  }

  const rates = cachedRates || FALLBACK_RATES;
  const fromRate = rates[fromCurrency];
  const toRate = rates[toCurrency];

  if (!fromRate || !toRate) {
    throw new Error(`Exchange rate not found for ${fromCurrency} or ${toCurrency}`);
  }

  // rates[X] = "1 X = Y EUR"
  // from -> EUR -> to
  const eurAmount = amount * fromRate;
  const factor = 10 ** getCurrencyPrecision(toCurrency);
  return Math.round((eurAmount / toRate) * factor) / factor;
}

/**
 * Convert amount to EUR for any ISO 4217 currency code, including those outside SUPPORTED_CURRENCIES.
 * Uses live API rates (all currencies), then SUPPORTED_CURRENCIES fallback, then BANK_FALLBACK_RATES.
 * If the currency is completely unknown, logs a warning and returns the amount unchanged.
 * Intended for bank transaction processing where the currency comes from the bank plugin.
 */
export function convertAnyToEUR(amount: number, currency: string): number {
  if (currency === 'EUR') return amount;
  // Register so the next scheduled API fetch caches this currency's live rate.
  knownCurrencies.add(currency);
  const rate =
    cachedAllRates?.[currency] ??
    cachedRates?.[currency as CurrencyCode] ??
    FALLBACK_RATES[currency as CurrencyCode] ??
    BANK_FALLBACK_RATES[currency];
  if (rate === undefined) {
    logger.warn({ currency }, 'convertAnyToEUR: no rate found, treating as EUR');
    return Math.round(amount * 100) / 100;
  }
  return Math.round(amount * rate * 100) / 100;
}

/**
 * Get exchange rate for currency
 */
export function getExchangeRate(currency: CurrencyCode): number {
  const rates = cachedRates || FALLBACK_RATES;
  return rates[currency] || 1.0;
}

/**
 * Format amount with currency symbol (falls back to code for unknown currencies).
 *
 * User-facing (default): amounts >= 1M shown as "1.5 млн RSD", "1.5 млн $".
 * AI context (aiContext=true): always uses the raw code (not symbol) for unambiguous parsing,
 * e.g. "1500000.00 (1.5 млн) USD".
 */
export function formatAmount(amount: number, currency: string, aiContext = false): string {
  const abs = Math.abs(amount);
  const precision = getCurrencyPrecision(currency);

  if (aiContext) {
    const exact = amount.toFixed(precision);
    if (abs >= 1_000_000_000) {
      return `${exact} (${+(amount / 1_000_000_000).toFixed(2)} млрд) ${currency}`;
    }
    if (abs >= 1_000_000) {
      return `${exact} (${+(amount / 1_000_000).toFixed(2)} млн) ${currency}`;
    }
    return `${exact} ${currency}`;
  }

  const symbol = getCurrencySymbol(currency);
  let num: string;
  if (abs >= 1_000_000_000) {
    num = `${+(amount / 1_000_000_000).toFixed(2)} млрд`;
  } else if (abs >= 1_000_000) {
    num = `${+(amount / 1_000_000).toFixed(2)} млн`;
  } else {
    num = amount.toFixed(precision);
  }
  return `${num} ${symbol}`;
}

/**
 * Force-fetch exchange rates from API, resetting all caches.
 * Called from cron and on bot startup.
 */
export async function updateExchangeRates(): Promise<void> {
  cachedRates = null;
  cachedRatesStr = null;
  cachedAllRates = null;
  cacheTimestamp = 0;
  await getExchangeRates();
}

/**
 * Get all exchange rates
 */
export function getAllExchangeRates(): Record<CurrencyCode, number> {
  return { ...(cachedRates || FALLBACK_RATES) };
}

/**
 * Convert amount between currencies using exact Big.js arithmetic.
 * Preserves full decimal precision — no intermediate rounding.
 * Uses live API rates (as precise strings via Big.js division) when available,
 * falls back to FALLBACK_RATES_STR otherwise.
 * Intended for the AI calculator where intermediate rounding causes visible errors.
 */
export function convertCurrencyBig(amount: Big, from: CurrencyCode, to: CurrencyCode): Big {
  if (from === to) return amount;

  const rateTable = cachedRatesStr ?? FALLBACK_RATES_STR;
  const fromRateStr = rateTable[from];
  const toRateStr = rateTable[to];

  if (!fromRateStr || !toRateStr) {
    throw new Error(`Exchange rate not found for ${from} or ${to}`);
  }

  // rates[X] = "1 X = Y EUR" → from→EUR→to
  return amount.times(new Big(fromRateStr)).div(new Big(toRateStr));
}

/**
 * Format exchange rates for AI context
 */
export function formatExchangeRatesForAI(): string {
  const rates = getAllExchangeRates();
  const lines = ['АКТУАЛЬНЫЕ КУРСЫ ВАЛЮТ (к EUR, источник: exchangerate-api.com):'];

  const formatRate = (currency: CurrencyCode): string => {
    const rate = rates[currency];
    // Use more decimals for small rates (RSD, RUB, JPY, INR)
    const decimals = rate < 0.01 ? 6 : 4;
    return `- 1 ${currency} = €${rate.toFixed(decimals)}`;
  };

  for (const currency of Object.keys(rates) as CurrencyCode[]) {
    if (currency !== BASE_CURRENCY) {
      lines.push(formatRate(currency));
    }
  }

  lines.push('');
  lines.push('Используй эти курсы для конвертации. НЕ пиши что курс "ориентировочный".');

  return lines.join('\n');
}
