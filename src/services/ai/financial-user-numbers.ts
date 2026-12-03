/** Closed user-number grammar supplies lexical operands without performing model arithmetic. */
import Big from 'big.js';
import { CURRENCY_TOKEN_PATTERN, normalizeCurrencyAlias } from '../currency/tokens';
import { FINANCIAL_RECORD_ID_PREFIX } from './financial-conversation';

const NUMBER = '[+-]?(?:\\d{1,3}(?:[ \\u00a0\\u202f]\\d{3})+|\\d+)(?:[.,]\\d+)?';
const IDENTIFIER = '[\\p{L}\\p{M}\\p{N}_@#]';
const ATOMS: Readonly<Record<string, string>> = Object.fromEntries(
  [
    ['0', 'ноль нуль zero'],
    ['1', 'один одна одно одну one'],
    ['2', 'два две two'],
    ['3', 'три three'],
    ['4', 'четыре four'],
    ['5', 'пять five'],
    ['6', 'шесть six'],
    ['7', 'семь seven'],
    ['8', 'восемь eight'],
    ['9', 'девять nine'],
    ['10', 'десять ten'],
    ['11', 'одиннадцать eleven'],
    ['12', 'двенадцать twelve'],
    ['13', 'тринадцать thirteen'],
    ['14', 'четырнадцать fourteen'],
    ['15', 'пятнадцать fifteen'],
    ['16', 'шестнадцать sixteen'],
    ['17', 'семнадцать seventeen'],
    ['18', 'восемнадцать eighteen'],
    ['19', 'девятнадцать nineteen'],
    ['20', 'двадцать twenty'],
    ['30', 'тридцать thirty'],
    ['40', 'сорок forty'],
    ['50', 'пятьдесят fifty'],
    ['60', 'шестьдесят sixty'],
    ['70', 'семьдесят seventy'],
    ['80', 'восемьдесят eighty'],
    ['90', 'девяносто ninety'],
    ['100', 'сто hundred'],
    ['200', 'двести'],
    ['300', 'триста'],
    ['400', 'четыреста'],
    ['500', 'пятьсот'],
    ['600', 'шестьсот'],
    ['700', 'семьсот'],
    ['800', 'восемьсот'],
    ['900', 'девятьсот'],
    ['1.5', 'полтора полторы'],
  ].flatMap(([value, words]) => (words ?? '').split(' ').map((word) => [word, value ?? ''])),
);
const SCALES = new Set(['к', 'k', 'тыс', 'тысяча', 'тысячи', 'тысяч']);
// These quantity words identify unsupported phrases; they never supply a partial operand.
const UNSUPPORTED =
  'половина половины половину половиной половинки половинкой треть третью четверть четвертью целых десятых ' +
  'миллион миллиона миллионов миллиард миллиарда миллиардов тысячу тысячей тысяче ' +
  'тысячами тысячах сотня сотни сотню сотен двух трех трёх пяти шестью семи восьми ' +
  'девяти десяти минус плюс thousand million billion half quarter double dozen minus plus';
const WORD_PATTERN = [...new Set([...Object.keys(ATOMS), ...SCALES, ...UNSUPPORTED.split(' ')])]
  .sort((left, right) => right.length - left.length)
  // Keep the optional abbreviation dot inside the phrase so its following currency stays attached.
  .map((word) => (word === 'тыс' ? 'тыс\\.?' : word))
  .join('|');
const QUANTITY = `(?:${NUMBER}(?!\\d|[.,]\\d)|(?:${WORD_PATTERN})(?![\\p{L}\\p{M}]))`;
// Keep unsupported word compounds whole, but a conjunction separates two digit literals.
const JOIN = '(?:(?!(?<=\\d)\\s+(?:and|и|с)\\s+[+-]?\\d)(?:\\s+|\\s*[-]\\s*|\\s+(?:and|и|с)\\s+))?';
// These are counts of objects or time units; neither can silently become a price.
const COUNT_UNIT =
  '(?:операци(?:я|и|й|ю)|покуп(?:ка|ки|ок|ку)|штук(?:а|и)?|operations?|purchases?|items?|pieces?|count|месяц(?:а|ев)?|months?|недел(?:я|и|ь|ю)|weeks?|час(?:а|ов)?|hours?|минут(?:а|ы|у)?|minutes?|год(?:а|ов)?|лет|years?)';
const UNIT = `(?:${CURRENCY_TOKEN_PATTERN}|%|days?|дней|дня|день|суток|d|${COUNT_UNIT})`;
const PHRASE = new RegExp(
  `(?<!${IDENTIFIER})(?<![+.,-])(?!к\\s)(${QUANTITY}(?:${JOIN}${QUANTITY})*)(?:\\s*(${UNIT}))?(?!${IDENTIFIER}|[.,]\\d)`,
  'giu',
);
// Day counts qualify a preceding number, never a following monetary amount.
const PREFIX_UNIT = new RegExp(`(?<!${IDENTIFIER})((?:${CURRENCY_TOKEN_PATTERN}|%))\\s*$`, 'iu');
const CALCULATION_OPERAND =
  '(?:[+-]?\\s*(?:' + CURRENCY_TOKEN_PATTERN + ')\\s*)?' + NUMBER + '(?:\\s*' + UNIT + ')?';
const CALCULATION_SEPARATOR = '(?:\\s*[+-]\\s*|\\s+(?:плюс|минус|plus|minus)\\s+)';
const CALCULATION_CHAIN = new RegExp(
  `(?<!${IDENTIFIER})(?<![+.,-])(${CALCULATION_OPERAND})((?:${CALCULATION_SEPARATOR}${CALCULATION_OPERAND})+)(?!${IDENTIFIER}|[.,]\\d)`,
  'giu',
);
const CALCULATION_TAIL = new RegExp(`${CALCULATION_SEPARATOR}(${CALCULATION_OPERAND})`, 'giu');
interface UserNumber {
  value: string;
  unit: string;
  literal: boolean;
  scaled: boolean;
}
interface Operand {
  value: string;
  unit: string;
  start: number;
  end: number;
}

function unitName(raw: string): string {
  if (!raw) return '';
  if (raw === '%') return '%';
  if (new RegExp(`^${COUNT_UNIT}$`, 'iu').test(raw)) return 'count';
  if (/^(?:d|days?|дней|дня|день|суток)$/iu.test(raw)) return 'days';
  return normalizeCurrencyAlias(raw) ?? '';
}
interface NumberPhrase {
  raw: string;
  tokens: RegExpExecArray[];
  start: number;
  suffix: string;
  matched: string;
  following: string;
}

const LABELED_PHONE =
  /(?<![\p{L}\p{M}\p{N}_])(?:телефон|phone|tel)\.?\s*:?\s*(\+?(?:\(\d+\)|\d)[\d ()-]*\d)(?![\p{L}\p{M}\p{N}_])/giu;

function phonePurchaseAmount(text: string, whole: string, phone: string, start: number): boolean {
  // Explicit phone fields and phone punctuation stay metadata. Only ordinary
  // purchase prose with its own currency can disambiguate a long digit literal.
  if (/[.:]/u.test(whole) || /[()+-]/u.test(phone)) return false;
  if (!new RegExp(`^${NUMBER}$`, 'u').test(phone)) return false;
  if (!/(?:^|\s)(?:купил[аи]?|bought|purchased)\s+$/iu.test(text.slice(0, start))) return false;
  return new RegExp(`^\\s*(?:${CURRENCY_TOKEN_PATTERN})(?!${IDENTIFIER})`, 'iu').test(
    text.slice(start + whole.length),
  );
}

function removeLabeledPhones(text: string): string {
  return text.replace(LABELED_PHONE, (whole: string, phone: string, start: number) => {
    if (phonePurchaseAmount(text, whole, phone, start)) return whole;
    return phone.replace(/\D/gu, '').length >= 7 ? ' ' : whole;
  });
}

const CALENDAR_MONTH = '(?:0[1-9]|1[0-2])';
const CALENDAR_DAY = '(?:0?[1-9]|[12]\\d|3[01])';
const MONTH_NAME =
  '(?:января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря|january|february|march|april|may|june|july|august|september|october|november|december)';
const NAMED_DATE = new RegExp(
  `(?<!${IDENTIFIER})(?:${CALENDAR_DAY}\\s+${MONTH_NAME}|${MONTH_NAME}\\s+${CALENDAR_DAY})(?:,?\\s+\\d{4})?(?!${IDENTIFIER})`,
  'giu',
);
const DOTTED_DATE = new RegExp(
  `(?<!${IDENTIFIER}|[.,])${CALENDAR_DAY}\\.${CALENDAR_MONTH}(?:\\.\\d{4})?(?!${IDENTIFIER}|[.,]\\d)`,
  'gu',
);
const NUMBER_SUFFIX = new RegExp(`^\\s*${UNIT}(?!${IDENTIFIER})`, 'iu');

const PREVIOUS_DECIMAL_OPERAND = new RegExp(
  `(?<!${IDENTIFIER}|[.,])${CALCULATION_OPERAND}\\s*[+*/×-]\\s*$`,
  'iu',
);
const NEXT_DECIMAL_OPERAND = new RegExp(
  `^\\s*[+*/×-]\\s*${CALCULATION_OPERAND}(?!${IDENTIFIER}|[.,]\\d)`,
  'iu',
);

function removeCalendarMetadata(text: string): string {
  const cleaned = text
    .replace(NAMED_DATE, ' ')
    .replace(
      /(?<![\p{L}\p{M}\p{N}_])(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?![\p{L}\p{M}\p{N}_])/gu,
      ' ',
    );
  return cleaned.replace(DOTTED_DATE, (date: string, start: number) => {
    if (/^\d{1,2}\.\d{2}\.\d{4}$/u.test(date)) return ' ';
    const before = cleaned.slice(0, start);
    const after = cleaned.slice(start + date.length);
    // Arithmetic needs a neighboring operand; punctuation alone cannot turn a date into a price.
    if (PREFIX_UNIT.test(before) || NUMBER_SUFFIX.test(after)) return date;
    if (PREVIOUS_DECIMAL_OPERAND.test(before) || NEXT_DECIMAL_OPERAND.test(after)) return date;
    return ' ';
  });
}

function cleanUserNumberText(text: string, mode: 'copied' | 'calculation'): string {
  let cleaned = removeCalendarMetadata(removeLabeledPhones(text.normalize('NFC')));
  if (mode === 'calculation') {
    cleaned = cleaned
      // Full dates and explicitly requested periods stay metadata. A bare 2000-10 may be math.
      .replace(/\b\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])\b/gu, ' ')
      .replace(
        /(?<![\p{L}\p{M}\p{N}_])(?:дата|месяц|период|за|в|date|month|period|for|in)\s*:?\s*\d{4}-(?:0[1-9]|1[0-2])\b/giu,
        ' ',
      )
      .replace(
        /(?<![\p{L}\p{M}\p{N}_])(?:телефон|phone|tel)\.?\s*:?\s*\+?\d+(?:-\d+){2,}(?![\p{L}\p{M}\p{N}_])/giu,
        ' ',
      )
      .replace(/(?<![\p{L}\p{M}\p{N}_])\+\d{1,3}(?:-\d{2,}){2,}(?![\p{L}\p{M}\p{N}_])/gu, ' ')
      // Consume the entire arithmetic chain so adjacent operators cannot hide later operands.
      // Only binary separators change; each operand retains any authored unary sign and unit.
      .replace(CALCULATION_CHAIN, (_chain, first: string, tail: string) =>
        first.concat(tail.replace(CALCULATION_TAIL, ';$1')),
      );
  } else {
    cleaned = cleaned.replace(/\b\d{4}-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?\b/gu, ' ');
  }
  cleaned = cleaned.replace(new RegExp(FINANCIAL_RECORD_ID_PREFIX + '\\d+', 'giu'), ' ');
  return cleaned;
}

function itemCountProse(word: string, suffix: string, following: string): boolean {
  return (
    /^[1-9]$/u.test(ATOMS[word.toLowerCase()] ?? '') &&
    (unitName(suffix) === 'count' ||
      (!suffix && /^\s+(?:штук(?:а|и)?|items?|pieces?)(?![\p{L}\p{M}])/iu.test(following)))
  );
}

function trailingOperatorProse(word: string, suffix: string, following: string): boolean {
  return (
    !suffix &&
    /^(?:плюс|минус|plus|minus)$/iu.test(word) &&
    /^\s+[\p{L}\p{M}]+(?![\p{L}\p{M}\p{N}_])/u.test(following)
  );
}

function proseLiteral(phrase: NumberPhrase, before: string): NumberPhrase {
  const [left, right] = phrase.tokens;
  if (
    phrase.tokens.length !== 2 ||
    !left ||
    !right ||
    !/^\s+$/u.test(phrase.raw.slice(left[0].length, right.index))
  )
    return phrase;
  // Only these proven prose contexts separate an authored digit literal.
  // Ambiguous mixed numerals such as "сто 20" still remain one rejected phrase.
  if (left[0] === 'СТО' && /^[+-]?\d/u.test(right[0]) && /(?:^|\s)(?:на|в)\s+$/iu.test(before)) {
    return { ...phrase, raw: right[0], tokens: [right], start: phrase.start + right.index };
  }
  if (
    /^[+-]?\d/u.test(left[0]) &&
    (itemCountProse(right[0], phrase.suffix, phrase.following) ||
      trailingOperatorProse(right[0], phrase.suffix, phrase.following))
  ) {
    return { ...phrase, raw: left[0], tokens: [left], suffix: '' };
  }
  return phrase;
}

function numberPhrase(cleaned: string, match: RegExpExecArray, prefixStart: number): NumberPhrase {
  const raw = match[1] ?? '';
  const start = match.index;
  return proseLiteral(
    {
      raw,
      tokens: [...raw.matchAll(new RegExp(`${NUMBER}|[\\p{L}\\p{M}]+`, 'gu'))],
      start,
      suffix: match[2] ?? '',
      matched: match[0],
      following: cleaned.slice(start + match[0].length),
    },
    cleaned.slice(prefixStart, start),
  );
}

function phraseScale(phrase: NumberPhrase, literal: boolean): boolean | undefined {
  const [first, second] = phrase.tokens;
  const scaled = phrase.tokens.length === 2 && !!second && SCALES.has(second[0].toLowerCase());
  if (!scaled) return phrase.tokens.length === 1 ? false : undefined;
  if (!first || !second) return undefined;
  const between = phrase.raw.slice(first.index + first[0].length, second.index);
  if (!/^\s*$/u.test(between) || (!literal && !between)) return undefined;
  if (!/^[кk]$/iu.test(second[0]) || !between) return true;
  // Spaced Russian к can be ordinary prose, but cannot supply a scale coefficient.
  if (
    !literal ||
    second[0].toLowerCase() !== 'к' ||
    phrase.suffix ||
    !/^\s+[\p{L}\p{M}]/u.test(phrase.following)
  )
    return undefined;
  return false;
}

function prefixDetails(text: string): { unit: string; sign: string } {
  const match = text.match(PREFIX_UNIT);
  if (!match) return { unit: '', sign: '' };
  return {
    unit: unitName(match[1] ?? ''),
    sign: text.slice(0, match.index).match(/([+-])\s*$/u)?.[1] ?? '',
  };
}

function parseNumberPhrase(
  phrase: NumberPhrase,
  prefixSign: string,
): Omit<UserNumber, 'unit'> | undefined {
  const first = phrase.tokens[0];
  if (!first) return undefined;
  const literal = /^[+-]?\d/u.test(first[0]);
  // A single authored sign may precede the currency prefix. Two competing signs
  // or a signed word compound cannot authorize a partial numeric literal.
  if (prefixSign && (!literal || /^[+-]/u.test(first[0]))) return undefined;
  const value = literal
    ? new Big(
        (prefixSign + first[0]).replace(/\s/gu, '').replace(',', '.').replace(/^\+/u, ''),
      ).toString()
    : ATOMS[first[0].toLowerCase()];
  if (value === undefined) return undefined;
  const scaled = phraseScale(phrase, literal);
  if (scaled === undefined) return undefined;
  // Word identifiers cannot become numbers merely by adjoining a currency code.
  if (
    !literal &&
    phrase.suffix &&
    !/\s/u.test(phrase.matched.slice(phrase.raw.length, -phrase.suffix.length))
  )
    return undefined;
  return { value, literal, scaled };
}

function userNumbers(
  text: string,
  mode: 'copied' | 'calculation',
  defaultCurrency = '',
): UserNumber[] {
  const cleaned = cleanUserNumberText(text, mode);
  const numbers: UserNumber[] = [];
  let previousEnd = 0;
  let previousMatchEnd = 0;
  for (const match of cleaned.matchAll(PHRASE)) {
    const prefixStart = previousMatchEnd;
    previousMatchEnd = match.index + match[0].length;
    if (new RegExp(FINANCIAL_RECORD_ID_PREFIX + '\\s*$', 'iu').test(cleaned.slice(0, match.index)))
      continue;
    const phrase = numberPhrase(cleaned, match, prefixStart);
    // A consumed suffix belongs to its own lexical amount, even if that phrase was rejected.
    const prefix = prefixDetails(cleaned.slice(prefixStart, phrase.start));
    const number = parseNumberPhrase(phrase, prefix.sign);
    if (!number) continue;
    const suffixUnit = unitName(phrase.suffix);
    if (prefix.unit && suffixUnit && prefix.unit !== suffixUnit) continue;
    // Only the finite "3 purchases at 40" form gives its untyped price the group currency.
    const perItemPrice =
      mode === 'calculation' &&
      !prefix.unit &&
      !suffixUnit &&
      numbers.at(-1)?.unit === 'count' &&
      /^\s+(?:по|at)\s+$/iu.test(cleaned.slice(previousEnd, match.index));
    numbers.push({
      ...number,
      unit: suffixUnit || prefix.unit || (perItemPrice ? defaultCurrency : ''),
    });
    previousEnd = match.index + match[0].length;
  }
  return numbers;
}

/** Word/scaled sources cannot authorize direct money copying. Unsupported phrases emit nothing. */
export function normalizeUserNumberText(
  text: string,
  mode: 'copied' | 'calculation',
  defaultCurrency = '',
): string {
  return userNumbers(text, mode, defaultCurrency)
    .filter((number) => !number.scaled && (number.literal || mode === 'calculation'))
    .map((number) => `${number.value} ${number.unit}`)
    .join('\n');
}

interface ScaleOperand extends Operand {
  /** Both operands of one lexical scale phrase share this stable authored occurrence. */
  sourceIndex: number;
}

/** A scale is usable only at its own coefficient × 1000 positions in the calculator expression. */
export function userScaleOperands(
  userMessage: string,
  expression: string,
  operands: readonly Operand[],
): ScaleOperand[] {
  const scaled = userNumbers(userMessage, 'calculation')
    .filter((number) => number.scaled)
    .map((number, sourceIndex) => ({ ...number, sourceIndex }));
  const ordered = [...operands].sort((left, right) => left.start - right.start);
  const supplied: ScaleOperand[] = [];
  for (let index = 0; index < ordered.length - 1; index++) {
    const left = ordered[index];
    const right = ordered[index + 1];
    if (!left || !right || !/^\s*[*×]\s*$/u.test(expression.slice(left.end, right.start))) continue;
    for (const [coefficient, scale] of [
      [left, right],
      [right, left],
    ]) {
      if (!coefficient || !scale || scale.value !== '1000' || scale.unit) continue;
      const sourceIndex = scaled.findIndex(
        (number) =>
          number.value === coefficient.value &&
          (!coefficient.unit || !number.unit || coefficient.unit === number.unit),
      );
      const source = scaled[sourceIndex];
      if (!source) continue;
      scaled.splice(sourceIndex, 1);
      supplied.push(
        { ...coefficient, unit: source.unit, sourceIndex: source.sourceIndex },
        { ...scale, unit: '', sourceIndex: source.sourceIndex },
      );
      // Consume both the authored source occurrence and this disjoint operand pair.
      index++;
      break;
    }
  }
  return supplied;
}
