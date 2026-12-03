/** Calculator-only monetary authority rooted in authored operands or requested source facts. */
import Big from 'big.js';
import { normalizeCalculationExpression, normalizeCurrencyCode } from '../currency/tokens';
import { parseToolInput } from './agent-helpers';
import { FINANCIAL_RECORD_ID_PREFIX, requestsBudgetDisable } from './financial-conversation';
import {
  type Fact,
  type FinancialToolEvidence,
  factsFor,
  mentionedCategories,
  type NumberClaim,
  plain,
  providedNumbers,
  scopeMatches,
} from './financial-evidence-facts';
import { normalizeUserNumberText, userScaleOperands } from './financial-user-numbers';

export const AUXILIARY_READS = new Set(['get_categories', 'get_group_settings']);

interface ParsedCalculation {
  normalized: string;
  operandText: string;
  operands: NumberClaim[];
  operators: string[];
  outputs: Fact[];
  resultUnit: string;
}
interface OperandSelection {
  selected: NumberClaim[];
  usedOrigins: Set<string>;
  normalizedPercentTerms: Set<number>;
}

function parseCalculation(source: FinancialToolEvidence): ParsedCalculation | null {
  if (!source.success || source.name !== 'calculate') return null;
  const expression = parseToolInput(source.input)?.['expression'];
  if (typeof expression !== 'string') return null;
  const normalized = normalizeCalculationExpression(expression);
  if (normalized === null) return null;
  const operandText = normalized.replace(/[+*/×-]/gu, (operator) => ` ${operator} `);
  // The calculator grammar has already excluded unary operators; preserve binary operator spans.
  // Punctuation keeps a following currency prefix from becoming the preceding amount's suffix.
  const operands = providedNumbers(operandText.replace(/[+*/×-]/gu, ';')).sort(
    (left, right) => left.start - right.start,
  );
  const outputs = factsFor(source);
  if (!operands.length || !outputs.length) return null;
  const operators = operands.map((operand, index) => {
    const previous = operands[index - 1];
    return previous ? operandText.slice(previous.end, operand.start).trim().replace('×', '*') : '';
  });
  return {
    normalized,
    operandText,
    operands,
    operators,
    outputs,
    resultUnit: outputs[0]?.unit || '',
  };
}

function compatibleOperand(
  value: NumberClaim,
  operand: NumberClaim,
  resultUnit: string,
  defaultCurrency: string,
): boolean {
  return operand.unit
    ? value.unit === operand.unit || (!value.unit && operand.unit === defaultCurrency)
    : !normalizeCurrencyCode(value.unit) || !resultUnit || value.unit === resultUnit;
}

/** Only this exact multiplicative term supplies the conventional denominator.
 * A /100 in another term cannot normalize a percentage elsewhere in the expression. */
function normalizesPercent(
  calculation: ParsedCalculation,
  selected: readonly NumberClaim[],
  index: number,
): boolean {
  const { operands, operators } = calculation;
  const operand = operands[index];
  const start = index - 2;
  const left = selected[start];
  const right = selected[start + 1];
  if (!operand || operand.value !== '100' || operand.unit || !left || !right) return false;
  return (
    operators[index - 1] === '*' &&
    operators[index] === '/' &&
    (start === 0 || /^[+-]$/u.test(operators[start] || '')) &&
    (index === operands.length - 1 || /^[+-]$/u.test(operators[index + 1] || '')) &&
    (left.unit === '%') !== (right.unit === '%')
  );
}

function originsAvailable(
  value: NumberClaim,
  origins: ReadonlyMap<NumberClaim, ReadonlySet<string>>,
  used: ReadonlySet<string>,
): boolean {
  return [...(origins.get(value) || [])].every((origin) => !used.has(origin));
}

/**
 * Each explicit "удвой" permits exactly x + x once through a calculation chain.
 * It supplies no free numeric literal and cannot authorize an extra arithmetic term.
 */
function authoredDoublingOperand(
  calculation: ParsedCalculation,
  selected: readonly NumberClaim[],
  usedOrigins: Set<string>,
  userMessage: string,
  defaultCurrency: string,
): NumberClaim | false | undefined {
  const first = selected[0];
  const second = calculation.operands[1];
  if (
    selected.length !== 1 ||
    calculation.operands.length !== 2 ||
    calculation.operators[1] !== '+' ||
    !first ||
    !second ||
    first.value !== second.value ||
    !compatibleOperand(first, second, calculation.resultUnit, defaultCurrency)
  )
    return undefined;
  // Only a request-initial imperative or an explicit subsequent step grants repetition.
  const directives = plain(userMessage).matchAll(
    /(?:^\s*|[,;.!?\n]\s*затем\s+)удвой(?![\p{L}\p{M}\p{N}_])/giu,
  );
  const authorizations = [...directives].map((_, index) => `doubling:${index}`);
  if (!authorizations.length) return undefined;
  const origin = authorizations.find((candidate) => !usedOrigins.has(candidate));
  // Exhausted intent cannot fall through to a coincident authored/source occurrence.
  if (!origin) return false;
  usedOrigins.add(origin);
  return first;
}

function selectOperands(
  calculation: ParsedCalculation,
  userMessage: string,
  known: readonly NumberClaim[],
  origins: ReadonlyMap<NumberClaim, ReadonlySet<string>>,
  defaultCurrency: string,
): OperandSelection | null {
  const { operands, operandText, resultUnit } = calculation;
  const scaled = userScaleOperands(plain(userMessage), operandText, operands);
  const usedOrigins = new Set<string>();
  const selectedScalePairs = new Set<string>();
  const selected: NumberClaim[] = [];
  const normalizedPercentTerms = new Set<number>();
  for (const [index, operand] of operands.entries()) {
    if (normalizesPercent(calculation, selected, index)) {
      normalizedPercentTerms.add(index - 2);
      selected.push(operand);
      continue;
    }
    const scale = scaled.find(
      (value) =>
        value.start === operand.start &&
        value.end === operand.end &&
        compatibleOperand(value, operand, resultUnit, defaultCurrency) &&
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
    const match =
      authoredDoublingOperand(calculation, selected, usedOrigins, userMessage, defaultCurrency) ??
      known.find(
        (value) =>
          value.value === operand.value &&
          compatibleOperand(value, operand, resultUnit, defaultCurrency) &&
          originsAvailable(value, origins, usedOrigins),
      );
    if (!match) return null;
    for (const origin of origins.get(match) || []) usedOrigins.add(origin);
    selected.push(match);
  }
  return { selected, usedOrigins, normalizedPercentTerms };
}

function multipliedUnit(left: string, right: string): string | null {
  if (!left || !right) return left || right;
  if (left === '%' || right === '%') return left === '%' && right === '%' ? '%' : null;
  const leftCurrency = normalizeCurrencyCode(left);
  const rightCurrency = normalizeCurrencyCode(right);
  if (leftCurrency && rightCurrency) return null;
  if (leftCurrency) return left;
  if (rightCurrency) return right;
  return left === right ? left : 'number';
}

/** This follows only the existing flat calculator grammar, not symbolic algebra.
 * Explicit counts, durations and ratios never obtain the default monetary unit. */
function combineUnits(left: string, right: string, operator: string): string | null {
  if (operator === '+' || operator === '-')
    return !left || !right || left === right ? left || right : null;
  if (operator === '*') return multipliedUnit(left, right);
  if (operator === '/') {
    if (!right || right === 'count' || right === 'days') return left;
    return left === right ? 'number' : null;
  }
  return null;
}

function multiplicativeTerm(
  units: readonly string[],
  operators: readonly string[],
  start: number,
  end: number,
  percentTerms: ReadonlySet<number>,
): string | null {
  if (percentTerms.has(start) && end === start + 3)
    return units[start] === '%' ? units[start + 1] || '' : units[start] || '';
  let term: string | null = units[start] || '';
  for (let index = start + 1; index < end && term !== null; index++)
    term = combineUnits(term, units[index] || '', operators[index] || '');
  return term;
}

function additiveTermsUnit(
  units: readonly string[],
  operators: readonly string[],
  length: number,
  normalizedPercentTerms: ReadonlySet<number>,
): string | null {
  let total: string | null = null;
  for (let start = 0; start < length; ) {
    let end = start + 1;
    while (end < length && !/^[+-]$/u.test(operators[end] || '')) end++;
    const term = multiplicativeTerm(units, operators, start, end, normalizedPercentTerms);
    if (term === null) return null;
    total = total === null ? term : combineUnits(total, term, operators[start] || '');
    if (total === null) return null;
    start = end;
  }
  return total;
}

function inheritedCalculationUnit(
  calculation: ParsedCalculation,
  selection: OperandSelection,
  defaultCurrency: string,
): string | null {
  const { operands, operators, normalized, resultUnit } = calculation;
  const { selected, normalizedPercentTerms } = selection;
  const units = selected.map((value, index) =>
    normalizeCurrencyCode(operands[index]?.unit) && normalizeCurrencyCode(resultUnit)
      ? resultUnit
      : value.unit,
  );
  const last = operands.length - 1;
  const nativePercent =
    normalized.trim().endsWith('%') &&
    /^[+-]$/u.test(operators[last] || '') &&
    selected[last]?.unit === '%';
  const length = nativePercent ? last : operands.length;
  const total = additiveTermsUnit(units, operators, length, normalizedPercentTerms);
  if (total === null) return null;
  const inherited = total || normalizeCurrencyCode(defaultCurrency);
  return inherited && (!resultUnit || resultUnit === inherited) ? inherited : null;
}

function sourceOrigin(fact: Fact): string {
  // Alternate views/conversions of the same durable record are still one operand.
  if (fact.recordId !== undefined) return 'record:' + fact.recordId + ':' + fact.role;
  // A category row and a one-category total expose the same monthly budget limit.
  // Their display rows or converted values cannot create another physical limit.
  const singleBudgetLimit =
    fact.source === 'get_budgets' &&
    fact.role === 'limit' &&
    fact.categories.length === 1 &&
    fact.periods.length === 1;
  const row = singleBudgetLimit ? undefined : fact.row;
  // A scope distinguishes identical printed rows from genuinely different periods.
  // With no row/id, currency or value changes cannot invent another physical source.
  return JSON.stringify([
    row === undefined ? 'source-metric' : 'source-row',
    fact.source,
    fact.role,
    row ?? null,
    [...fact.categories].sort(),
    [...fact.periods].sort(),
  ]);
}

/** Calculator output retains selected units and authored occurrence dependencies transitively. */
export function groundedCalculations(
  userMessage: string,
  evidence: readonly FinancialToolEvidence[],
  defaultCurrency: string,
  acceptsSource: (fact: Fact) => boolean = () => true,
): Map<FinancialToolEvidence, Fact[]> {
  const authored = providedNumbers(
    normalizeUserNumberText(plain(userMessage), 'calculation', defaultCurrency),
  );
  const origins = new Map<NumberClaim, ReadonlySet<string>>(
    authored.map((claim, index) => [claim, new Set([`literal:${index}`])]),
  );
  const sourceFacts = evidence
    .filter(
      (item) =>
        item.success &&
        item.currentSource !== false &&
        item.name !== 'calculate' &&
        !AUXILIARY_READS.has(item.name),
    )
    .flatMap(factsFor)
    .filter(acceptsSource);
  for (const fact of sourceFacts) origins.set(fact, new Set([sourceOrigin(fact)]));
  // A coincident report value cannot replace the unit of a compatible authored operand.
  const known: NumberClaim[] = [...authored, ...sourceFacts];
  const grounded = new Map<FinancialToolEvidence, Fact[]>();
  for (const source of evidence) {
    const calculation = parseCalculation(source);
    if (!calculation) continue;
    const selection = selectOperands(calculation, userMessage, known, origins, defaultCurrency);
    if (!selection) continue;
    const unit = inheritedCalculationUnit(calculation, selection, defaultCurrency);
    if (!unit) continue;
    const typedOutputs = calculation.outputs.map((output) => ({ ...output, unit }));
    // Cloned inherited-currency facts retain the same roots as explicitly typed results.
    for (const output of typedOutputs) origins.set(output, new Set(selection.usedOrigins));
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

/** Only source-side labels select facts; a destination category is not a source selector. */
function sourceSelectorText(userMessage: string, categories: readonly string[]): string {
  let text =
    plain(userMessage).split(
      /(?<!\p{L})(?:в\s+(?:нов(?:ый|ую)\s+)?(?:расход|бюджет|категорию)|(?:into|to)\s+(?:(?:a|the)\s+)?(?:new\s+)?(?:expense|budget|category))(?!\p{L})/iu,
      1,
    )[0] ?? '';
  const labels = new Set(categories.map((category) => category.toLowerCase()));
  // This exact pair is already supported by the ordinary source-copy contract.
  // Do not introduce fuzzy category matching or choose between two real categories.
  if (labels.has('taxi') && !labels.has('такси'))
    text = text.replace(/(?<!\p{L})такси(?!\p{L})/giu, 'Taxi');
  else if (labels.has('такси') && !labels.has('taxi'))
    text = text.replace(/(?<!\p{L})taxi(?!\p{L})/giu, 'Такси');
  return text;
}

/** Named expense wording is a source selector even when that category was not returned. */
function namedExpenseSourceCategories(text: string): string[] {
  return [
    ...text.matchAll(
      /(?<!\p{L})(?:from\s+(?:(?:the|a)\s+)?(?:saved\s+)?|saved\s+)(?!expenses?(?!\p{L}))([\p{L}\p{M}][\p{L}\p{M} _&-]{0,79}?)\s+expenses?(?!\p{L})/giu,
    ),
  ].map((match) => (match[1] ?? '').trim().toLowerCase());
}

function hasSourceCategorySelector(text: string): boolean {
  return /категор|categor|запис\p{L}*\s+(?:о|об|про)\s|record\s+(?:about|for)\s|бюджета\s+(?!за(?:\s|$))|budget\s+(?:for|of)\s/iu.test(
    text,
  );
}

function hasSourcePeriodSelector(text: string): boolean {
  return (
    /\b\d{4}-\d{2}(?:-\d{2})?\b/u.test(text) ||
    /(?<!\p{L})(?:январ\p{L}*|феврал\p{L}*|март\p{L}*|апрел\p{L}*|ма[йяею]|июн\p{L}*|июл\p{L}*|август\p{L}*|сентябр\p{L}*|октябр\p{L}*|ноябр\p{L}*|декабр\p{L}*|january|february|march|april|may|june|july|august|september|october|november|december)(?!\p{L})/iu.test(
      text,
    )
  );
}

/** Singular record wording needs one durable source after its authored selectors. */
function singularRecordSource(text: string): boolean {
  return /(?<!\p{L})(?:(?:из|по)\s+(?:сохран[её]нной\s+)?записи|(?:скопируй|повтори|перенеси)\s+запись|(?:from|copy|repeat|duplicate)\s+(?:(?:the|a)\s+)?record)(?!\p{L})/iu.test(
    text,
  );
}

function sourceRecordId(fact: Fact): number | undefined {
  // Legacy producer rows may lack typed metadata, but comments never supply identity.
  const rowId = fact.row?.match(/^\[id:(\d+)\]/u)?.[1];
  return fact.recordId ?? (rowId === undefined ? undefined : Number(rowId));
}

function sourceRecordMatches(fact: Fact, requestedId: number | undefined): boolean {
  return requestedId === undefined || sourceRecordId(fact) === requestedId;
}

function unambiguousRecordSource(
  facts: readonly Fact[],
  matches: (fact: Fact) => boolean,
): (fact: Fact) => boolean {
  const ids = new Set(
    facts.filter(matches).flatMap((fact) => {
      const id = sourceRecordId(fact);
      return id !== undefined && Number.isSafeInteger(id) && id > 0 ? [id] : [];
    }),
  );
  if (ids.size !== 1) return () => false;
  const requestedId = [...ids][0];
  return (fact) => matches(fact) && sourceRecordId(fact) === requestedId;
}

/** An explicit source selector never grants authority to every returned row. */
function requestedSourceScope(
  userMessage: string,
  sourceFacts: readonly Fact[],
): (fact: Fact) => boolean {
  const categories = [...new Set(sourceFacts.flatMap((fact) => fact.categories))];
  const text = sourceSelectorText(userMessage, categories);
  const ids = [...text.matchAll(new RegExp(FINANCIAL_RECORD_ID_PREFIX + '(\\d+)', 'giu'))].map(
    (match) => Number(match[1]),
  );
  const namedCategories = namedExpenseSourceCategories(text);
  const knownCategories = new Set(
    categories.map((category) => plain(category).trim().toLowerCase()),
  );
  const dates = [
    ...new Set([...text.matchAll(/\b\d{4}-\d{2}-\d{2}\b/gu)].map((match) => match[0])),
  ];
  const selectedCategories = mentionedCategories(text, categories);
  const periodSelected = hasSourcePeriodSelector(text);
  if (
    new Set(ids).size > 1 ||
    ids.some((id) => !Number.isSafeInteger(id) || id <= 0) ||
    dates.length > 1 ||
    namedCategories.some((category) => !knownCategories.has(category)) ||
    (hasSourceCategorySelector(text) && selectedCategories.length === 0)
  )
    return () => false;
  const matches = (fact: Fact) =>
    sourceRecordMatches(fact, ids[0]) &&
    (selectedCategories.length === 0 || fact.categories.length > 0) &&
    (!periodSelected || fact.periods.length > 0) &&
    (dates.length === 0 || fact.recordDate === dates[0]) &&
    scopeMatches(fact, text, categories);
  const singular =
    singularRecordSource(text) ||
    (namedCategories.length > 0 && /(?<!\p{L})expense(?!\p{L})/iu.test(text));
  return singular ? unambiguousRecordSource(sourceFacts, matches) : matches;
}

interface MonetaryAuthority {
  userMessage: string;
  given: readonly NumberClaim[];
  facts: readonly Fact[];
  defaultCurrency: string;
  monetaryCurrency: string;
  selectedCurrency: string | null;
}

function monetaryFacts(
  userMessage: string,
  evidence: readonly FinancialToolEvidence[],
  currency: string,
): Fact[] {
  const sourceAmountsRequested = requestsSourceAmounts(userMessage);
  const sources = sourceAmountsRequested
    ? evidence
        .filter(
          (item) =>
            item.success &&
            item.currentSource !== false &&
            item.name !== 'calculate' &&
            !AUXILIARY_READS.has(item.name),
        )
        .flatMap(factsFor)
    : [];
  const acceptsSource = requestedSourceScope(userMessage, sources);
  // Without a source reference, even calculate must be rooted in authored operands.
  // Merely restating an unrelated record through calculate cannot supply a missing price.
  const calculationEvidence = sourceAmountsRequested
    ? evidence
    : evidence.filter((item) => item.name === 'calculate');
  return [
    ...sources.filter(acceptsSource),
    ...[
      ...groundedCalculations(userMessage, calculationEvidence, currency, acceptsSource).values(),
    ].flat(),
  ];
}

function copiedMonetaryAmount(
  amount: string,
  currency: string,
  authority: MonetaryAuthority,
): boolean {
  return authority.given.some(
    (claim) =>
      claim.value === amount &&
      (claim.unit === currency || (!claim.unit && currency === authority.monetaryCurrency)),
  );
}

function computedMonetaryAmount(amount: string, currency: string, facts: readonly Fact[]): boolean {
  return facts.some(
    (fact) =>
      fact.value === amount &&
      fact.unit === currency &&
      ['calculated', 'record', 'limit', 'source_amount'].includes(fact.role),
  );
}

function monetaryItemError(
  name: string,
  item: unknown,
  authority: MonetaryAuthority,
): string | null {
  if (!item || typeof item !== 'object') return null; // The tool owns ordinary schema validation.
  const value = item as Record<string, unknown>;
  if (Array.isArray(value['items'])) return 'Not run: nested monetary batches are not supported.';
  if (typeof value['amount'] !== 'number' || !Number.isFinite(value['amount']))
    return 'Not run: the monetary amount must be a finite number.';
  const amount = new Big(value['amount']).toString();
  const requestedCurrency =
    name === 'set_budget' && value['currency'] !== undefined
      ? value['currency']
      : value['currency'] || authority.defaultCurrency;
  const currency = normalizeCurrencyCode(requestedCurrency);
  if (!currency) return 'Not run: the monetary currency must be a supported code.';
  if (
    name === 'set_budget' &&
    amount === '0' &&
    requestsBudgetDisable(plain(authority.userMessage), value['category'])
  )
    return null;
  if (
    copiedMonetaryAmount(amount, currency, authority) ||
    computedMonetaryAmount(amount, currency, authority.facts)
  )
    return null;
  if (
    authority.selectedCurrency &&
    currency !== authority.selectedCurrency &&
    authority.given.some((claim) => claim.value === amount && !claim.unit)
  )
    return 'Not run: currency must match the user clarification.';
  return 'Not run: the monetary amount must be copied from the user or a successful current-run source. Call calculate before submitting a derived amount.';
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
  const monetaryCurrency = selectedCurrency || defaultCurrency;
  const authority: MonetaryAuthority = {
    userMessage,
    defaultCurrency,
    monetaryCurrency,
    selectedCurrency,
    given: providedNumbers(normalizeUserNumberText(plain(userMessage), 'copied')),
    facts: monetaryFacts(userMessage, evidence, monetaryCurrency),
  };
  const items = Array.isArray(input['items']) ? input['items'] : [input];
  for (const item of items) {
    const error = monetaryItemError(name, item, authority);
    if (error) return error;
  }
  return null;
}
