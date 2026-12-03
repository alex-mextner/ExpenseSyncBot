/** Prepared table cells retain one complete producer row and its visible scope. */
import { SUPPORTED_CURRENCIES } from '../../config/constants';
import { prepareTableInput } from '../render/table-input';
import { FINANCIAL_NUMBER_PATTERN as NUMBER } from './financial-conversation';
import {
  type ClaimRole,
  CURRENCY_NAMES,
  categoriesFor,
  claims,
  type Fact,
  FINANCIAL_TOOLS,
  type FinancialToolEvidence,
  factsFor,
  mentionedCategories,
  type NumberClaim,
  periodsFor,
  plain,
  scopeMatches,
} from './financial-evidence-facts';
import {
  assertedWrites,
  CAUSE_WORDS,
  DERIVED_WORDS,
  financialRequest,
} from './financial-evidence-request';
import { checkFinancialResponse } from './financial-evidence-response';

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
const TABLE_ROLES: readonly [RegExp, TableRole][] = [
  [/^(?:категория|category)$/iu, 'category'],
  [/^(?:id|идентификатор)$/iu, 'id'],
  [/^(?:дата|date)$/iu, 'date'],
  [/^(?:кол-?во|количество|count|ops)$/iu, 'count'],
  [/^(?:валюта|currency)$/iu, 'currency'],
  [/^(?:потрачено|spent)$/iu, 'spent'],
  [/^(?:лимит|limit|бюджет|budget)$/iu, 'limit'],
  [/^(?:остаток|remaining)$/iu, 'remaining'],
  [/^(?:прогноз|projected|forecast)$/iu, 'projected'],
  [/^(?:запас|runway)$/iu, 'runway'],
  [/^(?:процент|percent|%)$/iu, 'percentage'],
  [/^(?:в день|burn|per day)$/iu, 'burn'],
  [/^(?:результат|расч[её]т|result|calculation)$/iu, 'calculated'],
  [/^(?:итого|итог|total)$/iu, 'total'],
  [/^(?:сумма|amount)$/iu, 'amount'],
  [/^(?:описание|комментарий|примечание|статус|description|comment|note|status)$/iu, 'text'],
];
function tableRole(header: string): TableRole {
  const label = header
    .replace(new RegExp(`\\s*(?:\\(${CURRENCY_NAMES}\\)|${CURRENCY_NAMES})$`, 'iu'), '')
    .trim();
  return TABLE_ROLES.find(([pattern]) => pattern.test(label))?.[1] || 'unsupported';
}

interface TableRowContext {
  row: string[];
  category: string;
  id: string;
  context: string;
  allCategories: string[];
  roles: TableRole[];
  headers: string[];
  currencyIndex: number;
}
interface SourceTableRow {
  sourceRow: string;
  fields: string[];
  rowFacts: Fact[];
}

/** Count metadata occupies the producer summary slot, never an expense comment. */
function producerCount(sourceRow: string, rowFacts: readonly Fact[], cell: string): boolean {
  if (!/^\d+$/u.test(cell)) return false;
  return rowFacts.some((fact) => {
    if (
      fact.source !== 'get_expenses' ||
      fact.role !== 'spent' ||
      fact.recordId !== undefined ||
      fact.categories.length !== 1
    )
      return false;
    const prefix = `${plain(fact.categories[0] || '')}:`;
    if (!sourceRow.startsWith(prefix)) return false;
    const summary = sourceRow.slice(prefix.length).trim();
    const amount = claims(summary)[0];
    if (!amount || amount.start !== 0) return false;
    return summary.slice(amount.end).match(/^\s+\((\d+) ops\)(?:\s+\[[^\n]*\])?$/u)?.[1] === cell;
  });
}
function makeSourceView(source: FinancialToolEvidence) {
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
}

function monetaryCellValue(
  cell: string,
  index: number,
  context: TableRowContext,
): NumberClaim | undefined {
  const { row, headers, currencyIndex } = context;
  let values = claims(cell);
  if (values.length === 0 && new RegExp(`^${NUMBER}$`, 'u').test(cell)) {
    const unit =
      currencyIndex >= 0
        ? row[currencyIndex]
        : headers[index]?.match(new RegExp(CURRENCY_NAMES, 'iu'))?.[0];
    if (unit) values = claims(`${cell} ${unit}`);
  }
  if (values.length !== 1) return undefined;
  // A monetary column contains one complete value, never unverified trailing prose.
  if (
    !new RegExp(`^${NUMBER}$`, 'u').test(cell) &&
    (values[0]?.start !== 0 || values[0]?.end !== cell.length)
  )
    return undefined;
  return values[0];
}

function monetaryRoleMatches(role: TableRole | undefined, fact: Fact): boolean {
  return (
    role === fact.role ||
    (role === 'amount' &&
      fact.source === 'get_expenses' &&
      ['record', 'spent', 'total'].includes(fact.role)) ||
    (role === 'total' && fact.source === 'get_expenses' && fact.role === 'spent')
  );
}

function monetaryCellMatches(
  cell: string,
  index: number,
  context: TableRowContext,
  rowFacts: readonly Fact[],
): boolean {
  const { row, headers, roles, currencyIndex } = context;
  const role = roles[index];
  const headerCurrencies = [...(headers[index] || '').matchAll(new RegExp(CURRENCY_NAMES, 'giu'))];
  if (headerCurrencies.length > 1) return false;
  const headerCurrency = headerCurrencies[0]?.[0];
  const headerUnit = headerCurrency ? claims('1 ' + headerCurrency)[0]?.unit : undefined;
  const value = monetaryCellValue(cell, index, context);
  if (
    !value ||
    (headerUnit !== undefined && value.unit !== headerUnit) ||
    (currencyIndex >= 0 &&
      value.unit !== '%' &&
      value.unit !== 'days' &&
      value.unit !== row[currencyIndex]?.toUpperCase())
  )
    return false;
  return rowFacts.some(
    (fact) =>
      fact.value === value.value && fact.unit === value.unit && monetaryRoleMatches(role, fact),
  );
}

function tableCellMatches(
  cell: string,
  index: number,
  context: TableRowContext,
  source: SourceTableRow,
  typed: boolean,
): boolean {
  const { category, roles } = context;
  const { sourceRow, fields, rowFacts } = source;

  switch (roles[index]) {
    case 'category':
      return Boolean(category) && cell === category;
    case 'id':
      return (
        /^\d+$/u.test(cell) &&
        (!typed
          ? sourceRow.startsWith(`[id:${cell}]`)
          : rowFacts.some((fact) => String(fact.recordId) === cell))
      );
    case 'date':
      return !typed
        ? sourceRow.match(/\b\d{4}-\d{2}-\d{2}\b/u)?.[0] === cell
        : rowFacts.some((fact) => fact.recordDate === cell);
    case 'text':
      return !cell || fields.slice(3).some((field) => field === cell);
    case 'currency':
      return (
        SUPPORTED_CURRENCIES.some((currency) => currency === cell.toUpperCase()) &&
        rowFacts.some((fact) => fact.unit === cell.toUpperCase())
      );
    case 'count':
      return producerCount(sourceRow, rowFacts, cell);
    default:
      return monetaryCellMatches(cell, index, context, rowFacts);
  }
}

function sourceRowMatches(
  rowContext: TableRowContext,
  source: SourceTableRow,
  typed: boolean,
  anonymous: boolean,
  sourceCategories: ReadonlySet<string>,
): boolean {
  const { row, category, id, context, allCategories, roles, headers, currencyIndex } = rowContext;
  const { sourceRow, fields, rowFacts } = source;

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
      if (!sourceRow.startsWith(`[id:${id}]`) || (category && fields[1] !== category)) return false;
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
          (fact) => fact.categories.length === 1 && plain(fact.categories[0] || '') === category,
        ))
  )
    return false;
  if (
    rowFacts.some(
      (fact) => !scopeMatches(fact, `${context}\n${category}`, allCategories, category || context),
    )
  )
    return false;
  return row.every((cell, index) =>
    tableCellMatches(
      cell,
      index,
      { row, category, id, context, allCategories, roles, headers, currencyIndex },
      { sourceRow, fields, rowFacts },
      typed,
    ),
  );
}

interface PreparedRowsContext {
  categoryIndex: number;
  idIndex: number;
  currencyIndex: number;
  context: string;
  headers: string[];
  roles: TableRole[];
  sourceViews: ReturnType<typeof makeSourceView>[];
  allCategories: string[];
  titleCategories: string[];
}
function preparedRowsMatch(
  rows: NonNullable<ReturnType<typeof prepareTableInput>>['rows'],
  scope: PreparedRowsContext,
): boolean {
  const {
    categoryIndex,
    idIndex,
    currencyIndex,
    context,
    headers,
    roles,
    sourceViews,
    allCategories,
    titleCategories,
  } = scope;
  for (const cells of rows) {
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
      return rows.some((source) =>
        sourceRowMatches(
          { row, category, id, context, allCategories, roles, headers, currencyIndex },
          source,
          typed,
          anonymous,
          sourceCategories,
        ),
      );
    });
    if (!supportedRow) return false;
  }
  return true;
}

/** A heading may name a report and its recorded month, never an unchecked financial sentence. */
function neutralTableContext(context: string, sources: readonly FinancialToolEvidence[]): boolean {
  const heading = context.match(
    /^(?:бюджеты|расходы|budgets|expenses)(?:\s+(?:за|for)\s+(\d{4}-(?:0[1-9]|1[0-2])))?$/iu,
  );
  if (!heading) return false;
  const period = heading[1];
  return !period || sources.some((source) => periodsFor(source).includes(period));
}

/** Category metadata may supply a finite label list, never a financial statement. */
function categoryListTableContext(
  context: string,
  sources: readonly FinancialToolEvidence[],
): boolean {
  if (
    financialRequest(context) ||
    DERIVED_WORDS.test(context) ||
    CAUSE_WORDS.test(context) ||
    assertedWrites(context, '').length > 0
  )
    return false;
  if (
    !sources.some(
      (source) =>
        source.name === 'get_categories' &&
        source.currentSource !== false &&
        plain(source.output).trim() === context,
    )
  )
    return false;
  const knownCategories = new Set(sources.flatMap(factsFor).flatMap((fact) => fact.categories));
  return context.split(',').every((label) => {
    const category = label.trim();
    return /^[\p{L}\p{M}][\p{L}\p{M} _-]*$/u.test(category) && knownCategories.has(category);
  });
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
  if (
    (!contextVerdict.approved || contextVerdict.ambiguous) &&
    !neutralTableContext(context, sources) &&
    !categoryListTableContext(context, sources)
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
  const sourceViews = sources.map(makeSourceView);
  const allCategories = [
    ...new Set(sourceViews.flatMap((source) => source.facts).flatMap((fact) => fact.categories)),
  ];
  const titleCategories = mentionedCategories(context, allCategories);
  return preparedRowsMatch(prepared.rows, {
    categoryIndex,
    idIndex,
    currencyIndex,
    context,
    headers,
    roles,
    sourceViews,
    allCategories,
    titleCategories,
  });
}
