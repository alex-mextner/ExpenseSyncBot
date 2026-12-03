/** Ordered tool outcomes for semantic provenance; never a substitute for the fresh evidence ledger. */
import { toolResultContent } from './agent-helpers';
import type { FinancialToolEvidence } from './financial-evidence';
import type { ToolResult } from './types';

export type FinancialExecution = 'executed' | 'blocked' | 'replayed' | 'unknown';

export interface FinancialExecutionOutcome extends FinancialToolEvidence {
  /** Whether this event actually called the executor; a replay is not another write. */
  execution: FinancialExecution;
}

const MAX_TRACE_CHARS = 16_000;
const MAX_TRACE_ENTRIES = 128;

export class FinancialExecutionTrace {
  private readonly entries: FinancialExecutionOutcome[] = [];
  private chars = 0;
  private complete = true;

  clear(): void {
    this.entries.length = 0;
    this.chars = 0;
    this.complete = true;
  }

  /** Returns the original result unchanged so rejection/cache branches can record it in place. */
  record(
    name: string,
    input: string,
    result: ToolResult,
    execution: FinancialExecution,
  ): ToolResult {
    if (!this.complete) return result;
    try {
      this.append(name, input, result, execution);
    } catch {
      // A malformed/unserializable outcome must not interrupt a write or erase its core receipt.
      this.complete = false;
    }
    return result;
  }

  private append(
    name: string,
    input: string,
    result: ToolResult,
    execution: FinancialExecution,
  ): void {
    if (result.items?.length) {
      // Batch executors run items sequentially. Retain actual child outcomes, not a summary
      // whose success flag means merely that at least one item succeeded.
      for (const child of result.items)
        this.record(name, JSON.stringify(child.input) ?? 'null', child.result, execution);
      return;
    }
    const entry: FinancialExecutionOutcome = {
      name,
      input,
      output: toolResultContent(result),
      success: result.success,
      execution,
    };
    const size = JSON.stringify(entry).length;
    if (this.entries.length >= MAX_TRACE_ENTRIES || this.chars + size > MAX_TRACE_CHARS) {
      this.complete = false;
      return;
    }
    this.entries.push(entry);
    this.chars += size;
  }

  snapshot(): { entries: FinancialExecutionOutcome[]; complete: boolean } {
    return { entries: this.entries.map((entry) => ({ ...entry })), complete: this.complete };
  }
}
