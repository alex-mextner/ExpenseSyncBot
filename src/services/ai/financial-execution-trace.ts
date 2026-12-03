/** Ordered operation occurrences for semantic provenance; fresh evidence remains a separate ledger. */
import { toolResultContent } from './agent-helpers';
import type { FinancialToolEvidence } from './financial-evidence';
import { operationItemInput } from './tool-operation-input';
import type { ToolResult } from './types';

export const FINANCIAL_TRACE_SCHEMA_VERSION = 2;

export type FinancialExecution = 'executed' | 'blocked' | 'replayed' | 'unknown';

/** Identity belongs to the actual attempt/result object, never a canonical argument string. */
export interface FinancialTraceOrigin {
  occurrence: object;
  children?: readonly FinancialTraceOrigin[];
}

export interface FinancialExecutionOutcome extends FinancialToolEvidence {
  /** A reference retains the original operation input, not newly executed retry arguments. */
  input: string;
  eventId: string;
  occurrenceId: string;
  parentOccurrenceId?: string;
  originEventId?: string;
  /** Executor invocation does not imply the target mutation ran or succeeded. */
  execution: FinancialExecution;
  operationNotRun?: boolean;
  dataChanged?: boolean;
}

interface Occurrence {
  id: string;
  sourceEventId?: string;
}

const MAX_TRACE_CHARS = 16_000;
const MAX_TRACE_ENTRIES = 128;

export class FinancialExecutionTrace {
  private readonly entries: FinancialExecutionOutcome[] = [];
  private occurrences = new WeakMap<object, Occurrence>();
  private nextOccurrence = 0;
  private chars = 0;
  private complete = true;

  clear(): void {
    this.entries.length = 0;
    this.occurrences = new WeakMap();
    this.nextOccurrence = 0;
    this.chars = 0;
    this.complete = true;
  }

  /** Recording cannot alter executor results, interrupt writes or erase core receipts. */
  record(
    name: string,
    input: string,
    result: ToolResult,
    execution: FinancialExecution,
    origin?: FinancialTraceOrigin,
  ): ToolResult {
    if (!this.complete) return result;
    try {
      // A referenced blocked retry needs an observed original. A thrown opaque batch cannot
      // prove which planned child ran; preserve the unknown parent and decline semantic approval.
      if (
        execution === 'blocked' &&
        origin &&
        !this.occurrences.get(origin.occurrence)?.sourceEventId
      ) {
        this.complete = false;
        return result;
      }
      this.append(name, input, result, execution, origin ?? { occurrence: {} });
    } catch {
      this.complete = false;
    }
    return result;
  }

  private occurrence(identity: object): Occurrence {
    const existing = this.occurrences.get(identity);
    if (existing) return existing;
    const created = { id: `occurrence-${++this.nextOccurrence}` };
    this.occurrences.set(identity, created);
    return created;
  }

  private appendItems(
    name: string,
    input: string,
    items: NonNullable<ToolResult['items']>,
    execution: FinancialExecution,
    origin: FinancialTraceOrigin,
    parentOccurrenceId: string,
  ): void {
    // A batch's success means any child succeeded. Retain the actual normalized children;
    // a recovery wrapper is never recorded again by the caller as an executed aggregate.
    const parent = JSON.parse(input) as Record<string, unknown>;
    for (const [index, child] of items.entries()) {
      this.append(
        name,
        JSON.stringify(operationItemInput(name, parent, child.input)),
        child.result,
        execution,
        origin.children?.[index] ?? { occurrence: {} },
        parentOccurrenceId,
      );
    }
  }

  private append(
    name: string,
    input: string,
    result: ToolResult,
    execution: FinancialExecution,
    origin: FinancialTraceOrigin,
    parentOccurrenceId?: string,
  ): void {
    if (!this.complete) return;
    const occurrence = this.occurrence(origin.occurrence);
    if (result.items?.length) {
      this.appendItems(name, input, result.items, execution, origin, occurrence.id);
      return;
    }
    if (
      (execution === 'replayed' && !occurrence.sourceEventId) ||
      ((execution === 'executed' || execution === 'unknown') && occurrence.sourceEventId)
    ) {
      this.complete = false;
      return;
    }
    const entry: FinancialExecutionOutcome = {
      eventId: `event-${this.entries.length + 1}`,
      occurrenceId: occurrence.id,
      ...(parentOccurrenceId === undefined ? {} : { parentOccurrenceId }),
      ...(occurrence.sourceEventId === undefined
        ? {}
        : { originEventId: occurrence.sourceEventId }),
      name,
      input,
      output: toolResultContent(result),
      success: result.success,
      execution,
      ...(result.operationNotRun === undefined ? {} : { operationNotRun: result.operationNotRun }),
      ...(result.dataChanged === undefined ? {} : { dataChanged: result.dataChanged }),
    };
    const size = JSON.stringify(entry).length;
    if (this.entries.length >= MAX_TRACE_ENTRIES || this.chars + size > MAX_TRACE_CHARS) {
      this.complete = false;
      return;
    }
    this.entries.push(entry);
    this.chars += size;
    if (execution === 'executed' || execution === 'unknown')
      occurrence.sourceEventId = entry.eventId;
  }

  snapshot(): { entries: FinancialExecutionOutcome[]; complete: boolean } {
    return { entries: this.entries.map((entry) => ({ ...entry })), complete: this.complete };
  }
}
