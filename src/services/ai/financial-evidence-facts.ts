/** Typed source facts, visible number claims and their category/period scope. */
import Big from 'big.js';
import { SUPPORTED_CURRENCIES } from '../../config/constants';
import { sanitizeHtmlForTelegram, stripAllHtml } from '../../utils/html';
import { currencyAmountTokens } from '../currency/tokens';
import { parseToolInput } from './agent-helpers';
import {
  FINANCIAL_RECORD_ID_PREFIX,
  FINANCIAL_NUMBER_PATTERN as NUMBER,
} from './financial-conversation';
import { READ_ONLY_TOOL_NAMES } from './tools';
import type { FinancialSourceFact } from './types';

export interface FinancialToolEvidence {
  name: string;
  input: string;
  output: string;
  success: boolean;
  /** Monetary fields copied by the executor adapter from structured bank debit records. */
  amounts?: readonly { value: string; currency: string; recordId?: number; recordDate?: string }[];
  /** Presence, including an empty array, forbids authority inferred from display text. */
  facts?: readonly FinancialSourceFact[];
  /** Historical mutable receipts stay publishable without supplying current monetary authority. */
  currentSource?: boolean;
}

export type ClaimRole =
  | 'record'
  | 'spent'
  | 'limit'
  | 'remaining'
  | 'total'
  | 'percentage'
  | 'burn'
  | 'projected'
  | 'runway'
  | 'calculated'
  | 'copy'
  | 'source_amount';
export interface NumberClaim {
  value: string;
  unit: string;
  start: number;
  end: number;
}
export interface Fact extends NumberClaim {
  source: string;
  role: ClaimRole;
  categories: string[];
  periods: string[];
  row?: string;
  recordId?: number;
  recordDate?: string;
}
export interface FinancialEvidenceVerdict {
  approved: boolean;
  financial: boolean;
  ambiguous: boolean;
  reason: string;
}

const UNIT = `(?:${SUPPORTED_CURRENCIES.join('|')}|EUR|USD|RSD|€|\\$|₽|%|days?|дней|дня|день|суток|d|count)`;
export const CURRENCY_NAMES = `(?:${SUPPORTED_CURRENCIES.join('|')}|€|\\$|₽)`;
const SYMBOL_UNITS: Readonly<Record<string, string>> = { '€': 'EUR', $: 'USD', '₽': 'RUB' };
export const FINANCIAL_TOOLS = new Set([
  'calculate',
  'get_expenses',
  'get_budgets',
  'get_bank_balances',
  'get_bank_transactions',
  'get_technical_analysis',
  'get_recurring_patterns',
  'add_expense',
  'set_budget',
  'delete_expense',
  'delete_budget',
  ...Object.keys(READ_ONLY_TOOL_NAMES),
  'sync_from_sheets',
  'sync_budgets',
  'set_custom_prompt',
  'update_group_setting',
  'manage_category',
  'manage_recurring_pattern',
  'render_table',
]);
const MONTHS = [
  /(?<!\p{L})(?:январ(?:ь|я|е|ю|[её]м)|january)(?!\p{L})/iu,
  /(?<!\p{L})(?:феврал(?:ь|я|е|ю|[её]м)|february)(?!\p{L})/iu,
  /(?<!\p{L})(?:март(?:а|у|е|ом)?|march)(?!\p{L})/iu,
  /(?<!\p{L})(?:апрел(?:ь|я|е|ю|ем)|april)(?!\p{L})/iu,
  /(?<!\p{L})(?:ма[йяею]|may)(?!\p{L})/iu,
  /(?<!\p{L})(?:июн(?:ь|я|е|ю|ем)|june)(?!\p{L})/iu,
  /(?<!\p{L})(?:июл(?:ь|я|е|ю|ем)|july)(?!\p{L})/iu,
  /(?<!\p{L})(?:август(?:а|у|е|ом)?|august)(?!\p{L})/iu,
  /(?<!\p{L})(?:сентябр(?:ь|я|е|ю|[её]м)|september)(?!\p{L})/iu,
  /(?<!\p{L})(?:октябр(?:ь|я|е|ю|[её]м)|october)(?!\p{L})/iu,
  /(?<!\p{L})(?:ноябр(?:ь|я|е|ю|[её]м)|november)(?!\p{L})/iu,
  /(?<!\p{L})(?:декабр(?:ь|я|е|ю|[её]м)|december)(?!\p{L})/iu,
];

export function plain(text: string): string {
  return stripAllHtml(sanitizeHtmlForTelegram(text))
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .replace(/[−‐‑‒–—﹣]/gu, '-')
    .replace(/&nbsp;/g, ' ')
    .replace(/[\u00a0\u202f]/g, ' ');
}
function unitName(unit: string): string {
  if (unit.toLowerCase() === 'count') return 'count';
  if (/^(?:d|days?|дней|дня|день|суток)$/iu.test(unit)) return 'days';
  return SYMBOL_UNITS[unit] ?? unit.toUpperCase();
}
export function numberValue(value: string): string {
  return new Big(value.replace(/\s/g, '').replace(',', '.').replace(/^\+/, '')).toString();
}
export function claims(text: string): NumberClaim[] {
  const results: NumberClaim[] = [];
  const suffix = new RegExp(
    `(?<![\\p{L}\\p{N}_+.,-])(${NUMBER})\\s*(${UNIT})(?![A-Za-zА-Яа-я])`,
    'giu',
  );
  for (const match of text.matchAll(suffix)) {
    results.push({
      value: numberValue(match[1] ?? '0'),
      unit: unitName(match[2] ?? ''),
      start: match.index,
      end: match.index + match[0].length,
    });
  }
  const prefix = new RegExp(
    '(?<![\\p{L}\\p{N}_+.,-])((?:[+-]\\s*)?)([€$₽])\\s*(' + NUMBER + ')',
    'gu',
  );
  for (const match of text.matchAll(prefix)) {
    if (
      results.some(
        (claim) => claim.start >= match.index && claim.start < match.index + match[0].length,
      )
    )
      continue;
    const amount = match[3] ?? '0';
    if (match[1] && /^[+-]/u.test(amount)) continue;
    results.push({
      value: numberValue((match[1] ?? '').trim() + amount),
      unit: unitName(match[2] ?? ''),
      start: match.index,
      end: match.index + match[0].length,
    });
  }
  for (const token of currencyAmountTokens(text)) {
    // Prefer an existing signed/grouped suffix over its shorter currency-token match.
    if (results.some((claim) => claim.start < token.end && claim.end > token.start)) continue;
    results.push({
      value: numberValue(token.amount),
      unit: token.currency,
      start: token.start,
      end: token.end,
    });
  }
  return results.sort((a, b) => a.start - b.start);
}
export function roleAt(text: string, claim: NumberClaim): ClaimRole {
  if (claim.unit === '%') return 'percentage';
  if (claim.unit === 'days') return 'runway';
  const prefix = text.slice(0, claim.start).toLowerCase();
  if (/потрач|spent/iu.test(prefix) && /(?:из|out of)\s*$/iu.test(prefix)) return 'limit';
  const labels: [RegExp, ClaimRole][] = [
    [
      /запис\S*|сохран\S*|вн[её]с\S*|уч[её]л\S*|учл\S*|учт[её]н\S*|expense added|recorded|entered/giu,
      'record',
    ],
    [
      /(?<!\p{L})(?:зан[её]с(?:л[аои])?|занес[её]н(?:а|о|ы)?|зафиксирова(?:л(?:а|и)?|н(?:а|о|ы)?))(?!\p{L})/giu,
      'record',
    ],
    [/остал\S*|остат\S*|remaining|balance left/giu, 'remaining'],
    [/потрач\S*|spent/giu, 'spent'],
    [/лимит\S*|limit/giu, 'limit'],
    [/итог\S*|всего|total|сумма/giu, 'total'],
    [/прогноз\S*|projected|forecast/giu, 'projected'],
    [/burn|в день|per day/giu, 'burn'],
    [/разниц\S*|меньше|больше|difference|[=]/giu, 'calculated'],
  ];
  let result: ClaimRole = 'copy';
  let latest = -1;
  for (const [pattern, role] of labels) {
    for (const match of prefix.matchAll(pattern)) {
      if (match.index > latest) {
        latest = match.index;
        result = role;
      }
    }
  }
  return result;
}
export function categoriesFor(evidence: FinancialToolEvidence): string[] {
  const category = parseToolInput(evidence.input)?.['category'];
  return typeof category === 'string'
    ? [category]
    : Array.isArray(category)
      ? category.filter((value): value is string => typeof value === 'string')
      : [];
}
export function periodsFor(evidence: FinancialToolEvidence): string[] {
  if (evidence.facts !== undefined)
    return [...new Set(evidence.facts.flatMap((fact) => fact.periods))];
  return [
    ...new Set(
      [
        ...plain(`${evidence.input}\n${evidence.output}`).matchAll(
          /\b(\d{4}-\d{2})(?:-\d{2})?\b/gu,
        ),
      ].map((match) => match[1] ?? ''),
    ),
  ];
}
export function isDirectQuote(source: FinancialToolEvidence, text: string): boolean {
  // A user-authored category label is metadata, not an authoritative financial statement.
  if (source.name === 'get_categories') return false;
  // The real expense producer prints a finite date range instead of listing every month.
  const ranges = [...text.matchAll(/^Period: (\d{4}-\d{2})-\d{2} to (\d{4}-\d{2})-\d{2}$/gmu)];
  return (
    plain(source.output).trim() === text.trim() &&
    (source.name === 'calculate' ||
      (categoriesFor(source).every((category) =>
        text.toLowerCase().includes(category.toLowerCase()),
      ) &&
        periodsFor(source).every(
          (period) =>
            text.includes(period) ||
            ranges.some((range) => period >= (range[1] ?? '') && period <= (range[2] ?? '')),
        )))
  );
}
function calculationFacts(
  evidence: FinancialToolEvidence,
  output: string,
  categories: string[],
  periods: string[],
): Fact[] {
  // Scientific notation is accepted only from this successful, trusted tool result.
  const scientific = output
    .trim()
    .match(/^([+-]?(?:\d+(?:\.\d+)?|\.\d+)[eE][+-]?\d+)(?:\s+([A-Z]{3}))?$/u);
  if (scientific) {
    const unit = scientific[2] || '';
    if (unit && !SUPPORTED_CURRENCIES.some((currency) => currency === unit)) return [];
    return [
      {
        value: numberValue(scientific[1] || '0'),
        unit,
        start: 0,
        end: output.length,
        source: evidence.name,
        role: 'calculated',
        categories,
        periods,
      },
    ];
  }
  const values = claims(output);
  if (values.length > 0)
    return values.map((value) => ({
      ...value,
      source: evidence.name,
      role: 'calculated',
      categories,
      periods,
    }));
  if (new RegExp(`^${NUMBER}$`, 'u').test(output.trim())) {
    // target_currency alone is not a unit: pure arithmetic did not perform conversion.
    // groundedCalculations inherits an authored/source unit or the group default instead.
    return [
      {
        value: numberValue(output.trim()),
        unit: '',
        start: 0,
        end: output.length,
        role: 'calculated',
        source: evidence.name,
        categories,
        periods,
      },
    ];
  }
  return [];
}

function legacyRowFacts(
  evidence: FinancialToolEvidence,
  line: string,
  categories: string[],
  periods: string[],
): Fact[] {
  const budgetProgress = evidence.name === 'get_budgets' && /\([^)]*%\)/u.test(line);
  const expenseRecord = evidence.name === 'get_expenses' && /^\[id:/u.test(line);
  const record =
    expenseRecord || (evidence.name === 'add_expense' && /^Expense added:/u.test(line));
  const categorySummary = evidence.name === 'get_expenses' && /\(\d+ ops\)/u.test(line);
  const rowCategory =
    budgetProgress || categorySummary
      ? line.split(':')[0]?.trim()
      : expenseRecord
        ? line.split('|')[1]?.trim()
        : undefined;
  const recordPeriod = expenseRecord ? line.match(/\b(\d{4}-\d{2})-\d{2}\b/u)?.[1] : undefined;
  // Legacy fixtures/receipts retain only their actual amount field. Actual report executors
  // provide typed facts above, so opaque labels and embedded newlines never become rows.
  const monetaryText = expenseRecord
    ? line.split('|')[2] || ''
    : record
      ? line.split(' — ')[0] || ''
      : line;
  return claims(monetaryText).map((value, index): Fact => {
    let labeledRole = roleAt(line, value);
    // A budget's "recorded spending" is an aggregate, never a receipt for an operation.
    if (evidence.name === 'get_budgets' && labeledRole === 'record')
      labeledRole = /^Total\b/u.test(line) ? 'total' : 'spent';
    return {
      ...value,
      source: evidence.name,
      role: record
        ? 'record'
        : (budgetProgress || categorySummary) && index === 0
          ? 'spent'
          : budgetProgress && index === 1
            ? 'limit'
            : labeledRole,
      categories: rowCategory ? [rowCategory] : categories,
      periods: recordPeriod ? [recordPeriod] : periods,
      row: line,
    };
  });
}

export function factsFor(evidence: FinancialToolEvidence): Fact[] {
  if (!evidence.success || evidence.currentSource === false || !FINANCIAL_TOOLS.has(evidence.name))
    return [];
  if (evidence.facts !== undefined) {
    return evidence.facts.map((fact) => ({
      value: numberValue(fact.value),
      unit: fact.currency,
      role: fact.role,
      categories: [...fact.categories],
      periods: [...fact.periods],
      source: evidence.name,
      start: 0,
      end: 0,
      ...(fact.row === undefined ? {} : { row: fact.row }),
      ...(fact.recordId === undefined ? {} : { recordId: fact.recordId }),
      ...(fact.recordDate === undefined ? {} : { recordDate: fact.recordDate }),
    }));
  }
  const output = plain(evidence.output);
  const categories = categoriesFor(evidence);
  const periods = periodsFor(evidence);
  if (evidence.name === 'calculate') return calculationFacts(evidence, output, categories, periods);
  if (evidence.amounts !== undefined) {
    return evidence.amounts.map((amount) => ({
      value: amount.value,
      unit: amount.currency,
      start: 0,
      end: 0,
      role: 'source_amount',
      source: evidence.name,
      categories,
      periods: amount.recordDate ? [amount.recordDate.slice(0, 7)] : periods,
      ...(amount.recordId === undefined ? {} : { recordId: amount.recordId }),
      ...(amount.recordDate === undefined ? {} : { recordDate: amount.recordDate }),
    }));
  }
  // Other tool text remains available as a complete quote, not a bag of numeric operands.
  if (!['get_expenses', 'get_budgets', 'add_expense', 'set_budget'].includes(evidence.name))
    return [];
  return output.split('\n').flatMap((line) => legacyRowFacts(evidence, line, categories, periods));
}
/** Match complete labels, with longer overlapping labels taking their own occurrence. */
export function mentionedCategories(text: string, allCategories: readonly string[]): string[] {
  const mentions = allCategories.flatMap((category) => {
    const escaped = plain(category).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    if (!escaped) return [];
    const pattern = new RegExp(
      `(?<![\\p{L}\\p{M}\\p{N}_])${escaped}(?![\\p{L}\\p{M}\\p{N}_])`,
      'giu',
    );
    return [...text.matchAll(pattern)].map((match) => ({
      category,
      start: match.index,
      end: match.index + match[0].length,
    }));
  });
  mentions.sort((left, right) => right.end - right.start - (left.end - left.start));
  const selected: typeof mentions = [];
  for (const mention of mentions) {
    if (
      selected.every(
        (other) =>
          (mention.start === other.start && mention.end === other.end) ||
          mention.end <= other.start ||
          mention.start >= other.end,
      )
    )
      selected.push(mention);
  }
  return [...new Set(selected.map((mention) => mention.category))];
}

function categoryScopeMatches(
  fact: Fact,
  sentence: string,
  allCategories: readonly string[],
  categoryText: string,
): boolean {
  if (fact.categories.length === 0) return true;

  if (/по всем|общ\S*|all categories|overall|grand total/iu.test(sentence)) return false;
  // Query labels and stored names share case-insensitive category identity.
  const named = new Set(
    mentionedCategories(categoryText, allCategories).map((category) => category.toLowerCase()),
  );
  // An aggregate keeps its complete category set; membership is not individual-row authority.
  const categorySet = new Set(fact.categories.map((category) => category.toLowerCase()));
  if (
    named.size > 0 &&
    (named.size !== categorySet.size || [...named].some((category) => !categorySet.has(category)))
  )
    return false;
  return true;
}

function periodScopeMatches(fact: Fact, sentence: string): boolean {
  if (fact.periods.length === 0) return true;

  const periods = [...sentence.matchAll(/\b(\d{4}-\d{2})(?:-\d{2})?\b/gu)].map((match) => match[1]);
  const months = MONTHS.flatMap((pattern, index) =>
    pattern.test(sentence) ? [String(index + 1).padStart(2, '0')] : [],
  );
  if (periods.length > 0 || months.length > 0) {
    const named = new Set(periods);
    const periodSet = new Set(fact.periods);
    for (const month of months) {
      const matching = fact.periods.filter((period) => period.endsWith(`-${month}`));
      // A month name cannot distinguish the same month in different years.
      if (matching.length !== 1) return false;
      named.add(matching[0]);
    }
    // An aggregate is scoped to the entire period set, never to an arbitrary subset.
    if (named.size !== periodSet.size || [...named].some((period) => !periodSet.has(period ?? '')))
      return false;
  }
  return true;
}

export function scopeMatches(
  fact: Fact,
  sentence: string,
  allCategories: readonly string[],
  categoryText = sentence,
): boolean {
  return (
    categoryScopeMatches(fact, sentence, allCategories, categoryText) &&
    periodScopeMatches(fact, sentence)
  );
}

export function identifiers(text: string): string[] {
  return [
    ...[...text.matchAll(/\b\d{4}-\d{2}-\d{2}\b/gu)].map((match) => match[0]),
    ...[...text.matchAll(new RegExp(FINANCIAL_RECORD_ID_PREFIX + '(\\d+)', 'giu'))].map(
      (match) => `ID:${match[1]}`,
    ),
  ];
}

/** Only explicit source numbers, excluding record identifiers and dates. */
export function providedNumbers(text: string): NumberClaim[] {
  const cleaned = text
    .replace(/\b\d{4}-\d{2}(?:-\d{2})?\b/gu, '')
    .replace(new RegExp(FINANCIAL_RECORD_ID_PREFIX + '\\d+', 'giu'), '');
  const values = claims(cleaned);
  let rest = cleaned;
  for (const value of [...values].reverse())
    rest = rest.slice(0, value.start) + ' '.repeat(value.end - value.start) + rest.slice(value.end);
  for (const match of rest.matchAll(
    new RegExp(`(?<![\\p{L}\\p{N}_+.,-])${NUMBER}(?![\\p{L}\\p{N}_])`, 'gu'),
  )) {
    values.push({
      value: numberValue(match[0]),
      unit: '',
      start: match.index,
      end: match.index + match[0].length,
    });
  }
  return values;
}
