/** Current-run financial evidence distinguishes complete source quotes from ambiguous rewrites. */
import Big from 'big.js';
import { SUPPORTED_CURRENCIES } from '../../config/constants';
import { neutralizeHtml } from '../../utils/html';
import { normalizeCurrencyCode } from '../currency/tokens';
import { canonicalJson, parseToolInput, toolResultContent } from './agent-helpers';
import { financialClarification } from './financial-conversation';
import { AUXILIARY_READS, groundedCalculations } from './financial-evidence-calculations';
import {
  categoriesFor,
  FINANCIAL_TOOLS,
  type FinancialEvidenceVerdict,
  type FinancialToolEvidence,
  plain,
} from './financial-evidence-facts';
import { checkFinancialResponse } from './financial-evidence-response';
import { operationItemInput, operationItems } from './tool-operation-input';
import { READ_ONLY_TOOL_NAMES, SYNCING_READ_TOOL_NAMES } from './tools';
import type { FinancialSourceFact, ToolResult } from './types';

export { monetaryInputError } from './financial-evidence-calculations';
export type { FinancialEvidenceVerdict, FinancialToolEvidence } from './financial-evidence-facts';
export { monetaryRequestContext, monetaryRequestText } from './financial-evidence-request';
export { checkFinancialResponse } from './financial-evidence-response';
export { checkFinancialTable } from './financial-evidence-table';

function compactOutput(entry: FinancialToolEvidence): string {
  const output = plain(entry.output);
  if (entry.name === 'get_categories') return 'Категории:\n' + output;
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
    // Category/description text may contain dates and IDs. Only producer metadata
    // identifies the saved record; legacy receipts without it remain complete quotes.
    const record = entry.facts?.find(
      (fact) =>
        fact.role === 'record' && fact.recordId !== undefined && fact.recordDate !== undefined,
    );
    if (record) {
      return [
        'Расход сохранён: ' + record.value + ' ' + record.currency,
        record.recordDate,
        'ID: ' + record.recordId,
        'Подробное описание опущено.',
      ].join('\n');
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

/** Match the full rendered receipt, never a prefix of another receipt's token. */
function containsReceipt(visible: string, output: string): boolean {
  const quoted = plain(output).trim();
  if (!quoted) return false;
  const escaped = quoted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_])${escaped}(?![\\p{L}\\p{M}\\p{N}_])`, 'u').test(
    visible,
  );
}

/** Display-only side effects do not change the financial database. Unknown sync outcomes do. */
export function invalidatesFinancialReads(name: string, result: ToolResult): boolean {
  if (name === 'render_table' || name === 'send_feedback') return false;
  if (READ_ONLY_TOOL_NAMES[name] === true) {
    return SYNCING_READ_TOOL_NAMES[name] === true && result.dataChanged !== false;
  }
  return result.dataChanged !== false;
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

function bankExpenseRecordId(name: string, raw: object): number | undefined {
  const id =
    name === 'find_missing_expenses'
      ? 'tx_id' in raw
        ? raw.tx_id
        : undefined
      : 'id' in raw
        ? raw.id
        : undefined;
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

function bankExpenseRecordDate(raw: object): string | undefined {
  return 'date' in raw && typeof raw.date === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(raw.date)
    ? raw.date
    : undefined;
}

function bankExpenseAmounts(name: string, result: ToolResult): FinancialToolEvidence['amounts'] {
  if (
    !Array.isArray(result.data) ||
    (name !== 'find_missing_expenses' && name !== 'get_bank_transactions')
  )
    return undefined;
  return result.data.flatMap((raw: unknown) => {
    if (!raw || typeof raw !== 'object' || !('amount' in raw) || !('currency' in raw)) return [];
    const amount = raw.amount;
    const currency = typeof raw.currency === 'string' ? raw.currency.toUpperCase() : '';
    if (
      typeof amount !== 'number' ||
      !Number.isFinite(amount) ||
      !SUPPORTED_CURRENCIES.some((supported) => supported === currency)
    )
      return [];
    if (name === 'get_bank_transactions' && (!('sign_type' in raw) || raw.sign_type !== 'debit'))
      return [];
    const recordId = bankExpenseRecordId(name, raw);
    const recordDate = bankExpenseRecordDate(raw);
    return [
      {
        value: new Big(amount).abs().toString(),
        currency,
        ...(recordId === undefined ? {} : { recordId }),
        ...(recordDate === undefined ? {} : { recordDate }),
      },
    ];
  });
}

/** Balances are signed arithmetic inputs, never copied expense amounts. */
function bankBalanceFacts(
  name: string,
  result: ToolResult,
): readonly FinancialSourceFact[] | undefined {
  if (name !== 'get_bank_balances' || !Array.isArray(result.data)) return undefined;
  return result.data.flatMap((raw: unknown) => {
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
    const accountId =
      'id' in raw && typeof raw.id === 'number' && Number.isSafeInteger(raw.id) && raw.id > 0
        ? raw.id
        : undefined;
    return [
      {
        value: new Big(balance).toString(),
        currency,
        role: 'copy',
        categories: [],
        periods: [],
        ...(accountId === undefined ? {} : { row: '[bank-account:' + accountId + ']' }),
      },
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
    'value',
    'prompt',
    'mode',
    'name',
    'action',
    'date',
    'month',
  ];
  return fields.every((field) => {
    const value = before[field];
    if (['value', 'prompt', 'mode'].includes(field)) return value === after[field];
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

function failurePhase(result: ToolResult): FailurePhase {
  return result.operationNotRun ? 'rejected' : result.dataChanged === false ? 'failed' : 'unknown';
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

  /** Expense receipts stay immutable; changed budget limits require fresh current-value sources. */
  invalidateMutableReads(): void {
    for (const receipt of this.receipts) {
      if (receipt.name === 'set_budget') receipt.currentSource = false;
    }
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

  private forgetRead(key: string, preservePosition = false): void {
    const previous = this.reads.get(key);
    if (previous) this.stableCalculations.delete(previous);
    if (!preservePosition) this.reads.delete(key);
  }

  private recordChildren(
    name: string,
    input: string,
    result: ToolResult,
    priorFailures: ReadonlySet<number>,
    operation?: FinancialEvidenceOperation,
  ): void {
    const parent = parseToolInput(input) || {};
    for (const [index, child] of (result.items || []).entries())
      this.recordResult(
        name,
        canonicalJson(operationItemInput(name, parent, child.input)),
        child.result,
        priorFailures,
        operation?.children?.[index],
      );
  }

  private recordFailedResult(
    name: string,
    input: string,
    canonical: string,
    result: ToolResult,
    priorFailures: ReadonlySet<number>,
    operation?: FinancialEvidenceOperation,
  ): void {
    if (name === 'render_table' || READ_ONLY_TOOL_NAMES[name] === true) return;
    const phase = failurePhase(result);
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
  }

  private correctUnlinkedRejection(
    name: string,
    canonical: string,
    priorFailures: ReadonlySet<number>,
    operation?: FinancialEvidenceOperation,
  ): void {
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
  }

  private recordSuccessfulResult(
    name: string,
    canonical: string,
    key: string,
    result: ToolResult,
  ): void {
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
        const immutable = [
          ...this.receipts.filter((entry) => entry.name !== 'set_budget'),
          ...[...this.reads.values()].filter(
            (entry) => entry === item || this.stableCalculations.has(entry),
          ),
        ];
        if (groundedCalculations(this.userMessage, immutable, this.defaultCurrency).has(item))
          this.stableCalculations.add(item);
      }
    } else if (FINANCIAL_RECEIPTS.has(name)) this.receipts.push(item);
    else this.acknowledgments.set(key, item);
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
    this.forgetRead(
      key,
      name === 'calculate' &&
        result.success &&
        !result.items &&
        Boolean(sourceOutput(name, result)),
    );
    if (!FINANCIAL_TOOLS.has(name)) return;
    if (result.items) {
      this.recordChildren(name, input, result, priorFailures, operation);
      return;
    }
    if (!result.success) {
      this.recordFailedResult(name, input, canonical, result, priorFailures, operation);
      return;
    }
    this.correctKnownRetry(name, canonical, operation, priorFailures);
    this.correctUnlinkedRejection(name, canonical, priorFailures, operation);
    this.recordSuccessfulResult(name, canonical, key, result);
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
    const visible = plain(response);
    // A referenced ID in another row/comment is not the saved operation's receipt.
    const missing = this.receipts.filter(
      (receipt) =>
        !containsReceipt(visible, receipt.output) &&
        !containsReceipt(visible, compactOutput(receipt)),
    );
    return missing.length > 0
      ? missing.map((receipt) => neutralizeHtml(compactOutput(receipt))).join('\n\n') +
          '\n\n' +
          response
      : response;
  }

  /** A failure publication binds only the durable operation ledger represented in its text. */
  operationFallback(): { text: string; isCurrent: () => boolean } {
    const ledger = () => [
      ...this.receipts,
      ...this.acknowledgments.values(),
      ...[...this.failures.values()].map((failure) => failure.evidence),
    ];
    const sources = ledger();
    let cancelled = false;
    return {
      text: this.fallback(false),
      isCurrent: () => {
        const current = new Set(ledger());
        cancelled ||= sources.some((source) => !current.has(source));
        return !cancelled;
      },
    };
  }

  /** Bound read-only context as a whole; real receipts and unresolved operations are never dropped. */
  fallback(includeReads = true): string {
    const eligible = new Set(this.current());
    const reads = includeReads
      ? [...this.reads.values()].filter((entry) => eligible.has(entry))
      : [];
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
