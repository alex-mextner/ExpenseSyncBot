/** Canonical executor defaults and durable mutation target identity. */
import { format } from 'date-fns';
import { normalizeCategoryName } from '../../utils/fuzzy-search';
import { normalizeCurrencyCode } from '../currency/tokens';
import { canonicalJson, parseToolInput } from './agent-helpers';
import { operationItems } from './tool-operation-input';
import type { ToolResult } from './types';

export interface WriteAttempt {
  name: string;
  input: Record<string, unknown>;
  rawKey: string;
  externalRevision: number;
  key: string;
  result: ToolResult | null;
  children: WriteAttempt[];
}

function durableId(value: unknown): number | null {
  const candidate =
    typeof value === 'string' && /^\s*\d+\s*$/u.test(value) ? Number(value.trim()) : value;
  return typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate > 0
    ? candidate
    : null;
}
function durableField(name: string): string | null {
  if (name === 'delete_expense') return 'expense_id';
  if (name === 'manage_recurring_pattern') return 'pattern_id';
  return null;
}
export function durableInputError(name: string, input: Record<string, unknown>): string | null {
  const field = durableField(name);
  const value = field ? input[field] : undefined;
  const values: unknown[] = Array.isArray(value) ? value : [value];
  if (field && values.some((value) => value !== undefined && durableId(value) === null))
    return 'Not run: the record identifier must be a positive safe integer.';
  return null;
}

/** Freeze executor defaults before any await; schema-owned invalid values remain invalid. */
export function effectiveToolInput(
  name: string,
  input: Record<string, unknown>,
  defaultCurrency: string,
  now = new Date(),
): Record<string, unknown> {
  const monetary = name === 'add_expense' || name === 'set_budget';
  const items = monetary ? operationItems(name, input) : null;
  if (items)
    return {
      ...input,
      items: items.map((item) => effectiveToolInput(name, item, defaultCurrency, now)),
    };
  const normalized = { ...input };
  const field = durableField(name);
  if (field && normalized[field] !== undefined) {
    const value = normalized[field];
    normalized[field] = Array.isArray(value)
      ? value.map((item) => durableId(item) ?? item)
      : (durableId(value) ?? value);
  }
  const useDefault =
    name === 'set_budget' ? normalized['currency'] === undefined : !normalized['currency'];
  if (monetary && useDefault) normalized['currency'] = defaultCurrency;
  if (name === 'add_expense') normalized['date'] ||= format(now, 'yyyy-MM-dd');
  if (name === 'set_budget' || name === 'delete_budget')
    normalized['month'] ||= format(now, 'yyyy-MM');
  return normalized;
}
export function sameDurableTarget(
  name: string,
  attempt: WriteAttempt,
  candidate: Record<string, unknown>,
): boolean {
  if (attempt.name !== name) return false;
  if (name === 'delete_budget') {
    const target = attempt.result?.deletedBudget;
    return Boolean(
      target &&
        category(candidate['category']) === category(target.category) &&
        (candidate['month'] || format(new Date(), 'yyyy-MM')) === target.month,
    );
  }
  const field = durableField(name);
  if (!field) return false;
  const id = durableId(candidate[field]);
  return id !== null && id === durableId(attempt.input[field]);
}
/** Ignore fields the expense recorder does not consume when identifying a leaf occurrence. */
function removeIgnoredExpenseFields(input: WriteAttempt['input']): void {
  for (const field of Object.keys(input).filter(
    (field) => !['amount', 'category', 'currency', 'date', 'comment'].includes(field),
  ))
    delete input[field];
}

/** Normalize the actual executor defaults so provider retries cannot disguise the same write. */
export function canonicalWriteKey(
  name: string,
  input: Record<string, unknown>,
  defaultCurrency: string,
): string {
  const normalized = { ...input };
  if (name === 'add_expense' || name === 'set_budget') {
    const items = operationItems(name, input);
    if (items) {
      // Batch root fields are ignored by the executor; retain the ordered child occurrences.
      return `${name}:${canonicalJson({ items: items.map((item) => canonicalWriteKey(name, item, defaultCurrency)) })}`;
    }
    const useDefaultCurrency =
      name === 'set_budget' ? normalized['currency'] === undefined : !normalized['currency'];
    if (useDefaultCurrency) normalized['currency'] = defaultCurrency;
    normalized['currency'] =
      normalizeCurrencyCode(normalized['currency']) ?? normalized['currency'];
    if (name === 'add_expense') {
      removeIgnoredExpenseFields(normalized);
      normalized['date'] ||= format(new Date(), 'yyyy-MM-dd');
      normalized['comment'] ||= '';
    } else {
      normalized['month'] ||= format(new Date(), 'yyyy-MM');
      normalized['category'] = category(normalized['category']) ?? normalized['category'];
    }
  }
  if (name === 'delete_budget') {
    normalized['month'] ||= format(new Date(), 'yyyy-MM');
    normalized['category'] = category(normalized['category']) ?? normalized['category'];
  }
  return `${name}:${canonicalJson(normalized)}`;
}

const category = (value: unknown) =>
  typeof value === 'string' ? normalizeCategoryName(value) : null;
const mutationSetting = (attempt: WriteAttempt) =>
  attempt.name === 'set_custom_prompt'
    ? 'custom_prompt'
    : attempt.name === 'update_group_setting'
      ? attempt.input['setting']
      : null;

function budgetSupersedes(
  previous: WriteAttempt,
  later: WriteAttempt,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): boolean {
  const sameField = (field: string) =>
    before[field] !== undefined && before[field] === after[field];
  if (later.name === 'sync_budgets') return true;
  if (later.name !== 'set_budget' && later.name !== 'delete_budget') return false;
  if (!sameField('month')) return false;
  // The executor's delete lookup may resolve to another stored spelling. Do not guess it.
  return (
    previous.name === 'delete_budget' ||
    later.name === 'delete_budget' ||
    category(before['category']) === category(after['category'])
  );
}
function categorySupersedes(
  later: WriteAttempt,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): boolean {
  if (later.name === 'sync_from_sheets') return true;
  if (later.name === 'manage_category') return category(before['name']) === category(after['name']);
  return (
    (later.name === 'add_expense' || later.name === 'set_budget') &&
    category(before['name']) === category(after['category'])
  );
}

/** Compare actual mutation targets; budget deletion may resolve a category fuzzily. */
export function writeMaySupersede(previous: WriteAttempt, later: WriteAttempt): boolean {
  const before = parseToolInput(previous.key.slice(previous.name.length + 1)) || previous.input;
  const after = parseToolInput(later.key.slice(later.name.length + 1)) || later.input;
  const sameField = (field: string) =>
    before[field] !== undefined && before[field] === after[field];
  if (previous.name === 'set_budget' || previous.name === 'delete_budget')
    return budgetSupersedes(previous, later, before, after);
  if (mutationSetting(previous) !== null)
    return mutationSetting(previous) === mutationSetting(later);
  if (previous.name === 'manage_category') return categorySupersedes(later, before, after);
  if (previous.name === 'delete_expense')
    return (
      later.name === 'sync_from_sheets' ||
      (later.name === 'delete_expense' && sameField('expense_id'))
    );
  if (previous.name === 'manage_recurring_pattern')
    return later.name === previous.name && sameField('pattern_id');
  return later.name === previous.name;
}
