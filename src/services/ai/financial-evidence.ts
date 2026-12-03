/** Current-run financial evidence distinguishes complete source quotes from ambiguous rewrites. */
import Big from 'big.js';
import { SUPPORTED_CURRENCIES } from '../../config/constants';
import { neutralizeHtml, stripAllHtml } from '../../utils/html';
import { parseToolInput, toolResultContent } from './agent-helpers';
import { READ_ONLY_TOOL_NAMES, SYNCING_READ_TOOL_NAMES } from './tools';
import type { ToolResult } from './types';

export interface FinancialToolEvidence {
  name: string;
  input: string;
  output: string;
  success: boolean;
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
  | 'copy';
interface NumberClaim {
  value: string;
  unit: string;
  start: number;
  end: number;
}
interface Fact extends NumberClaim {
  role: ClaimRole;
  categories: string[];
  periods: string[];
}
export interface FinancialEvidenceVerdict {
  approved: boolean;
  financial: boolean;
  ambiguous: boolean;
  reason: string;
}

const NUMBER = '[+-]?(?:\\d{1,3}(?:[ \\u00a0\\u202f]\\d{3})+|\\d+)(?:[.,]\\d+)?';
const UNIT = `(?:${SUPPORTED_CURRENCIES.join('|')}|EUR|USD|RSD|€|\\$|₽|%|days?|дней|дня|день|суток|d)`;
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
  'update_expense',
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
  'send_feedback',
]);
const DERIVED_WORDS =
  /остал|остат|потрачен|итог|всего|лимит|бюджет|процент|прогноз|хватит|запас|разниц|меньше|больше|remaining|total|spent|limit|projected|runway|forecast|percent|difference/iu;
const CAUSE_WORDS =
  /из-за|потому|обусловлен|поэтому|вследствие|because|due to|owing to|therefore/iu;
const FORECAST_WORDS = /хватит|прогноз|исчерпа|runway|forecast|projected/iu;
const NUMBER_WORDS =
  /(?<!\p{L})(?:один|одна|одно|одного|одной|два|две|двух|три|тр[её]х|четыр\p{L}*|пят\p{L}*|шест\p{L}*|сем\p{L}*|восем\p{L}*|девят\p{L}*|десят\p{L}*|одиннадцат\p{L}*|двенадцат\p{L}*|тринадцат\p{L}*|двадцат\p{L}*|тридцат\p{L}*|сорок\p{L}*|ноль|нуль|сто|сот\p{L}*|двест\p{L}*|тр[её]хсот\p{L}*|тысяч\p{L}*|миллион\p{L}*|половин\p{L}*|полтор\p{L}*|вдвое|втрое|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|zero|hundred|thousand|million|half|double)(?!\p{L})/iu;
const UNKNOWN =
  /неизвест|нет данных|не удалось|не получилось|не подтвержден|не подтверждён|недостаточно данных|unknown|unavailable|cannot verify|not enough data/iu;
const MONTHS = [
  /январ|january/iu,
  /феврал|february/iu,
  /март|march/iu,
  /апрел|april/iu,
  /ма[йяе]|may/iu,
  /июн|june/iu,
  /июл|july/iu,
  /август|august/iu,
  /сентябр|september/iu,
  /октябр|october/iu,
  /ноябр|november/iu,
  /декабр|december/iu,
];

function plain(text: string): string {
  return stripAllHtml(text)
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .replace(/[−‐‑‒–—﹣]/gu, '-')
    .replace(/&nbsp;/g, ' ')
    .replace(/[\u00a0\u202f]/g, ' ');
}
function unitName(unit: string): string {
  if (/^(?:d|days?|дней|дня|день|суток)$/iu.test(unit)) return 'days';
  return SYMBOL_UNITS[unit] ?? unit.toUpperCase();
}
function numberValue(value: string): string {
  return new Big(value.replace(/\s/g, '').replace(',', '.').replace(/^\+/, '')).toString();
}
function claims(text: string): NumberClaim[] {
  const results: NumberClaim[] = [];
  const suffix = new RegExp(`(${NUMBER})\\s*(${UNIT})(?![A-Za-zА-Яа-я])`, 'giu');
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
  return results.sort((a, b) => a.start - b.start);
}
function roleAt(text: string, claim: NumberClaim): ClaimRole {
  if (claim.unit === '%') return 'percentage';
  if (claim.unit === 'days') return 'runway';
  const prefix = text.slice(0, claim.start).toLowerCase();
  const labels: [RegExp, ClaimRole][] = [
    [/запис\S*|сохран\S*|expense added|recorded/giu, 'record'],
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
  return (
    plain(source.output).trim() === text.trim() &&
    (source.name === 'calculate' ||
      (categoriesFor(source).every((category) =>
        text.toLowerCase().includes(category.toLowerCase()),
      ) &&
        periodsFor(source).every((period) => text.includes(period))))
  );
}
function factsFor(evidence: FinancialToolEvidence): Fact[] {
  if (!evidence.success || !FINANCIAL_TOOLS.has(evidence.name)) return [];
  const output = plain(evidence.output);
  const categories = categoriesFor(evidence);
  const periods = periodsFor(evidence);
  if (evidence.name === 'calculate') {
    const values = claims(output);
    if (values.length > 0)
      return values.map((value) => ({ ...value, role: 'calculated', categories, periods }));
    if (new RegExp(`^${NUMBER}$`, 'u').test(output.trim())) {
      const target = parseToolInput(evidence.input)?.['target_currency'];
      return [
        {
          value: numberValue(output.trim()),
          unit: typeof target === 'string' ? target.toUpperCase() : '',
          start: 0,
          end: output.length,
          role: 'calculated',
          categories,
          periods,
        },
      ];
    }
    return [];
  }
  return output.split('\n').flatMap((line): Fact[] => {
    const record = /^\[id:|^Expense added:|^Expense updated:/u.test(line);
    const budgetProgress = evidence.name === 'get_budgets' && /\([^)]*%\)/u.test(line);
    const rowCategory = budgetProgress ? line.split(':')[0]?.trim() : undefined;
    return claims(line).map((value, index) => ({
      ...value,
      role: record
        ? 'record'
        : budgetProgress && index === 0
          ? 'spent'
          : budgetProgress && index === 1
            ? 'limit'
            : roleAt(line, value),
      categories: rowCategory ? [rowCategory] : categories,
      periods,
    }));
  });
}
function scopeMatches(fact: Fact, sentence: string, allCategories: readonly string[]): boolean {
  if (fact.categories.length > 0) {
    if (/по всем|общ\S*|all categories|overall|grand total/iu.test(sentence)) return false;
    const named = allCategories.filter((category) =>
      sentence.toLowerCase().includes(category.toLowerCase()),
    );
    if (named.length > 0 && !named.some((category) => fact.categories.includes(category)))
      return false;
  }
  if (fact.periods.length > 0) {
    const periods = [...sentence.matchAll(/\b(\d{4}-\d{2})(?:-\d{2})?\b/gu)].map(
      (match) => match[1],
    );
    if (periods.some((period) => !fact.periods.includes(period ?? ''))) return false;
    const months = MONTHS.flatMap((pattern, index) =>
      pattern.test(sentence) ? [String(index + 1).padStart(2, '0')] : [],
    );
    if (months.some((month) => !fact.periods.some((period) => period.endsWith(`-${month}`))))
      return false;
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
  for (const match of rest.matchAll(new RegExp(NUMBER, 'gu'))) {
    values.push({
      value: numberValue(match[0]),
      unit: '',
      start: match.index,
      end: match.index + match[0].length,
    });
  }
  return values;
}

/** Equal numbers cannot establish equal meaning: only a complete direct quote is unambiguous. */
export function checkFinancialResponse(
  response: string,
  evidence: readonly FinancialToolEvidence[],
  userMessage = '',
): FinancialEvidenceVerdict {
  let text = plain(response).replace(/^\s*\d+[.)]\s+/gmu, '');
  // A requested, quoted input template describes syntax, not the user's actual finances.
  if (
    /пример|как запис|how to|example/iu.test(userMessage) &&
    /пример|напиши|example/iu.test(text)
  ) {
    const templates = [...text.matchAll(/«[^»]*»|“[^”]*”|"[^"\n]*"/gu)];
    const outside = text.replace(/«[^»]*»|“[^”]*”|"[^"\n]*"/gu, '');
    if (
      templates.length > 0 &&
      templates.every(
        ([template]) => !DERIVED_WORDS.test(template) && !/[+*/=×÷]/u.test(template),
      ) &&
      !DERIVED_WORDS.test(outside) &&
      !claims(outside).length &&
      !/\p{N}/u.test(outside)
    )
      text = outside;
  }
  if (text.trim().endsWith('?') && !DERIVED_WORDS.test(text)) {
    const given = providedNumbers(plain(userMessage));
    const echoed = providedNumbers(text);
    if (
      echoed.length > 0 &&
      echoed.every((claim) => given.some((value) => value.value === claim.value))
    ) {
      return { approved: true, financial: false, ambiguous: false, reason: '' };
    }
  }
  const sources = evidence.filter((item) => item.success && FINANCIAL_TOOLS.has(item.name));
  const facts = sources.flatMap(factsFor);
  const financial =
    /\p{N}/u.test(text) ||
    claims(text).length > 0 ||
    (NUMBER_WORDS.test(text) &&
      (DERIVED_WORDS.test(text) ||
        /трат|расход|динар|рубл|евро|доллар|подорож|подешев|раза|RSD|EUR|USD|spent|cost/iu.test(
          text,
        ))) ||
    (FORECAST_WORDS.test(text) && !UNKNOWN.test(text)) ||
    /\d\s*[+*/=−-]\s*\d/u.test(text) ||
    (CAUSE_WORDS.test(text) && /EUR|RSD|USD|расход|бюджет|курс/iu.test(text));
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
  // A complete literal result keeps its scope, units and qualifiers without model arithmetic.
  if (sources.some((source) => isDirectQuote(source, text))) {
    return { approved: true, financial, ambiguous: false, reason: '' };
  }
  const sourcePeriods = new Set(sources.flatMap(periodsFor));
  const claimedPeriods = [...text.matchAll(/\b(\d{4}-\d{2})(?:-\d{2})?\b/gu)];
  if (claimedPeriods.some((match) => !sourcePeriods.has(match[1] ?? ''))) {
    return reject('The stated period is not present in the current-run source.');
  }
  let ambiguous = false;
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
          ? fact.role === 'record'
          : role === 'copy'
            ? true
            : fact.role === role ||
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
    if (/\p{N}/u.test(withoutIdentifiers)) {
      const last = [...withoutIdentifiers.matchAll(new RegExp(NUMBER, 'gu'))].at(-1)?.[0];
      if (
        !last ||
        !facts.some(
          (fact) =>
            fact.role === 'calculated' && fact.value === numberValue(last) && fact.unit === '',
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

function compactOutput(entry: FinancialToolEvidence): string {
  const output = plain(entry.output);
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

/** Validate monetary arguments before a write can turn a model's guess into a real receipt. */
export function monetaryInputError(
  name: string,
  input: Record<string, unknown>,
  userMessage: string,
  evidence: readonly FinancialToolEvidence[],
  defaultCurrency: string,
): string | null {
  if (name !== 'add_expense' && name !== 'set_budget') return null;
  const items = Array.isArray(input['items']) ? input['items'] : [input];
  const given = providedNumbers(plain(userMessage));
  const facts = evidence.filter((item) => item.success).flatMap(factsFor);
  for (const item of items) {
    if (!item || typeof item !== 'object') continue; // The tool owns ordinary schema validation.
    const value = item as Record<string, unknown>;
    if (typeof value['amount'] !== 'number' || !Number.isFinite(value['amount'])) continue;
    const amount = new Big(value['amount']).toString();
    const currency = String(value['currency'] || defaultCurrency).toUpperCase();
    const copied = given.some(
      (claim) => claim.value === amount && (!claim.unit || claim.unit === currency),
    );
    const computed = facts.some(
      (fact) =>
        fact.value === amount &&
        (fact.unit === currency || (fact.role === 'calculated' && fact.unit === '')) &&
        (fact.role === 'calculated' || fact.role === 'record' || fact.role === 'limit'),
    );
    if (!copied && !computed) {
      return 'Not run: the monetary amount must be copied from the user or a successful current-run source. Call calculate before submitting a derived amount.';
    }
  }
  return null;
}

function boundedRead(output: string): string {
  // Preserve complete scope/total headers and rows; omissions are explicit, never a new subtotal.
  if (output.length <= 12000) return output;
  const kept: string[] = [];
  let size = 0;
  for (const line of output.split('\n')) {
    if (size + line.length > 12000) {
      kept.push('Остальные подробности можно запросить отдельно.');
      break;
    }
    kept.push(line);
    size += line.length + 1;
  }
  return kept.join('\n');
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

/** Successful sources are proof; failures and batch outcomes remain visible without becoming proof. */
export class FinancialEvidence {
  private readonly reads = new Map<string, FinancialToolEvidence>();
  private readonly receipts: FinancialToolEvidence[] = [];
  private readonly failures = new Map<string, FinancialToolEvidence>();

  clear(): void {
    this.reads.clear();
    this.receipts.length = 0;
    this.failures.clear();
  }

  recordFailure(name: string, input: string, error: string): void {
    this.failures.set(`${name}:${input}`, { name, input, output: error, success: false });
  }

  record(name: string, input: string, result: ToolResult): void {
    if (invalidatesFinancialReads(name, result)) this.reads.clear();
    const key = `${name}:${input}`;
    this.reads.delete(key);
    if (!FINANCIAL_TOOLS.has(name)) return;
    if (result.items) {
      this.failures.delete(key);
      // Keep each actual child outcome. A partial batch is never one all-success receipt.
      for (const child of result.items)
        this.record(name, JSON.stringify(child.input), child.result);
      return;
    }
    if (!result.success) {
      this.recordFailure(name, input, result.error || 'Operation failed.');
      return;
    }
    this.failures.delete(key);
    const output = sourceOutput(name, result);
    if (!output) return;
    const item: FinancialToolEvidence = { name, input, output, success: true };
    if (READ_ONLY_TOOL_NAMES[name] === true) this.reads.set(key, item);
    else this.receipts.push(item);
  }

  current(): FinancialToolEvidence[] {
    return [...this.receipts, ...this.reads.values()];
  }
  hasReceipts(): boolean {
    return this.receipts.length > 0;
  }
  hasFailures(): boolean {
    return this.failures.size > 0;
  }

  /** Even an admission of missing data must acknowledge all operations already completed. */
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

  /** Complete source lines stay literal through outgoing HTML sanitization and message splits. */
  fallback(): string {
    const blocks = [
      ...this.receipts.map((entry) => compactOutput(entry)),
      ...[...this.reads.values()].map((entry) => boundedRead(compactOutput(entry))),
      ...[...this.failures.values()].map(
        (entry) => `Ошибка операции (${entry.name}): ${entry.output}`,
      ),
    ]
      .filter(Boolean)
      .map((block) => neutralizeHtml(plain(block)));
    return blocks.length > 0
      ? blocks.join('\n\n')
      : 'Не получилось подтвердить расчёты инструментом. Попробуй спросить ещё раз.';
  }
}
