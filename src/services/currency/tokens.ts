/** Shared currency spellings for expense, budget, and calculator input. */
import { CURRENCY_ALIASES, type CurrencyCode, isSupportedCurrency } from '../../config/constants';

/** Ignore direction marks commonly copied with Arabic currency abbreviations. */
export function normalizeCurrencyText(text: string): string {
  return text.normalize('NFC').replace(/[\u061c\u200e\u200f]/g, '');
}

export function normalizeCurrencyAlias(token: string): CurrencyCode | null {
  // Turkish uppercase İ lowercases to i + combining dot; keep its currency alias stable.
  const key = normalizeCurrencyText(token)
    .toLowerCase()
    .replace(/i\u0307/g, 'i')
    .trim()
    .replace(/\s+/g, ' ');
  return (CURRENCY_ALIASES[key] as CurrencyCode | undefined) ?? null;
}

/** Write codes share canonical spelling without accepting display aliases or invalid values. */
export function normalizeCurrencyCode(value: unknown): CurrencyCode | null {
  if (typeof value !== 'string') return null;
  const code = value.trim().toUpperCase();
  return isSupportedCurrency(code) ? code : null;
}

/** Longest aliases win, so qualified names are consumed before their short forms. */
export const CURRENCY_TOKEN_PATTERN = Object.keys(CURRENCY_ALIASES)
  .sort((a, b) => b.length - a.length)
  .map((alias) => {
    const pattern = alias
      .split(/\s+/)
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('\\s+');
    return CURRENCY_ALIASES[alias] === 'TRY' ? pattern.replace(/[iı]/g, '[iıİ]') : pattern;
  })
  .join('|');

const AMOUNT = '(?:\\d{1,3}(?:[ \\u00a0\\u202f]\\d{3})+|\\d+)(?:[.,]\\d+)?';
/** The evaluator and provenance checks recognize the same complete prefix/suffix amounts. */
// Numeric neighbors rule out a shorter match inside a malformed grouped or decimal amount.
export const CURRENCY_AMOUNT_PATTERN = `(?<![\\p{L}\\p{M}\\p{N}_])(?:(${CURRENCY_TOKEN_PATTERN})\\s*(${AMOUNT})(?!\\d|[.,]\\d|\\s+\\d)|(?<!\\d[.,])(?<!\\d\\s+)(${AMOUNT})\\s*(${CURRENCY_TOKEN_PATTERN}))(?![\\p{L}\\p{M}\\p{N}_])`;

export function currencyAmountTokens(text: string): {
  amount: string;
  currency: CurrencyCode;
  start: number;
  end: number;
}[] {
  return [...text.matchAll(new RegExp(CURRENCY_AMOUNT_PATTERN, 'giu'))].flatMap((match) => {
    const prefix = match[1];
    const currency = normalizeCurrencyAlias(prefix ?? match[4] ?? '');
    const amount = prefix === undefined ? match[3] : match[2];
    const sign = text.slice(0, match.index).match(/([+-])\s*$/u);
    const start = sign?.index ?? match.index;
    // Two adjacent signs are not a shorter valid signed claim.
    if (sign && /[+-]\s*$/u.test(text.slice(0, start))) return [];
    return currency && amount
      ? [
          {
            amount: (sign?.[1] ?? '') + amount,
            currency,
            start,
            end: match.index + match[0].length,
          },
        ]
      : [];
  });
}

/** Calculator and provenance share complete operands; whitespace never joins separate amounts. */
export function normalizeCalculationExpression(text: string): string | null {
  let valid = true;
  const normalized = normalizeCurrencyText(text).replace(/\d(?:[\d.,\s]*\d)?/gu, (number) => {
    if (!/\s/u.test(number)) return number;
    if (!/^\d{1,3}(?:[ \u00a0\u202f]\d{3})+(?:[.,]\d+)?$/u.test(number)) {
      valid = false;
      return number;
    }
    return number.replace(/[ \u00a0\u202f]/gu, '');
  });
  if (!valid) return null;
  const structure = normalized.replace(
    new RegExp(CURRENCY_AMOUNT_PATTERN, 'giu'),
    (_match, prefix, after, before) => (prefix === undefined ? before : after),
  );
  // Validate before conversion too: two currency amounts still need an explicit operator.
  return /^\s*\d+(?:[.,]\d+)?(?:\s*[+\-*×/]\s*\d+(?:[.,]\d+)?)*%?\s*$/u.test(structure)
    ? normalized
    : null;
}
