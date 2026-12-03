/** Current-run financial evidence distinguishes complete source quotes from ambiguous rewrites. */
import Big from 'big.js';
import { SUPPORTED_CURRENCIES } from '../../config/constants';
import { neutralizeHtml, sanitizeHtmlForTelegram, stripAllHtml } from '../../utils/html';
import {
  CURRENCY_TOKEN_PATTERN,
  currencyAmountTokens,
  normalizeCalculationExpression,
  normalizeCurrencyAlias,
  normalizeCurrencyCode,
} from '../currency/tokens';
import { prepareTableInput } from '../render/table-input';
import { canonicalJson, parseToolInput, toolResultContent } from './agent-helpers';
import {
  clarificationReply,
  financialClarification,
  isBudgetSyntaxExample,
  isCurrentDateReply,
  FINANCIAL_NUMBER_PATTERN as NUMBER,
  requestsBudgetDisable,
} from './financial-conversation';
import { normalizeUserNumberText, userScaleOperands } from './financial-user-numbers';
import { operationItemInput, operationItems } from './tool-operation-input';
import { READ_ONLY_TOOL_NAMES, SYNCING_READ_TOOL_NAMES } from './tools';
import type { FinancialSourceFact, ToolResult } from './types';

export interface FinancialToolEvidence {
  name: string;
  input: string;
  output: string;
  success: boolean;
  /** Monetary fields copied by the executor adapter from structured bank debit records. */
  amounts?: readonly { value: string; currency: string }[];
  /** Presence, including an empty array, forbids authority inferred from display text. */
  facts?: readonly FinancialSourceFact[];
}

type ClaimRole =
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
interface NumberClaim {
  value: string;
  unit: string;
  start: number;
  end: number;
}
interface Fact extends NumberClaim {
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
const CURRENCY_NAMES = `(?:${SUPPORTED_CURRENCIES.join('|')}|€|\\$|₽)`;
const SYMBOL_UNITS: Readonly<Record<string, string>> = { '€': 'EUR', $: 'USD', '₽': 'RUB' };
const FINANCIAL_TOOLS = new Set([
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
const DERIVED_WORDS =
  /остал|остат|потрачен|итог|всего|лимит|бюджет|процент|прогноз|хватит|запас|разниц|меньше|больше|remaining|total|spent|limit|projected|runway|forecast|percent|difference/iu;
const CAUSE_WORDS =
  /из-за|потому|обусловлен|поэтому|вследствие|because|due to|owing to|therefore/iu;
const FORECAST_WORDS = /хватит|прогноз|исчерпа|runway|forecast|projected/iu;
const NUMBER_WORDS =
  /(?<!\p{L})(?:один|одна|одно|одну|одного|одной|одному|одним|одном|два|две|двух|двум|двумя|три|тр[её]х|тр[её]м|тремя|четыр(?:е|[её]х|[её]м|ьмя)|(?:пят|шест|девят|десят)(?:ь|и|ью|еро|ерых)|сем(?:ь|и|ью|еро|ерых)|восемь|восьми|восемью|восьмью|(?:один|две|три|четыр|пят|шест|сем|восем|девят)надцат(?:ь|и|ью)|двадцат(?:ь|и|ью)|тридцат(?:ь|и|ью)|сорок|сорока|пятьдесят|шестьдесят|семьдесят|восемьдесят|девяносто|полтысячи|полсотни|полмиллиона|миллиард(?:а|ов|у|ом|е|ы|ам|ами|ах)?|ноль|нуль|сто|ста|сот(?:ня|ни|ню|ен|нями)|двести|двухсот|тр[её]хсот|триста|четыреста|четыр[её]хсот|пятьсот|пятисот|шестьсот|шестисот|семьсот|семисот|восемьсот|восьмисот|девятьсот|девятисот|тысяч(?:а|и|у|е|ей|ам|ами|ах)?|миллион(?:а|ов|у|ом|е|ы|ам|ами|ах)?|половин(?:а|ы|у|е|ой)|полтора|полторы|полутора|вдвое|втрое|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|zero|hundred|thousand|million|half|double)(?!\p{L})/iu;
const UNKNOWN =
  /неизвест|нет данных|не удалось|не получилось|не подтвержден|не подтверждён|недостаточно данных|unknown|unavailable|cannot verify|not enough data/iu;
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

function plain(text: string): string {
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
function numberValue(value: string): string {
  return new Big(value.replace(/\s/g, '').replace(',', '.').replace(/^\+/, '')).toString();
}
function claims(text: string): NumberClaim[] {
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
  for (const match of text.matchAll(new RegExp(`([€$₽])\\s*(${NUMBER})`, 'gu'))) {
    if (
      results.some(
        (claim) => claim.start >= match.index && claim.start < match.index + match[0].length,
      )
    )
      continue;
    results.push({
      value: numberValue(match[2] ?? '0'),
      unit: unitName(match[1] ?? ''),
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
function roleAt(text: string, claim: NumberClaim): ClaimRole {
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
function categoriesFor(evidence: FinancialToolEvidence): string[] {
  const category = parseToolInput(evidence.input)?.['category'];
  return typeof category === 'string'
    ? [category]
    : Array.isArray(category)
      ? category.filter((value): value is string => typeof value === 'string')
      : [];
}
function periodsFor(evidence: FinancialToolEvidence): string[] {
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
function isDirectQuote(source: FinancialToolEvidence, text: string): boolean {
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
function factsFor(evidence: FinancialToolEvidence): Fact[] {
  if (!evidence.success || !FINANCIAL_TOOLS.has(evidence.name)) return [];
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
  if (evidence.name === 'calculate') {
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
  if (evidence.amounts !== undefined) {
    return evidence.amounts.map((amount) => ({
      value: amount.value,
      unit: amount.currency,
      start: 0,
      end: 0,
      role: 'source_amount',
      source: evidence.name,
      categories,
      periods,
    }));
  }
  // Other tool text remains available as a complete quote, not a bag of numeric operands.
  if (!['get_expenses', 'get_budgets', 'add_expense', 'set_budget'].includes(evidence.name))
    return [];
  return output.split('\n').flatMap((line): Fact[] => {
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
  });
}
/** Match complete labels, with longer overlapping labels taking their own occurrence. */
function mentionedCategories(text: string, allCategories: readonly string[]): string[] {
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

function scopeMatches(
  fact: Fact,
  sentence: string,
  allCategories: readonly string[],
  categoryText = sentence,
): boolean {
  if (fact.categories.length > 0) {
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
  }
  if (fact.periods.length > 0) {
    const periods = [...sentence.matchAll(/\b(\d{4}-\d{2})(?:-\d{2})?\b/gu)].map(
      (match) => match[1],
    );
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
      if (
        named.size !== periodSet.size ||
        [...named].some((period) => !periodSet.has(period ?? ''))
      )
        return false;
    }
  }
  return true;
}
function identifiers(text: string): string[] {
  return [
    ...[...text.matchAll(/\b\d{4}-\d{2}-\d{2}\b/gu)].map((match) => match[0]),
    ...[...text.matchAll(/(?:\bID\s*:?\s*|#)(\d+)/giu)].map((match) => `ID:${match[1]}`),
  ];
}

/** Only explicit source numbers, excluding record identifiers and dates. */
function providedNumbers(text: string): NumberClaim[] {
  const cleaned = text
    .replace(/\b\d{4}-\d{2}(?:-\d{2})?\b/gu, '')
    .replace(/(?:\bID\s*:?\s*|#)\d+/giu, '');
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

/** Only a currency-choice question may echo an unconfirmed user amount. */
export function isCurrencyClarification(response: string, userMessage: string): boolean {
  const text = plain(response).trim();
  if (financialClarification(text) !== 'currency') return false;
  const supplied = providedNumbers(plain(userMessage));
  return providedNumbers(text).every((value) =>
    supplied.some((given) => given.value === value.value),
  );
}

/** A clarification continues the immediately preceding user request, never an assistant's numbers. */
export function monetaryRequestContext(
  current: string,
  history: readonly { role: string; content: string }[],
): { text: string; currency: string | null; currencyRequired?: boolean } {
  const requests = [current];
  let currency: string | null = null;
  let currencyRequired = false;
  let reply = plain(current);
  for (let index = history.length - 1; index >= 1; index -= 2) {
    const question = history[index];
    const previous = history[index - 1];
    if (question?.role !== 'assistant' || previous?.role !== 'user' || !previous.content.trim())
      break;
    const kind = financialClarification(plain(question.content));
    if (!kind) break;
    const canonical = clarificationReply(reply, kind);
    if (canonical === null) break;
    if (requests.length === 1) {
      requests[0] = canonical;
      // Only this separate reply to an adjacent currency question confirms a currency.
      if (kind === 'currency') currency = canonical;
    }
    // Retain an unambiguous authored denomination, never the replaced amount or a sibling's.
    if (kind === 'amount') {
      if (!currency && !claims(canonical).some((claim) => claim.unit)) {
        // An explicitly marked trailing comment is metadata, never another amount/unit.
        const previousText = plain(previous.content).replace(
          /(?:[;,\n]\s*|\s+(?:и|and)\s+)(?:комментарий|comment)(?![\p{L}\p{N}_])\s*:?\s*[^;\n]*$/iu,
          '',
        );
        const currencies = new Set(
          [
            ...previousText.matchAll(
              new RegExp(
                `(?<![\\p{L}\\p{M}\\p{N}_])(?:${CURRENCY_TOKEN_PATTERN})(?![\\p{L}\\p{M}\\p{N}_])`,
                'giu',
              ),
            ),
          ].flatMap((match) => {
            const code = normalizeCurrencyAlias(match[0]);
            return code ? [code] : [];
          }),
        );
        const currencyOnly = new RegExp(
          `^(?:(?:в|in)\\s+)?(?:${CURRENCY_TOKEN_PATTERN})[.!]?$`,
          'iu',
        );
        const requestClauses = previousText
          .split(/[;\n]+/u)
          .map((clause) => clause.trim())
          .filter((clause) => clause && !currencyOnly.test(clause));
        if (
          currencies.size === 1 &&
          providedNumbers(previousText).length <= 1 &&
          requestClauses.length <= 1 &&
          !/(?<!\p{L})(?:и|and)(?!\p{L})/iu.test(previousText)
        ) {
          currency = [...currencies][0] ?? null;
        } else if (currencies.size > 0) {
          // Declining an ambiguous inheritance cannot silently authorize the group default.
          currencyRequired = true;
        }
      }
      break;
    }
    requests.unshift(previous.content);
    reply = plain(previous.content);
  }
  return { text: requests.join('\n'), currency, ...(currencyRequired ? { currencyRequired } : {}) };
}

/** Compatibility wrapper for callers that only need the resumed user-authored text. */
export function monetaryRequestText(
  current: string,
  history: readonly { role: string; content: string }[],
): string {
  return monetaryRequestContext(current, history).text;
}

const WRITE_REQUEST =
  /(?<!\p{L})(?:запиши|добавь|удали|измени|установи|сохрани|поставь|создай|отключи|обнули|внеси|save|record|delete|remove|set|add|create|disable)(?!\p{L})/iu;

const FINANCIAL_SUBJECT =
  /(?<![\p{L}\p{N}_])(?:бюджет\p{L}*|расход\p{L}*|потрат\p{L}*|трат\p{L}*|заплат\p{L}*|остат\p{L}*|сумм(?:а|ы|е|у|ой|ам|ами|ах)|денег|деньг\p{L}*|валют\p{L}*|доллар\p{L}*|евро|динар\p{L}*|рубл\p{L}*|EUR|RSD|USD|budget\p{L}*|expense\p{L}*|balance\p{L}*|spend\p{L}*|spent|paid)(?![\p{L}\p{N}_])/iu;

/** Bare amounts and clarification replies retain financial context without becoming write receipts. */
function financialRequest(userMessage: string): boolean {
  return (
    WRITE_REQUEST.test(userMessage) ||
    /(?<![\p{L}\p{N}_])\p{N}/u.test(userMessage) ||
    NUMBER_WORDS.test(userMessage) ||
    FINANCIAL_SUBJECT.test(userMessage)
  );
}

/** A generic completion must cover each explicitly requested action family. */
function completedRequestedWrites(
  userMessage: string,
  evidence: readonly FinancialToolEvidence[],
  onlyNonMonetary = false,
): boolean {
  const required = new Set<string>();
  // Treat separating commas as request boundaries while retaining decimal commas.
  const request = onlyNonMonetary ? userMessage.replace(/(?<!\d),|,(?!\d)/gu, ';') : userMessage;
  for (const clause of request.split(/[.!?;\n]+|(?<!\p{L})(?:и|and)(?!\p{L})/iu)) {
    if (!WRITE_REQUEST.test(clause)) {
      if (onlyNonMonetary) {
        if (
          /^\s*(?:покажи|выведи|отобрази|show|display|render)(?!\p{L})/iu.test(clause) &&
          /таблиц|table/iu.test(clause)
        ) {
          required.add('render_table');
          continue;
        }
        if (financialRequest(clause)) return false;
      }
      // An omitted verb leaves another financial target unproven by a generic completion.
      if (
        required.size > 0 &&
        /(?<!\p{L})(?:бюджет\p{L}*|лимит\p{L}*|расход\p{L}*|покуп\p{L}*|budget\p{L}*|limit\p{L}*|expense\p{L}*)(?!\p{L})/iu.test(
          clause,
        )
      )
        return false;
      continue;
    }
    const removal = /(?<!\p{L})(?:удали|delete|remove)(?!\p{L})/iu.test(clause);
    if (/бюджет|лимит|budget|limit/iu.test(clause)) {
      required.add(removal ? 'delete_budget' : 'set_budget');
    } else if (/промпт|инструкци|prompt/iu.test(clause)) {
      required.add('set_custom_prompt');
    } else if (/настройк|валют\p{L}*\s+групп|setting|group\s+currency/iu.test(clause)) {
      required.add('update_group_setting');
    } else if (
      /категор|categor/iu.test(clause) &&
      !/расход|покуп|expense|запиши|внеси|record|save/iu.test(clause)
    ) {
      required.add('manage_category');
    } else if (removal) {
      required.add('delete_expense');
    } else if (/расход|покуп|expense|запиши|добавь|сохрани|внеси|record|save|add/iu.test(clause)) {
      required.add('add_expense');
    }
  }
  if (
    onlyNonMonetary &&
    (required.size === 0 ||
      [...required].some(
        (name) =>
          ![
            'render_table',
            'manage_category',
            'update_group_setting',
            'set_custom_prompt',
          ].includes(name),
      ))
  )
    return false;
  const successful = evidence.filter(
    (source) => source.success && FINANCIAL_TOOLS.has(source.name),
  );
  return required.size > 0
    ? [...required].every((name) => successful.some((source) => source.name === name))
    : !WRITE_REQUEST.test(userMessage) ||
        successful.some((source) => READ_ONLY_TOOL_NAMES[source.name] !== true);
}

function assertedWrites(text: string, userMessage: string): string[] {
  if (/^(?:готово|done)[!. ]*$/iu.test(text.trim())) return ['write'];
  const required = new Set<string>();
  for (const clause of text.split(/(?<=[.!?])\s+|[\n;,]+|\s+(?:и|and|а также)\s+/iu)) {
    if (clause.includes('?')) continue;
    const positive = clause
      .replace(
        /(?<!\p{L})(?:не\s+(?:запис|сохран|добав|вн[её]с|уч[её]л|учл|учт|созда|постав|отключ|удал|установ|обнов|измен)\p{L}*|not\s+(?:recorded|saved|added|entered|created|disabled|deleted|removed|set|updated|changed))/giu,
        '',
      )
      .replace(
        /(?<!\p{L})не\s+(?:зан[её]с(?:л[аои])?|занес[её]н(?:а|о|ы)?|зафиксирова(?:л(?:а|и)?|н(?:а|о|ы)?)|обнул(?:ил(?:а|и)?|[её]н(?:а|о|ы)?))(?!\p{L})/giu,
        '',
      )
      // Remove only the producer's complete display labels from mutation detection.
      // Monetary claims still need their matching source facts below.
      .replace(/^\s*Recorded spending in disabled budget categories:/u, '')
      .replace(/^(\s*Total )recorded(?= spending for all listed categories:)/u, '$1')
      .replace(
        /^(\s*[^:\n]+: )recorded( spending: [^\n]*)\[DISABLED\]( \| no active limit)$/u,
        '$1$2$3',
      )
      .replace(/(\| forecast unavailable: future-dated )recorded(?= spending$)/u, '$1')
      .replace(/^(\s*No budgets )set(?=(?: for \d{4}-\d{2})?\.$)/u, '$1');
    const saved =
      /(?<!\p{L})(?:запис(?:ал(?:а|и)?|ан(?:а|о|ы)?)|сохран(?:ил(?:а|и)?|[её]н(?:а|о|ы)?)|добав(?:ил(?:а|и)?|лен(?:а|о|ы)?)|вн[её]с(?:л[аои])?|внес[её]н(?:а|о|ы)?|зан[её]с(?:л[аои])?|занес[её]н(?:а|о|ы)?|зафиксирова(?:л(?:а|и)?|н(?:а|о|ы)?)|уч[её]л|учл[аои]|учт[её]н(?:а|о|ы)?|созда(?:л(?:а|и)?|н(?:а|о|ы)?)|recorded|saved|added|entered|created)(?!\p{L})/iu.test(
        positive,
      );
    const removed =
      /(?<!\p{L})(?:удал(?:ил(?:а|и)?|[её]н(?:а|о|ы)?)|deleted|removed)(?!\p{L})/iu.test(positive);
    const changed =
      /(?<!\p{L})(?:установ(?:ил(?:а|и)?|лен(?:а|о|ы)?)|постав(?:ил(?:а|и)?|лен(?:а|о|ы)?)|отключ(?:ил(?:а|и)?|[её]н(?:а|о|ы)?)|обнул(?:ил(?:а|и)?|[её]н(?:а|о|ы)?)|обнов(?:ил(?:а|и)?|л[её]н(?:а|о|ы)?)|измен(?:ил(?:а|и)?|[её]н(?:а|о|ы)?)|set|updated|changed|disabled)(?!\p{L})/iu.test(
        positive,
      );
    if (!saved && !removed && !changed) continue;
    let named = false;
    if (/расход|трат|expense/iu.test(positive)) {
      required.add(removed ? 'delete_expense' : 'add_expense');
      named = true;
    }
    if (/бюджет|лимит|budget/iu.test(positive)) {
      required.add(removed ? 'delete_budget' : 'set_budget');
      named = true;
    }
    if (/настройк|setting|валют\p{L}*\s+групп|group\s+currency/iu.test(positive)) {
      required.add('update_group_setting');
      named = true;
    }
    if (/промпт|инструкци|prompt/iu.test(positive)) {
      required.add('set_custom_prompt');
      named = true;
    }
    if (!named && /категор|categor/iu.test(positive)) {
      required.add('manage_category');
      named = true;
    }
    if (!named) {
      if (/бюджет|лимит|budget/iu.test(userMessage))
        required.add(removed ? 'delete_budget' : 'set_budget');
      else if (/настройк|setting/iu.test(userMessage)) required.add('update_group_setting');
      else required.add(removed ? 'delete_expense' : 'write');
    }
  }
  return [...required];
}

/** Finite nonfinancial paths; free prose in a financial/action context needs source rendering. */
function safeConversation(
  text: string,
  userMessage: string,
  evidence: readonly FinancialToolEvidence[],
): boolean {
  if (/\p{N}/u.test(text) || claims(text).length > 0) return false;
  if (!text.trim()) return true;
  const normalized = text.trim().replace(/^[^\p{L}]+/u, '');
  if (
    /^(?:спасибо|пожалуйста|всего доброго|до свидания|пока|thanks|thank you)[!., ]*$/iu.test(
      normalized,
    )
  )
    return true;
  if (/^(?:готово|хорошо|ок|okay|ok|done)[!. ]*$/iu.test(normalized)) {
    // Completed display/settings actions keep their acknowledgments. Monetary writes need
    // receipts because a generic completion cannot establish every requested occurrence.
    return completedRequestedWrites(userMessage, evidence, financialRequest(userMessage));
  }
  // Complete questions and general topic descriptions do not assert a financial result.
  if (
    /^(?:расход\s+(?:записан|сохран[её]н)|бюджет\s+(?:установлен|отключ[её]н)|операция\s+выполнена)\s*\?$/iu.test(
      normalized,
    ) ||
    /^(?:я веду (?:(?:личный|семейный) )?бюджет|(?:понедельник|вторник|среда|четверг|пятница|суббота|воскресенье) [—–-] (?:удобный|подходящий) день для проверки бюджета|(?:сотовая|мобильная) связь [—–-] категория расходов)[!. ]*$/iu.test(
      normalized,
    )
  )
    return true;
  const denied = normalized.match(
    /^(?:(расход|бюджет|операция)\s+)?не\s+(сохран[её]н[ао]?|сохранил[аи]?|записан[ао]?|записал[аи]?|вн[её]с(?:л[аои])?|внес[её]н[ао]?|уч[её]л|учл[аои]|учт[её]н[ао]?|зан[её]с(?:л[аои])?|занес[её]н[ао]?|зафиксирова(?:л[аи]?|н[ао]?)|обнул(?:ил[аи]?|[её]н[ао]?)|установлен[ао]?|установил[аи]?|поставлен[ао]?|поставил[аи]?|отключ[её]н[ао]?|отключил[аи]?|удал[её]н[ао]?|удалил[аи]?|выполнен[ао]?|выполнил[аи]?)[!. ]*$/iu,
  );
  const completed = evidence.filter(
    (source) =>
      source.success &&
      FINANCIAL_TOOLS.has(source.name) &&
      READ_ONLY_TOOL_NAMES[source.name] !== true,
  );
  if (denied) {
    const subject = denied[1]?.toLowerCase();
    const removal = /^удал/iu.test(denied[2] ?? '');
    const operation =
      subject === 'расход'
        ? removal
          ? 'delete_expense'
          : 'add_expense'
        : subject === 'бюджет'
          ? removal
            ? 'delete_budget'
            : 'set_budget'
          : null;
    // A different operation's receipt does not settle this explicitly named outcome.
    return operation
      ? !completed.some((source) => source.name === operation)
      : !(completed.length > 0 && completedRequestedWrites(userMessage, evidence));
  }
  if (
    /^(?:(?:остаток|результат|исход операции|сумма|remaining|result)\s+)?(?:пока\s+)?(?:неизвест(?:ен|на|но)?|не подтвержд[её]н[ао]?|недоступ(?:ен|на|но)|unknown|unavailable)[!. ]*$/iu.test(
      normalized,
    )
  ) {
    return !(
      /^исход операции\s/iu.test(normalized) &&
      completed.length > 0 &&
      completedRequestedWrites(userMessage, evidence)
    );
  }
  if (
    /^(?:(?:нет данных|недостаточно данных)(?: для ответа о (?:расходах|бюджете))?|не удалось подтвердить расч[её]ты|cannot verify|not enough data)[!. ]*$/iu.test(
      normalized,
    )
  )
    return true;
  const asksForHelp = /пример|помощ|как\s|умеешь|example|how\s|help/iu.test(userMessage);
  return (
    asksForHelp &&
    !CAUSE_WORDS.test(text) &&
    !NUMBER_WORDS.test(text) &&
    assertedWrites(text, userMessage).length === 0 &&
    text
      .split(/(?<=[.!?])\s+|\n+/u)
      .every((sentence) =>
        /^(?:(?:открой|выбери|используй)\s+(?:меню|настройки|валюту|категорию|команду\s+\/[a-z_]+)|напиши\s+(?:расход|сумму|категорию)|затем\s+подтверди\s+(?:категорию|валюту|запись)|я\s+умею\s+(?:вести\s+бюджет|записывать\s+расходы(?:\s+и\s+строить\s+прогнозы)?)|если\s+нужно\s+больше\s+деталей,\s+спроси|пример(?:\s+сообщения)?|например(?:,?\s+напиши)?|example(?:\s+message)?|(?:open|choose|use)\s+(?:the\s+)?(?:menu|settings|currency|category|\/[a-z_]+))[!., :]*$/iu.test(
          sentence.trim(),
        ),
      )
  );
}

function withoutSourceMetadata(text: string, sources: readonly FinancialToolEvidence[]): string {
  const counts = new Set(
    sources.flatMap((source) =>
      [
        ...source.output.matchAll(
          /(?:Count:\s*(?<count>\d+)\b|all\s+(?<all>\d+)\s+expenses?\b|\((?<parenthesized>\d+)\s+(?:expenses?|ops)\))/giu,
        ),
      ].map(
        (match) =>
          match.groups?.['count'] ?? match.groups?.['all'] ?? match.groups?.['parenthesized'],
      ),
    ),
  );
  return text.replace(
    /(\d+)\s*(?:расход(?:а|ов)?|операци(?:я|и|й)|expenses?|ops)(?!\p{L})/giu,
    (whole, count: string) => (counts.has(count) ? '' : whole),
  );
}

/** Equal numbers cannot establish equal meaning: only a complete direct quote is unambiguous. */
export function checkFinancialResponse(
  response: string,
  evidence: readonly FinancialToolEvidence[],
  userMessage = '',
  defaultCurrency = 'EUR',
): FinancialEvidenceVerdict {
  let text = plain(response);
  // Only a complete, sequential help list may omit its same-line numbering from prose checks.
  // A standalone monetary line or an arbitrary prefix remains part of the visible claim.
  const list = text
    .trim()
    .split('\n')
    .map((line) => line.match(/^[\t ]*(\d+)[.)][\t ]+(\S.*)$/u));
  if (list.every((line, index) => line && line[1] === String(index + 1))) {
    const help = list.map((line) => line?.[2] || '').join('\n');
    if (safeConversation(help, userMessage, evidence)) text = help;
  }
  // A requested, quoted input template describes syntax, not the user's actual finances.
  if (
    /^(?:покажи пример,? как записать расход|покажи пример записи расхода|как записать расход|show an example of (?:recording|adding) an expense|how to (?:record|add) an expense)[.?!]*$/iu.test(
      userMessage.trim(),
    ) &&
    /^(?:пример(?: сообщения)?|например,? напиши|example(?: message)?)[\s:]/iu.test(text.trim())
  ) {
    const templates = [...text.matchAll(/«[^»]*»|“[^”]*”|"[^"\n]*"/gu)];
    const outside = text.replace(/«[^»]*»|“[^”]*”|"[^"\n]*"/gu, '');
    if (
      templates.length > 0 &&
      templates.every(
        ([template]) =>
          new RegExp(
            `^[«“"]${NUMBER}(?:\\s+${CURRENCY_NAMES})?\\s+[\\p{L}][\\p{L}\\p{M} _-]{0,79}[»”"]$`,
            'iu',
          ).test(template) &&
          !DERIVED_WORDS.test(template) &&
          !/[+*/=×÷]/u.test(template),
      ) &&
      !DERIVED_WORDS.test(outside) &&
      !claims(outside).length &&
      !/\p{N}/u.test(outside)
    )
      text = outside;
  }
  const clarification = financialClarification(text);
  if (
    (clarification &&
      (clarification !== 'currency' || isCurrencyClarification(text, userMessage))) ||
    isBudgetSyntaxExample(text, userMessage) ||
    isCurrentDateReply(text, userMessage)
  ) {
    return { approved: true, financial: false, ambiguous: false, reason: '' };
  }
  const grounded = groundedCalculations(userMessage, evidence, defaultCurrency);
  const sources = evidence.filter(
    (item) =>
      item.success &&
      FINANCIAL_TOOLS.has(item.name) &&
      (item.name !== 'calculate' || grounded.has(item)),
  );
  // Preserve pure arithmetic authority as well as its verified inherited currency.
  const facts = sources.flatMap((source) => [
    ...factsFor(source),
    ...(source.name === 'calculate' ? grounded.get(source) || [] : []),
  ]);
  const writeClaims = assertedWrites(text, userMessage);
  const conversational = safeConversation(text, userMessage, evidence);
  const financialContext =
    financialRequest(userMessage) ||
    FINANCIAL_SUBJECT.test(text) ||
    sources.some((source) => !['get_categories', 'get_group_settings'].includes(source.name));
  const financial =
    (financialContext && !conversational) ||
    writeClaims.length > 0 ||
    /\p{N}/u.test(text) ||
    claims(text).length > 0 ||
    (NUMBER_WORDS.test(text) &&
      (DERIVED_WORDS.test(text) ||
        /трат|расход|динар|рубл|евро|доллар|подорож|подешев|раза|RSD|EUR|USD|spent|cost/iu.test(
          text,
        ))) ||
    (FORECAST_WORDS.test(text) && !UNKNOWN.test(text) && !conversational) ||
    /\d\s*[+*/=−-]\s*\d/u.test(text) ||
    (CAUSE_WORDS.test(text) &&
      (financialContext || /EUR|RSD|USD|расход|бюджет|курс|округл/iu.test(text)));
  const reject = (reason: string): FinancialEvidenceVerdict => ({
    approved: false,
    financial,
    ambiguous: true,
    reason,
  });
  if (!financial) return { approved: true, financial: false, ambiguous: false, reason: '' };
  const sourceIdentifiers = new Set(sources.flatMap((source) => identifiers(plain(source.output))));
  if (identifiers(text).some((identifier) => !sourceIdentifiers.has(identifier))) {
    return reject('An identifier or record date is not present in successful current-run results.');
  }
  // A finite completion claim is an operation acknowledgment even without monetary digits.
  if (
    /^(?:готово|хорошо|ок|okay|ok|done)[!. ]*$/iu.test(text.trim()) &&
    (!completedRequestedWrites(userMessage, sources, financialRequest(userMessage)) ||
      (/^(?:готово|done)[!. ]*$/iu.test(text.trim()) &&
        !sources.some((source) => READ_ONLY_TOOL_NAMES[source.name] !== true)))
  ) {
    return reject(
      'A generic acknowledgment cannot establish completion of the requested operation.',
    );
  }
  if (
    writeClaims.some(
      (claim) =>
        !sources.some((source) =>
          claim === 'write'
            ? READ_ONLY_TOOL_NAMES[source.name] !== true &&
              completedRequestedWrites(userMessage, sources)
            : source.name === claim,
        ),
    )
  ) {
    return reject('A completed operation is claimed without a successful current-run write.');
  }
  // A complete literal result keeps its scope, units and qualifiers without model arithmetic.
  if (sources.some((source) => isDirectQuote(source, text))) {
    return { approved: true, financial, ambiguous: false, reason: '' };
  }
  if (financialContext && !conversational && !/\p{N}/u.test(text) && claims(text).length === 0) {
    return reject('Free financial or action prose needs an authoritative source rendering.');
  }
  const sourcePeriods = new Set(sources.flatMap(periodsFor));
  const claimedPeriods = [...text.matchAll(/\b(\d{4}-\d{2})(?:-\d{2})?\b/gu)];
  if (claimedPeriods.some((match) => !sourcePeriods.has(match[1] ?? ''))) {
    return reject('The stated period is not present in the current-run source.');
  }
  // Matching identifiers, counts or dates alone cannot establish the action or row binding.
  // Every financial rewrite outside the finite conversational paths needs source rendering.
  let ambiguous = !conversational;
  const allCategories = [...new Set(facts.flatMap((fact) => fact.categories))];
  const partialData = sources.some(
    (item) =>
      item.name === 'get_expenses' &&
      /More pages|page\s+\d+\s+of\s+(?:[2-9]\b|\d{2,})/iu.test(item.output),
  );
  for (const sentence of text.split(/(?<=[.!?])\s+|\n+/u)) {
    if (!sentence.trim()) continue;
    const sentenceClaims = claims(sentence);
    // A direct quote keeps its complete context. Unquoted financial rewrites remain ambiguous.
    const direct = sources.some((source) => isDirectQuote(source, sentence));
    if (CAUSE_WORDS.test(sentence) && !direct)
      return reject('A financial causal explanation is not established by calculation results.');
    if (NUMBER_WORDS.test(sentence) && !direct) {
      return reject(
        'A numerical claim written in words must be quoted from an authoritative result.',
      );
    }
    if (
      FORECAST_WORDS.test(sentence) &&
      sentenceClaims.length === 0 &&
      !UNKNOWN.test(sentence) &&
      !direct
    ) {
      return reject('A forecast has no authoritative numerical result.');
    }
    for (const claim of sentenceClaims) {
      const role = roleAt(sentence, claim);
      const matching = facts.filter(
        (fact) =>
          claim.value === fact.value &&
          claim.unit === fact.unit &&
          scopeMatches(fact, sentence, allCategories),
      );
      const supported = matching.some((fact) =>
        role === 'record'
          ? fact.role === 'record' && fact.source === 'add_expense'
          : role === 'copy'
            ? true
            : fact.role === role ||
              (role === 'spent' && fact.role === 'total' && fact.source === 'get_expenses') ||
              (fact.role === 'calculated' && !(partialData && role === 'total')),
      );
      if (!supported)
        return reject(
          'A value, currency, calculation role or total scope lacks successful current-run evidence.',
        );
      if (!direct) ambiguous = true;
    }
    let withoutAmounts = sentence;
    for (const claim of [...sentenceClaims].reverse()) {
      withoutAmounts = withoutAmounts.slice(0, claim.start) + withoutAmounts.slice(claim.end);
    }
    const withoutIdentifiers = withoutAmounts
      .replace(/\b\d{4}-\d{2}(?:-\d{2})?\b/gu, '')
      .replace(/(?:\bID\s*:?\s*|#)\d+/giu, '');
    const withoutMetadata = withoutSourceMetadata(withoutIdentifiers, sources);
    if (/\p{N}/u.test(withoutMetadata)) {
      const bare = [
        ...withoutMetadata.matchAll(
          new RegExp(`(?<![\\p{L}\\p{N}_+.,-])${NUMBER}(?![\\p{L}\\p{N}_])`, 'gu'),
        ),
      ];
      if (
        bare.length === 0 ||
        bare.some(
          ([value]) =>
            !facts.some(
              (fact) =>
                fact.role === 'calculated' && fact.value === numberValue(value) && fact.unit === '',
            ),
        )
      ) {
        return reject('Unit-free arithmetic has no successful calculator result.');
      }
      if (!direct) ambiguous = true;
    }
    if (
      sentenceClaims.length === 0 &&
      DERIVED_WORDS.test(sentence) &&
      !UNKNOWN.test(sentence) &&
      !direct
    )
      ambiguous = true;
  }
  return { approved: true, financial, ambiguous, reason: '' };
}

type TableRole =
  | ClaimRole
  | 'category'
  | 'amount'
  | 'id'
  | 'date'
  | 'count'
  | 'currency'
  | 'text'
  | 'unsupported';
function tableRole(header: string): TableRole {
  const label = header
    .replace(new RegExp(`\\s*(?:\\(${CURRENCY_NAMES}\\)|${CURRENCY_NAMES})$`, 'iu'), '')
    .trim();
  if (/^(?:категория|category)$/iu.test(label)) return 'category';
  if (/^(?:id|идентификатор)$/iu.test(label)) return 'id';
  if (/^(?:дата|date)$/iu.test(label)) return 'date';
  if (/^(?:кол-?во|количество|count|ops)$/iu.test(label)) return 'count';
  if (/^(?:валюта|currency)$/iu.test(label)) return 'currency';
  if (/^(?:потрачено|spent)$/iu.test(label)) return 'spent';
  if (/^(?:лимит|limit|бюджет|budget)$/iu.test(label)) return 'limit';
  if (/^(?:остаток|remaining)$/iu.test(label)) return 'remaining';
  if (/^(?:прогноз|projected|forecast)$/iu.test(label)) return 'projected';
  if (/^(?:запас|runway)$/iu.test(label)) return 'runway';
  if (/^(?:процент|percent|%)$/iu.test(label)) return 'percentage';
  if (/^(?:в день|burn|per day)$/iu.test(label)) return 'burn';
  if (/^(?:результат|расч[её]т|result|calculation)$/iu.test(label)) return 'calculated';
  if (/^(?:итого|итог|total)$/iu.test(label)) return 'total';
  if (/^(?:сумма|amount)$/iu.test(label)) return 'amount';
  if (/^(?:описание|комментарий|примечание|статус|description|comment|note|status)$/iu.test(label))
    return 'text';
  return 'unsupported';
}

/** Tables bind each numeric cell to its source row and named column, never a global set of digits. */
export function checkFinancialTable(
  input: Record<string, unknown>,
  evidence: readonly FinancialToolEvidence[],
): boolean {
  const prepared = prepareTableInput({
    title: String(input['title'] || ''),
    markdown: String(input['markdown'] || ''),
    caption: input['caption'] == null ? undefined : String(input['caption']),
  });
  if (!prepared) return false;
  const visible = [
    prepared.title,
    prepared.caption || '',
    ...prepared.headers.map((cell) => cell.text),
    ...prepared.rows.flatMap((row) => row.map((cell) => cell.text)),
  ];
  // Financial parsing must not reinterpret text that the prepared table will display literally.
  if (visible.some((text) => plain(text) !== text)) return false;
  const sources = evidence.filter((source) => source.success && FINANCIAL_TOOLS.has(source.name));
  const context = [prepared.title, prepared.caption || ''].join('\n').trim();
  const contextVerdict = checkFinancialResponse(context, sources);
  const neutralTitle = /^(?:бюджеты|расходы|budgets|expenses)$/iu.test(context);
  if (
    (!contextVerdict.approved && !neutralTitle) ||
    (contextVerdict.ambiguous && claims(context).length > 0)
  )
    return false;
  const headers = prepared.headers.map((cell) => cell.text);
  const roles = headers.map(tableRole);
  if (roles.includes('unsupported')) return false;
  for (const role of ['category', 'id', 'currency'] as const) {
    if (roles.filter((column) => column === role).length > 1) return false;
  }
  const categoryIndex = roles.indexOf('category');
  const idIndex = roles.indexOf('id');
  const currencyIndex = roles.indexOf('currency');
  const sourceViews = sources.map((source) => {
    const periods = periodsFor(source);
    const facts = factsFor(source);
    const typed = source.facts !== undefined;
    const rows = new Map<string, Fact[]>();
    if (typed) {
      for (const fact of facts) {
        if (fact.row === undefined) continue;
        const sourceRow = plain(fact.row);
        const rowFacts = rows.get(sourceRow) || [];
        rowFacts.push(fact);
        rows.set(sourceRow, rowFacts);
      }
    } else {
      for (const sourceRow of plain(source.output).split('\n')) {
        rows.set(sourceRow, factsFor({ ...source, output: sourceRow }));
      }
    }
    return {
      periods,
      facts,
      typed,
      categoryFilter: categoriesFor(source),
      rows: [...rows].map(([sourceRow, rowFacts]) => ({
        sourceRow,
        fields: sourceRow.split('|').map((field) => field.trim()),
        rowFacts: rowFacts.map((fact) => ({
          ...fact,
          periods: fact.periods.length ? fact.periods : periods,
        })),
      })),
    };
  });
  const allCategories = [
    ...new Set(sourceViews.flatMap((source) => source.facts).flatMap((fact) => fact.categories)),
  ];
  const titleCategories = mentionedCategories(context, allCategories);
  for (const cells of prepared.rows) {
    const row = cells.map((cell) => cell.text);
    const category = categoryIndex >= 0 ? row[categoryIndex] || '' : '';
    const id = idIndex >= 0 ? row[idIndex] || '' : '';
    // The title may filter several categories; each row still binds to its own exact category.
    if (
      category &&
      titleCategories.length > 0 &&
      !titleCategories.some((named) => plain(named) === category)
    )
      return false;
    // Every field of one displayed row must bind to one authoritative source row.
    const supportedRow = sourceViews.some(({ periods, facts, typed, categoryFilter, rows }) => {
      if (!id && periods.length > 1) return false;
      const anonymous = !id && !category && titleCategories.length === 0;
      if (anonymous && categoryFilter.length > 0) return false;
      const sourceCategories = new Set(facts.flatMap((fact) => fact.categories));
      return rows.some(({ sourceRow, fields, rowFacts }) => {
        // An unlabeled row must retain the complete aggregate scope. A single category
        // needs a visible category or record identity, even when it is the only source row.
        if (
          anonymous &&
          rowFacts.some((fact) => {
            const categories = new Set(fact.categories);
            return (
              categories.size === 1 ||
              (categories.size > 0 &&
                (categories.size !== sourceCategories.size ||
                  [...sourceCategories].some((name) => !categories.has(name))))
            );
          })
        )
          return false;
        if (id) {
          if (!typed) {
            if (!sourceRow.startsWith(`[id:${id}]`) || (category && fields[1] !== category))
              return false;
          } else if (
            !rowFacts.some(
              (fact) =>
                String(fact.recordId) === id &&
                (!category ||
                  (fact.categories.length === 1 && plain(fact.categories[0] || '') === category)),
            )
          )
            return false;
        } else if (
          category &&
          (!typed
            ? !sourceRow.startsWith(`${category}:`)
            : !rowFacts.some(
                (fact) =>
                  fact.categories.length === 1 && plain(fact.categories[0] || '') === category,
              ))
        )
          return false;
        if (
          rowFacts.some(
            (fact) =>
              !scopeMatches(fact, `${context}\n${category}`, allCategories, category || context),
          )
        )
          return false;
        return row.every((cell, index) => {
          const role = roles[index];
          if (role === 'category') return Boolean(category) && cell === category;
          if (role === 'id')
            return (
              /^\d+$/u.test(cell) &&
              (!typed
                ? sourceRow.startsWith(`[id:${cell}]`)
                : rowFacts.some((fact) => String(fact.recordId) === cell))
            );
          if (role === 'date')
            return !typed
              ? sourceRow.match(/\b\d{4}-\d{2}-\d{2}\b/u)?.[0] === cell
              : rowFacts.some((fact) => fact.recordDate === cell);
          if (role === 'text') return !cell || fields.slice(3).some((field) => field === cell);
          if (role === 'currency')
            return (
              SUPPORTED_CURRENCIES.some((currency) => currency === cell.toUpperCase()) &&
              rowFacts.some((fact) => fact.unit === cell.toUpperCase())
            );
          if (role === 'count') return /^\d+$/u.test(cell) && sourceRow.includes(`(${cell} ops)`);
          let values = claims(cell);
          if (values.length === 0 && new RegExp(`^${NUMBER}$`, 'u').test(cell)) {
            const unit =
              currencyIndex >= 0
                ? row[currencyIndex]
                : headers[index]?.match(new RegExp(CURRENCY_NAMES, 'iu'))?.[0];
            if (unit) values = claims(`${cell} ${unit}`);
          }
          if (values.length !== 1) return false;
          // A monetary column contains one complete value, never unverified trailing prose.
          if (
            !new RegExp(`^${NUMBER}$`, 'u').test(cell) &&
            (values[0]?.start !== 0 || values[0]?.end !== cell.length)
          )
            return false;
          const value = values[0];
          if (
            !value ||
            (currencyIndex >= 0 &&
              value.unit !== '%' &&
              value.unit !== 'days' &&
              value.unit !== row[currencyIndex]?.toUpperCase())
          )
            return false;
          return rowFacts.some(
            (fact) =>
              fact.value === value.value &&
              fact.unit === value.unit &&
              (role === fact.role ||
                (role === 'amount' &&
                  fact.source === 'get_expenses' &&
                  ['record', 'spent', 'total'].includes(fact.role)) ||
                (role === 'total' && fact.source === 'get_expenses' && fact.role === 'spent')),
          );
        });
      });
    });
    if (!supportedRow) return false;
  }
  return true;
}

function compactOutput(entry: FinancialToolEvidence): string {
  const output = plain(entry.output);
  if (entry.name === 'get_group_settings') {
    // The full custom prompt is an opaque tail and may itself contain forged setting lines.
    // Its preview is also user-authored instructions, not a financial source for fallback.
    return (
      output
        .split('Custom prompt full text:')[0]
        ?.split('\n')
        .filter((line) => !line.includes('(custom_prompt):'))
        .join('\n')
        .trim() || ''
    );
  }
  const categories = categoriesFor(entry);
  const scope = categories.length > 0 ? `Категории: ${categories.join(', ')}\n` : '';
  if (/^Expense (?:added|updated):/u.test(output) && output.length > 1800) {
    const amount = claims(output)[0];
    const date = output.match(/\b\d{4}-\d{2}-\d{2}\b/u)?.[0];
    const id = output.match(/\bID\s*:\s*\d+/iu)?.[0];
    if (amount && id) {
      return [
        `Расход сохранён: ${output.slice(amount.start, amount.end)}`,
        date,
        id,
        'Подробное описание опущено.',
      ]
        .filter(Boolean)
        .join('\n');
    }
  }
  if (entry.name === 'calculate') {
    const expression = parseToolInput(entry.input)?.['expression'];
    return typeof expression === 'string'
      ? `Расчёт: ${expression}\n${output}`
      : `Результат калькулятора: ${output}`;
  }
  return scope + output;
}

/** Display-only side effects do not change the financial database. Unknown sync outcomes do. */
export function invalidatesFinancialReads(name: string, result: ToolResult): boolean {
  if (name === 'render_table' || name === 'send_feedback') return false;
  if (READ_ONLY_TOOL_NAMES[name] === true) {
    return SYNCING_READ_TOOL_NAMES[name] === true && result.dataChanged !== false;
  }
  return result.dataChanged !== false;
}

/** Calculator output retains selected units and authored occurrence dependencies transitively. */
function groundedCalculations(
  userMessage: string,
  evidence: readonly FinancialToolEvidence[],
  defaultCurrency: string,
): Map<FinancialToolEvidence, Fact[]> {
  const authored = providedNumbers(
    normalizeUserNumberText(plain(userMessage), 'calculation', defaultCurrency),
  );
  const origins = new Map<NumberClaim, ReadonlySet<string>>(
    authored.map((claim, index) => [claim, new Set([`literal:${index}`])]),
  );
  const known: NumberClaim[] = [
    // A coincident report value cannot replace the unit of a compatible authored operand.
    ...authored,
    ...evidence
      .filter(
        (item) => item.success && item.name !== 'calculate' && !AUXILIARY_READS.has(item.name),
      )
      .flatMap(factsFor),
  ];
  const grounded = new Map<FinancialToolEvidence, Fact[]>();
  for (const source of evidence) {
    if (!source.success || source.name !== 'calculate') continue;
    const expression = parseToolInput(source.input)?.['expression'];
    if (typeof expression !== 'string') continue;
    const normalized = normalizeCalculationExpression(expression);
    if (normalized === null) continue;
    const operandText = normalized.replace(/[+*/×-]/gu, (operator) => ` ${operator} `);
    const operands = providedNumbers(operandText).sort((left, right) => left.start - right.start);
    const outputs = factsFor(source);
    if (!operands.length || !outputs.length) continue;
    const resultUnit = outputs[0]?.unit || '';
    const operators = operands.map((operand, index) => {
      const previous = operands[index - 1];
      return previous
        ? operandText.slice(previous.end, operand.start).trim().replace('×', '*')
        : '';
    });
    const scaled = userScaleOperands(plain(userMessage), operandText, operands);
    const usedOrigins = new Set<string>();
    const selectedScalePairs = new Set<string>();
    const selected: NumberClaim[] = [];
    const normalizedPercentTerms = new Set<number>();
    const compatible = (value: NumberClaim, operand: NumberClaim) =>
      operand.unit
        ? value.unit === operand.unit || (!value.unit && operand.unit === defaultCurrency)
        : !normalizeCurrencyCode(value.unit) || !resultUnit || value.unit === resultUnit;
    for (const [index, operand] of operands.entries()) {
      // Only this exact multiplicative term supplies the conventional denominator.
      // A /100 in another term cannot normalize a percentage elsewhere in the expression.
      const start = index - 2;
      const left = selected[start];
      const right = selected[start + 1];
      if (
        operand.value === '100' &&
        !operand.unit &&
        left &&
        right &&
        operators[index - 1] === '*' &&
        operators[index] === '/' &&
        (start === 0 || /^[+-]$/u.test(operators[start] || '')) &&
        (index === operands.length - 1 || /^[+-]$/u.test(operators[index + 1] || '')) &&
        (left.unit === '%') !== (right.unit === '%')
      ) {
        normalizedPercentTerms.add(start);
        selected.push(operand);
        continue;
      }
      const scale = scaled.find(
        (value) =>
          value.start === operand.start &&
          value.end === operand.end &&
          compatible(value, operand) &&
          (!usedOrigins.has(`scale:${value.sourceIndex}`) ||
            selectedScalePairs.has(`scale:${value.sourceIndex}`)),
      );
      if (scale) {
        const origin = `scale:${scale.sourceIndex}`;
        usedOrigins.add(origin);
        selectedScalePairs.add(origin);
        selected.push(scale);
        continue;
      }
      const match = known.find(
        (value) =>
          value.value === operand.value &&
          compatible(value, operand) &&
          [...(origins.get(value) || [])].every((origin) => !usedOrigins.has(origin)),
      );
      if (!match) break;
      for (const origin of origins.get(match) || []) usedOrigins.add(origin);
      selected.push(match);
    }
    if (selected.length !== operands.length) continue;
    const units = selected.map((value, index) =>
      normalizeCurrencyCode(operands[index]?.unit) && normalizeCurrencyCode(resultUnit)
        ? resultUnit
        : value.unit,
    );
    // This follows only the existing flat calculator grammar, not symbolic algebra.
    // Explicit counts, durations and ratios never obtain the default monetary unit.
    const combine = (left: string, right: string, operator: string): string | null => {
      if (operator === '+' || operator === '-') {
        if (!left || !right || left === right) return left || right;
        return null;
      }
      if (operator === '*') {
        if (!left || !right) return left || right;
        if (left === '%' || right === '%') return left === '%' && right === '%' ? '%' : null;
        if (normalizeCurrencyCode(left) && normalizeCurrencyCode(right)) return null;
        if (normalizeCurrencyCode(left)) return left;
        if (normalizeCurrencyCode(right)) return right;
        return left === right ? left : 'number';
      }
      if (operator === '/') {
        if (!right || right === 'count' || right === 'days') return left;
        if (left === right) return 'number';
        return null;
      }
      return null;
    };
    const last = operands.length - 1;
    const nativePercent =
      normalized.trim().endsWith('%') &&
      /^[+-]$/u.test(operators[last] || '') &&
      selected[last]?.unit === '%';
    const length = nativePercent ? last : operands.length;
    let total: string | null = null;
    let valid = true;
    for (let start = 0; start < length; ) {
      let end = start + 1;
      while (end < length && !/^[+-]$/u.test(operators[end] || '')) end++;
      let term: string | null = units[start] || '';
      if (normalizedPercentTerms.has(start) && end === start + 3) {
        term = units[start] === '%' ? units[start + 1] || '' : units[start] || '';
      } else {
        for (let index = start + 1; index < end && term !== null; index++) {
          term = combine(term, units[index] || '', operators[index] || '');
        }
      }
      if (term === null) {
        valid = false;
        break;
      }
      total = total === null ? term : combine(total, term, operators[start] || '');
      if (total === null) {
        valid = false;
        break;
      }
      start = end;
    }
    if (!valid || total === null) continue;
    const inheritedUnit = total || normalizeCurrencyCode(defaultCurrency);
    if (!inheritedUnit || (resultUnit && resultUnit !== inheritedUnit)) continue;
    const typedOutputs = outputs.map((output) => ({ ...output, unit: inheritedUnit }));
    // Cloned inherited-currency facts retain the same roots as explicitly typed results.
    for (const output of typedOutputs) origins.set(output, new Set(usedOrigins));
    known.push(...typedOutputs);
    grounded.set(source, typedOutputs);
  }
  return grounded;
}

/** Only an explicit reference lets stored amounts become inputs to a new monetary write. */
function requestsSourceAmounts(userMessage: string): boolean {
  const text = plain(userMessage);
  if (
    /(?<!\p{L})(?:не|do not|don't)\s+(?:копир\p{L}*|повтор\p{L}*|перенос\p{L}*|copy|repeat|transfer)(?!\p{L})/iu.test(
      text,
    )
  )
    return false;
  return (
    /(?<!\p{L})(?:скопируй|копируй|повтори|перенеси|продублируй)(?!\p{L})/iu.test(text) ||
    /^\s*(?:(?:please|can you|could you|would you)\s+)?(?:copy|repeat|duplicate|transfer)(?!\p{L})/iu.test(
      text,
    ) ||
    /(?<!\p{L})(?:(?:из|по|на\s+основе)\s+(?:сохран[её]нн\p{L}*\s+)?(?:запис\p{L}*|отч[её]т\p{L}*|банк\p{L}*|выписк\p{L}*|квитанци\p{L}*|чек\p{L}*)|как\s+в\s+прошлый\s+раз|(?:отсутствующ|неучт[её]нн)\p{L}*\s+расход\p{L}*|from\s+(?:(?:the|a)\s+)?(?:record|report|bank|statement|receipt|budget)|same\s+as\s+last\s+time|missing\s+expenses?)(?!\p{L})/iu.test(
      text,
    ) ||
    /(?<!\p{L})(?:удвой|утрой|увеличь|уменьши|раздели|умножь|вычисли|посчитай|calculate|compute|double|multiply|divide)\s+[^\n.!?]{0,120}(?:бюджет\p{L}*|лимит\p{L}*|остаток|баланс|budget|limit|remaining|balance)(?!\p{L})/iu.test(
      text,
    )
  );
}

/** Validate monetary arguments before a write can turn a model's guess into a real receipt. */
export function monetaryInputError(
  name: string,
  input: Record<string, unknown>,
  userMessage: string,
  evidence: readonly FinancialToolEvidence[],
  defaultCurrency: string,
  selectedCurrency: string | null = null,
  currencyRequired = false,
): string | null {
  if (name !== 'add_expense' && name !== 'set_budget') return null;
  if (currencyRequired)
    return 'Not run: currency is ambiguous. Ask the user for an explicit currency.';
  const items = Array.isArray(input['items']) ? input['items'] : [input];
  const given = providedNumbers(normalizeUserNumberText(plain(userMessage), 'copied'));
  const monetaryCurrency = selectedCurrency || defaultCurrency;
  const sourceAmountsRequested = requestsSourceAmounts(userMessage);
  // Without a source reference, even calculate must be rooted in authored operands.
  // Merely restating an unrelated record through calculate cannot supply a missing price.
  const calculationEvidence = sourceAmountsRequested
    ? evidence
    : evidence.filter((item) => item.name === 'calculate');
  const facts = [
    ...(sourceAmountsRequested
      ? evidence
          .filter(
            (item) => item.success && item.name !== 'calculate' && !AUXILIARY_READS.has(item.name),
          )
          .flatMap(factsFor)
      : []),
    ...[
      ...groundedCalculations(userMessage, calculationEvidence, monetaryCurrency).values(),
    ].flat(),
  ];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue; // The tool owns ordinary schema validation.
    const value = item as Record<string, unknown>;
    if (Array.isArray(value['items'])) return 'Not run: nested monetary batches are not supported.';
    if (typeof value['amount'] !== 'number' || !Number.isFinite(value['amount'])) {
      return 'Not run: the monetary amount must be a finite number.';
    }
    const amount = new Big(value['amount']).toString();
    const requestedCurrency =
      name === 'set_budget' && value['currency'] !== undefined
        ? value['currency']
        : value['currency'] || defaultCurrency;
    const currency = normalizeCurrencyCode(requestedCurrency);
    if (!currency) return 'Not run: the monetary currency must be a supported code.';
    if (
      name === 'set_budget' &&
      amount === '0' &&
      requestsBudgetDisable(plain(userMessage), value['category'])
    )
      continue;
    const copied = given.some(
      (claim) =>
        claim.value === amount &&
        (claim.unit === currency || (!claim.unit && currency === monetaryCurrency)),
    );
    const computed = facts.some(
      (fact) =>
        fact.value === amount &&
        fact.unit === currency &&
        (fact.role === 'calculated' ||
          fact.role === 'record' ||
          fact.role === 'limit' ||
          fact.role === 'source_amount'),
    );
    if (!copied && !computed) {
      if (
        selectedCurrency &&
        currency !== selectedCurrency &&
        given.some((claim) => claim.value === amount && !claim.unit)
      )
        return 'Not run: currency must match the user clarification.';
      return 'Not run: the monetary amount must be copied from the user or a successful current-run source. Call calculate before submitting a derived amount.';
    }
  }
  return null;
}

function boundedRead(output: string, limit = 6000): string {
  // Preserve complete scope/total headers and rows; omissions are explicit, never a new subtotal.
  if (output.length <= limit) return output;
  const kept: string[] = [];
  let size = 0;
  for (const line of output.split('\n')) {
    if (size + line.length > Math.max(0, limit - 60)) {
      kept.push('Остальные подробности можно запросить отдельно.');
      break;
    }
    kept.push(line);
    size += line.length + 1;
  }
  return kept.join('\n');
}

function bankExpenseAmounts(name: string, result: ToolResult): FinancialToolEvidence['amounts'] {
  if (
    !Array.isArray(result.data) ||
    (name !== 'find_missing_expenses' && name !== 'get_bank_transactions')
  )
    return undefined;
  return result.data.flatMap((raw) => {
    if (!raw || typeof raw !== 'object') return [];
    const row = raw as Record<string, unknown>;
    const amount = row['amount'];
    const currency = String(row['currency'] || '').toUpperCase();
    if (
      typeof amount !== 'number' ||
      !Number.isFinite(amount) ||
      !SUPPORTED_CURRENCIES.some((supported) => supported === currency)
    )
      return [];
    if (name === 'get_bank_transactions' && row['sign_type'] !== 'debit') return [];
    return [{ value: new Big(amount).abs().toString(), currency }];
  });
}

/** Balances are signed arithmetic inputs, never copied expense amounts. */
function bankBalanceFacts(
  name: string,
  result: ToolResult,
): readonly FinancialSourceFact[] | undefined {
  if (name !== 'get_bank_balances' || !Array.isArray(result.data)) return undefined;
  return result.data.flatMap((raw) => {
    if (!raw || typeof raw !== 'object') return [];
    if (!('balance' in raw) || !('currency' in raw)) return [];
    const balance = raw.balance;
    const currency = typeof raw.currency === 'string' ? raw.currency.toUpperCase() : '';
    if (
      typeof balance !== 'number' ||
      !Number.isFinite(balance) ||
      !SUPPORTED_CURRENCIES.some((supported) => supported === currency)
    )
      return [];
    return [
      { value: new Big(balance).toString(), currency, role: 'copy', categories: [], periods: [] },
    ];
  });
}

function sourceOutput(name: string, result: ToolResult): string {
  if (!Array.isArray(result.data) || !name.startsWith('get_bank_'))
    return toolResultContent(result);
  const fields =
    name === 'get_bank_balances'
      ? ['bank_name', 'account_title', 'balance', 'currency', 'type', 'hidden']
      : [
          'id',
          'date',
          'merchant',
          'amount',
          'currency',
          'category_suggestion',
          'status',
          'sign_type',
        ];
  const rows = result.data.map((row) => {
    if (!row || typeof row !== 'object') return JSON.stringify(row);
    return fields
      .filter((key) => key in row)
      .map((key) => {
        const value = (row as Record<string, unknown>)[key];
        return key === 'id' ? `ID: ${String(value)}` : `${key}: ${String(value)}`;
      })
      .join(' | ');
  });
  return [result.summary || result.output, ...rows].filter(Boolean).join('\n') || 'No records.';
}

const FINANCIAL_RECEIPTS = new Set([
  'add_expense',
  'set_budget',
  'delete_expense',
  'delete_budget',
  'sync_from_sheets',
  'sync_budgets',
  'manage_recurring_pattern',
]);
const AUXILIARY_READS = new Set(['get_categories', 'get_group_settings']);
type FailurePhase = 'rejected' | 'failed' | 'unknown';
/** Runtime-owned reference to one attempted operation; equal arguments do not imply identity. */
export interface FinancialOperationIdentity {
  readonly name: string;
  readonly rawKey: string;
}
/** A selected known-not-run occurrence or partial-batch slot may link its next attempt. */
export interface FinancialEvidenceOperation {
  readonly attempt: FinancialOperationIdentity;
  readonly retryOf?: FinancialOperationIdentity;
  readonly children?: readonly FinancialEvidenceOperation[];
}
interface FailedAttempt {
  evidence: FinancialToolEvidence;
  phase: FailurePhase;
  occurrence?: FinancialOperationIdentity;
}
function normalizedInput(input: string): string {
  const parsed = parseToolInput(input);
  return parsed ? canonicalJson(parsed) : input;
}
/** Currency spelling alone cannot identify an occurrence; the explicit retry reference does. */
function normalizeRetryCurrency(name: string, input: string): string {
  if (name !== 'add_expense' && name !== 'set_budget') return input;
  const parsed = parseToolInput(input);
  const currency = parsed?.['currency'];
  if (typeof currency !== 'string') return input;
  const code = normalizeCurrencyCode(currency);
  if (!code) return input;
  return canonicalJson({ ...parsed, currency: code });
}
function correctedRejection(name: string, previous: string, current: string): boolean {
  const before = parseToolInput(previous);
  const after = parseToolInput(current);
  // A malformed input has no reliable operation identity; a different success cannot resolve it.
  if (!before) return false;
  if (!after) return false;
  if (operationItems(name, before) || operationItems(name, after)) return false;
  const fields = [
    'comment',
    'amount',
    'currency',
    'category',
    'expense_id',
    'pattern_id',
    'setting',
    'name',
    'action',
    'date',
    'month',
  ];
  return fields.every((field) => {
    const value = before[field];
    if (value === undefined || value === '') return true;
    if (after[field] === undefined) return false;
    if (
      field === 'amount' &&
      (typeof value !== 'number' ||
        !Number.isFinite(value) ||
        value < 0 ||
        (name === 'add_expense' && value === 0))
    )
      return true;
    if (field === 'currency') {
      const currency = normalizeCurrencyCode(value);
      return currency === null || currency === normalizeCurrencyCode(after[field]);
    }
    return value === after[field];
  });
}

function failureLabel(entry: FinancialToolEvidence): string {
  const category = parseToolInput(entry.input)?.['category'];
  return typeof category === 'string'
    ? `${entry.name}; категория: ${category.slice(0, 80)}`
    : entry.name;
}
function failureText(error: string): string {
  if (error.startsWith('Not run: this expense creation is ambiguous'))
    return 'После сбоя следующая запись неоднозначна. Дополнительный расход не сохранён; подтверждённые записи перечислены выше.';
  if (error.startsWith('Not run: an earlier expense outcome is unknown'))
    return 'Исход предыдущего расхода неизвестен. Новые расходы в этом ответе не записывались; нужно сверить записи и таблицу.';
  if (error.startsWith('Not run: this operation target has an unknown'))
    return 'Исход предыдущей операции неизвестен. Одного локального чтения недостаточно, чтобы безопасно повторить удалённую запись.';
  if (error.startsWith('TOOL_SCHEMA_NOT_EXPOSED:'))
    return 'Инструмент ещё не был готов к выполнению операции.';
  if (error.startsWith('Not run: the monetary amount'))
    return 'Сумма не подтверждена. Для расчётной суммы нужен калькулятор; операция не выполнялась.';
  return error;
}

/** Current financial facts are separate from receipts, acknowledgments and unresolved operations. */
export class FinancialEvidence {
  private readonly reads = new Map<string, FinancialToolEvidence>();
  private readonly receipts: FinancialToolEvidence[] = [];
  private readonly acknowledgments = new Map<string, FinancialToolEvidence>();
  private readonly failures = new Map<number, FailedAttempt>();
  private failureSequence = 0;
  private roundFailures: ReadonlySet<number> | null = null;
  private readonly stableCalculations = new Set<FinancialToolEvidence>();

  constructor(
    private readonly userMessage = '',
    private readonly defaultCurrency = 'EUR',
  ) {}

  clear(): void {
    this.reads.clear();
    this.receipts.length = 0;
    this.acknowledgments.clear();
    this.failures.clear();
    this.stableCalculations.clear();
    this.failureSequence = 0;
    this.roundFailures = null;
  }

  /** Only earlier rounds supply retry slots; calls requested together keep separate outcomes. */
  beginToolRound(): void {
    this.roundFailures = new Set(this.failures.keys());
  }

  /** User/receipt arithmetic is immutable; stored-data reads and dependent arithmetic are not. */
  invalidateMutableReads(): void {
    for (const [key, entry] of this.reads) {
      if (!this.stableCalculations.has(entry)) this.reads.delete(key);
    }
  }

  private storeFailure(
    name: string,
    input: string,
    error: string,
    phase: FailurePhase,
    occurrence?: FinancialOperationIdentity,
  ): void {
    this.failures.set(++this.failureSequence, {
      evidence: { name, input, output: error, success: false },
      phase,
      ...(occurrence?.name === name && occurrence.rawKey === `${name}:${input}`
        ? { occurrence }
        : {}),
    });
  }

  private rejectedRetry(name: string, input: string): FinancialOperationIdentity | undefined {
    for (const [key, failure] of this.failures) {
      if (
        this.roundFailures?.has(key) &&
        failure.phase === 'rejected' &&
        failure.occurrence !== undefined &&
        failure.evidence.name === name &&
        normalizeRetryCurrency(name, failure.evidence.input) === normalizeRetryCurrency(name, input)
      )
        return failure.occurrence;
    }
    return undefined;
  }

  private correctKnownRetry(
    name: string,
    input: string,
    operation: FinancialEvidenceOperation | undefined,
    priorFailures: ReadonlySet<number>,
  ): void {
    const previous = operation?.retryOf;
    const current = operation?.attempt;
    const key = `${name}:${input}`;
    if (
      !previous ||
      !current ||
      current === previous ||
      current.name !== name ||
      previous.name !== name ||
      current.rawKey !== key
    )
      return;
    for (const [failedKey, failure] of this.failures) {
      if (
        priorFailures.has(failedKey) &&
        failure.phase !== 'unknown' &&
        failure.occurrence === previous &&
        failure.evidence.name === name &&
        previous.rawKey === `${name}:${failure.evidence.input}` &&
        normalizeRetryCurrency(name, failure.evidence.input) === normalizeRetryCurrency(name, input)
      ) {
        this.failures.delete(failedKey);
        return;
      }
    }
  }

  recordFailure(
    name: string,
    input: string,
    error: string,
    phase: FailurePhase = 'rejected',
    operation?: FinancialEvidenceOperation,
  ): void {
    if (
      name === 'render_table' ||
      READ_ONLY_TOOL_NAMES[name] === true ||
      !FINANCIAL_TOOLS.has(name)
    )
      return;
    const canonical = normalizedInput(input);
    const parsed = parseToolInput(input);
    const children = parsed ? operationItems(name, parsed) : null;
    const priorFailures = new Set(this.failures.keys());
    for (const [index, child] of (children || [parsed]).entries()) {
      const childInput = child ? canonicalJson(child) : canonical;
      const specified = children ? operation?.children?.[index] : operation;
      const attempt = specified?.attempt ?? { name, rawKey: `${name}:${childInput}` };
      const retryOf = specified?.retryOf ?? this.rejectedRetry(name, childInput);
      this.correctKnownRetry(
        name,
        childInput,
        { attempt, ...(retryOf ? { retryOf } : {}) },
        priorFailures,
      );
      this.storeFailure(name, childInput, error, phase, attempt);
    }
  }

  record(
    name: string,
    input: string,
    result: ToolResult,
    operation?: FinancialEvidenceOperation,
  ): void {
    // Only failures from earlier calls are eligible for correction. A successful sibling in
    // this same batch is a distinct occurrence, even when all its fields are identical.
    this.recordResult(name, input, result, new Set(this.failures.keys()), operation);
  }

  private recordResult(
    name: string,
    input: string,
    result: ToolResult,
    priorFailures: ReadonlySet<number>,
    operation?: FinancialEvidenceOperation,
  ): void {
    if (invalidatesFinancialReads(name, result)) this.invalidateMutableReads();
    const canonical = normalizedInput(input);
    const key = `${name}:${canonical}`;
    const previous = this.reads.get(key);
    if (previous) this.stableCalculations.delete(previous);
    this.reads.delete(key);
    if (!FINANCIAL_TOOLS.has(name)) return;
    if (result.items) {
      const parent = parseToolInput(input) || {};
      for (const [index, child] of result.items.entries())
        this.recordResult(
          name,
          canonicalJson(operationItemInput(name, parent, child.input)),
          child.result,
          priorFailures,
          operation?.children?.[index],
        );
      return;
    }
    if (!result.success) {
      if (name === 'render_table' || READ_ONLY_TOOL_NAMES[name] === true) return;
      const phase = result.operationNotRun
        ? 'rejected'
        : result.dataChanged === false
          ? 'failed'
          : 'unknown';
      // A rejected parent still represents every requested child occurrence. Correcting one
      // child cannot erase its remaining siblings, including an oversized rejected batch.
      const parsed = parseToolInput(input);
      const children = parsed ? operationItems(name, parsed) : null;
      for (const [index, child] of (children || [parsed]).entries()) {
        const childInput = child ? canonicalJson(child) : canonical;
        const childOperation = children ? operation?.children?.[index] : operation;
        const attempt = childOperation?.attempt ?? { name, rawKey: `${name}:${childInput}` };
        const retryOf = childOperation?.retryOf ?? this.rejectedRetry(name, childInput);
        this.correctKnownRetry(
          name,
          childInput,
          { attempt, ...(retryOf ? { retryOf } : {}) },
          priorFailures,
        );
        this.storeFailure(name, childInput, result.error || 'Operation failed.', phase, attempt);
      }
      return;
    }
    this.correctKnownRetry(name, canonical, operation, priorFailures);
    for (const [failedKey, attempt] of this.failures) {
      if (
        operation?.retryOf ||
        !priorFailures.has(failedKey) ||
        (this.roundFailures !== null && !this.roundFailures.has(failedKey)) ||
        attempt.phase === 'unknown' ||
        attempt.evidence.name !== name
      )
        continue;
      const corrected =
        attempt.phase === 'failed'
          ? attempt.evidence.input === canonical
          : correctedRejection(name, attempt.evidence.input, canonical);
      if (corrected) {
        this.failures.delete(failedKey);
        break;
      }
    }
    const output = sourceOutput(name, result);
    if (!output) return;
    const amounts = bankExpenseAmounts(name, result);
    const facts = result.financialFacts ?? bankBalanceFacts(name, result);
    const item: FinancialToolEvidence = {
      name,
      input: canonical,
      output,
      success: true,
      ...(amounts === undefined ? {} : { amounts }),
      ...(facts === undefined ? {} : { facts }),
    };
    if (READ_ONLY_TOOL_NAMES[name] === true) {
      this.reads.set(key, item);
      if (name === 'calculate') {
        const immutable = [...this.receipts, ...this.stableCalculations, item];
        if (groundedCalculations(this.userMessage, immutable, this.defaultCurrency).has(item))
          this.stableCalculations.add(item);
      }
    } else if (FINANCIAL_RECEIPTS.has(name)) this.receipts.push(item);
    else this.acknowledgments.set(key, item);
  }

  current(): FinancialToolEvidence[] {
    const current = [...this.receipts, ...this.acknowledgments.values(), ...this.reads.values()];
    const grounded = groundedCalculations(this.userMessage, current, this.defaultCurrency);
    return current.filter((entry) => entry.name !== 'calculate' || grounded.has(entry));
  }
  /** Publication uses the same authored request currency as stored calculation authority. */
  checkResponse(response: string, userMessage = this.userMessage): FinancialEvidenceVerdict {
    return checkFinancialResponse(response, this.current(), userMessage, this.defaultCurrency);
  }

  hasReceipts(): boolean {
    return this.receipts.length > 0;
  }
  hasCompletedOperations(): boolean {
    return this.receipts.length > 0 || this.acknowledgments.size > 0;
  }
  hasFailures(): boolean {
    return this.failures.size > 0;
  }

  /** A single unexecuted monetary preflight can ask a question without concealing another outcome. */
  rejectedOperationClarification(response: string, userMessage = this.userMessage): string | null {
    if (this.failures.size !== 1 || this.hasCompletedOperations()) return null;
    const failure = [...this.failures.values()][0];
    if (
      !failure ||
      failure.phase !== 'rejected' ||
      !['add_expense', 'set_budget'].includes(failure.evidence.name) ||
      !failure.evidence.output.startsWith('Not run:') ||
      !parseToolInput(failure.evidence.input)
    )
      return null;
    const text = plain(response).trim();
    if (!financialClarification(text)) return null;
    const verdict = this.checkResponse(text, userMessage);
    return verdict.approved && !verdict.financial && !verdict.ambiguous
      ? neutralizeHtml(text)
      : null;
  }

  /** Every completed financial mutation stays visible; display/settings acknowledgments need no prefix. */
  withReceipts(response: string): string {
    if (this.hasFailures()) return this.fallback();
    const shown = new Set(identifiers(plain(response)));
    const missing = this.receipts.filter((receipt) => {
      const ids = identifiers(plain(receipt.output)).filter((identifier) =>
        identifier.startsWith('ID:'),
      );
      return ids.length > 0
        ? ids.some((id) => !shown.has(id))
        : !plain(response).includes(plain(receipt.output));
    });
    return missing.length > 0
      ? missing.map((receipt) => neutralizeHtml(compactOutput(receipt))).join('\n\n') +
          '\n\n' +
          response
      : response;
  }

  /** Bound read-only context as a whole; real receipts and unresolved operations are never dropped. */
  fallback(): string {
    const eligible = new Set(this.current());
    const reads = [...this.reads.values()].filter((entry) => eligible.has(entry));
    const primary = reads.filter((entry) => !AUXILIARY_READS.has(entry.name));
    const selected = (primary.length ? primary : reads).reverse();
    const readBlocks: string[] = [];
    let remaining = 6000;
    for (const entry of selected) {
      if (remaining < 100) {
        readBlocks.push('Остальные подробности можно запросить отдельно.');
        break;
      }
      const block = boundedRead(compactOutput(entry), remaining);
      readBlocks.push(block);
      remaining -= block.length + 2;
    }
    const blocks = [
      ...this.receipts.map(compactOutput),
      ...[...this.acknowledgments.values()].map(compactOutput),
      ...readBlocks,
      ...[...this.failures.values()].map(({ evidence: entry, phase }) => {
        const status =
          phase === 'unknown'
            ? 'Исход операции не подтверждён'
            : phase === 'rejected' && !parseToolInput(entry.input)
              ? 'Вызов инструмента отклонён; операция не определена'
              : 'Операция не выполнена';
        return `${status} (${failureLabel(entry)}): ${boundedRead(failureText(entry.output), 600)}`;
      }),
    ]
      .filter(Boolean)
      .map((block) => neutralizeHtml(plain(block)));
    return blocks.length > 0
      ? blocks.join('\n\n')
      : 'Не получилось подтвердить расчёты инструментом. Попробуй спросить ещё раз.';
  }
}
