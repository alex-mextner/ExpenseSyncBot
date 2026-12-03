/** Closed user-number grammar supplies lexical operands without performing model arithmetic. */
import Big from 'big.js';
import { CURRENCY_TOKEN_PATTERN, normalizeCurrencyAlias } from '../currency/tokens';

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
const COUNT_UNIT =
  '(?:операци(?:я|и|й|ю)|покуп(?:ка|ки|ок|ку)|operations?|purchases?|items?|count)';
const UNIT = `(?:${CURRENCY_TOKEN_PATTERN}|%|days?|дней|дня|день|суток|d|${COUNT_UNIT})`;
const PHRASE = new RegExp(
  `(?<!${IDENTIFIER})(?<![+.,-])(?!к\\s)(${QUANTITY}(?:${JOIN}${QUANTITY})*)(?:\\s*(${UNIT}))?(?!${IDENTIFIER}|[.,]\\d)`,
  'giu',
);
// Day counts qualify a preceding number, never a following monetary amount.
const PREFIX_UNIT = new RegExp(`(?<!${IDENTIFIER})((?:${CURRENCY_TOKEN_PATTERN}|%))\\s*$`, 'iu');
const CALCULATION_OPERAND = `${NUMBER}(?:\\s*${UNIT})?`;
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
function userNumbers(
  text: string,
  mode: 'copied' | 'calculation',
  defaultCurrency = '',
): UserNumber[] {
  let cleaned = text.normalize('NFC');
  if (mode === 'calculation') {
    cleaned = cleaned
      // Full dates and explicitly requested periods stay metadata. A bare 2000-10 may be math.
      .replace(/\b\d{4}-\d{2}-\d{2}\b/gu, ' ')
      .replace(
        /(?<![\p{L}\p{M}\p{N}_])(?:дата|месяц|период|за|в|date|month|period|for|in)\s*:?\s*\d{4}-\d{2}\b/giu,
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
    cleaned = cleaned.replace(/\b\d{4}-\d{2}(?:-\d{2})?\b/gu, ' ');
  }
  cleaned = cleaned.replace(/(?:\bID\s*:?\s*|#)\d+/giu, ' ');
  const numbers: UserNumber[] = [];
  let previousEnd = 0;
  let previousMatchEnd = 0;
  for (const match of cleaned.matchAll(PHRASE)) {
    const prefixStart = previousMatchEnd;
    previousMatchEnd = match.index + match[0].length;
    let raw = match[1] ?? '';
    let tokens = [...raw.matchAll(new RegExp(`${NUMBER}|[\\p{L}\\p{M}]+`, 'gu'))];
    let numberStart = match.index;
    let suffix = match[2] ?? '';
    if (/(?:\bID\s*:?\s*|#)\s*$/iu.test(cleaned.slice(0, match.index))) continue;
    const [left, right] = tokens;
    if (
      tokens.length === 2 &&
      left &&
      right &&
      /^\s+$/u.test(raw.slice(left[0].length, right.index))
    ) {
      const before = cleaned.slice(prefixStart, match.index);
      const following = cleaned.slice(previousMatchEnd);
      // These prose contexts contain a literal, not a supported compound numeral.
      // Keep only that literal; ambiguous mixtures such as "сто 20" still emit nothing.
      // Item prose admits single digit count words; larger mixed quantities stay ambiguous.
      if (
        left[0] === 'СТО' &&
        /^[+-]?\d/u.test(right[0]) &&
        /(?:^|\s)(?:на|в)\s+$/iu.test(before)
      ) {
        raw = right[0];
        tokens = [right];
        numberStart += right.index;
      } else if (
        /^[+-]?\d/u.test(left[0]) &&
        ((/^[1-9]$/u.test(ATOMS[right[0].toLowerCase()] ?? '') &&
          (unitName(suffix) === 'count' ||
            (!suffix &&
              /^\s+(?:штук(?:а|и)?|items?|pieces?)(?![\p{L}\p{M}])/iu.test(following)))) ||
          (!suffix &&
            /^(?:плюс|минус|plus|minus)$/iu.test(right[0]) &&
            /^\s+[\p{L}\p{M}]+(?![\p{L}\p{M}\p{N}_])/u.test(following)))
      ) {
        raw = left[0];
        tokens = [left];
        suffix = '';
      }
    }
    const first = tokens[0];
    if (!first) continue;
    const literal = /^[+-]?\d/u.test(first[0]);
    const value = literal
      ? new Big(first[0].replace(/\s/gu, '').replace(',', '.').replace(/^\+/u, '')).toString()
      : ATOMS[first[0].toLowerCase()];
    if (value === undefined) continue;
    const second = tokens[1];
    let scaled = tokens.length === 2 && !!second && SCALES.has(second[0].toLowerCase());
    if (tokens.length !== 1 && !scaled) continue;
    if (scaled && second) {
      const between = raw.slice(first.index + first[0].length, second.index);
      if (!/^\s*$/u.test(between) || (!literal && !between)) continue;
      const shortScale = /^[кk]$/iu.test(second[0]);
      if (shortScale && between) {
        // A short scale must be attached. Separate Russian к before an ordinary word is a
        // preposition; a bare/typed spaced short form is ambiguous and supplies no coefficient.
        const following = cleaned.slice(match.index + match[0].length);
        if (
          !literal ||
          second[0].toLowerCase() !== 'к' ||
          match[2] ||
          !/^\s+[\p{L}\p{M}]/u.test(following)
        )
          continue;
        scaled = false;
      }
    }
    // Word identifiers cannot become numbers merely by adjoining a currency code.
    if (!literal && suffix && !/\s/u.test(match[0].slice(raw.length, -suffix.length))) continue;
    // A consumed suffix belongs to its own lexical amount, even if that phrase was rejected.
    const prefix = cleaned.slice(prefixStart, numberStart).match(PREFIX_UNIT)?.[1] ?? '';
    const prefixUnit = unitName(prefix);
    const suffixUnit = unitName(suffix);
    if (prefixUnit && suffixUnit && prefixUnit !== suffixUnit) continue;
    // In the finite "3 purchases at 40" form, only the untyped per-item price
    // inherits the group currency. A count multiplied by an arbitrary bare number does not.
    const perItemPrice =
      mode === 'calculation' &&
      !prefixUnit &&
      !suffixUnit &&
      numbers.at(-1)?.unit === 'count' &&
      /^\s+(?:по|at)\s+$/iu.test(cleaned.slice(previousEnd, match.index));
    numbers.push({
      value,
      unit: suffixUnit || prefixUnit || (perItemPrice ? defaultCurrency : ''),
      literal,
      scaled,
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
        { ...coefficient, unit: source.unit || coefficient.unit, sourceIndex: source.sourceIndex },
        { ...scale, unit: '', sourceIndex: source.sourceIndex },
      );
      // Consume both the authored source occurrence and this disjoint operand pair.
      index++;
      break;
    }
  }
  return supplied;
}
