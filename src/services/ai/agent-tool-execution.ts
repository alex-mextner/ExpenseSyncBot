/** Tool execution, current evidence and write recovery for one agent run. */
import { database } from '../../database';
import { createLogger } from '../../utils/logger.ts';
import { canonicalJson, parseToolInput } from './agent-helpers';
import {
  canonicalWriteKey,
  durableInputError,
  effectiveToolInput,
  sameDurableTarget,
  type WriteAttempt,
  writeMaySupersede,
} from './agent-write-identity';
import { executeBatchItems } from './batch';
import type { AiDebugRunContext } from './debug-logger';
import {
  checkFinancialTable,
  FinancialEvidence,
  type FinancialEvidenceOperation,
  type FinancialOperationIdentity,
  invalidatesFinancialReads,
  monetaryInputError,
} from './financial-evidence';
import { FinancialExecutionTrace, type FinancialTraceOrigin } from './financial-execution-trace';
import { financialRevisionReader } from './financial-revision';
import { FINAL_ROUND_RESERVE_MS, RUN_DEADLINE_MS } from './stall-guard';
import type { StreamRoundResult } from './streaming';
import type { TelegramStreamWriter } from './telegram-stream';
import { executeTool } from './tool-executor';
import type { ToolExposure } from './tool-exposure';
import { operationItemInput, operationItems } from './tool-operation-input';
import { READ_ONLY_TOOL_NAMES } from './tools';
import type { AgentContext, ToolCallResult, ToolResult } from './types';

const logger = createLogger('agent');

type ExecutedToolCall = ToolCallResult & { tool: string; argsKey: string };

/** The tool calls of one round, in order. */
export interface ExecutedRound {
  results: ExecutedToolCall[];
  /** Ids answered from the run's cache (the model repeated the call). */
  repeatedCallIds: Set<string>;
  /** Calls that read or changed data (not discovery, not rejected). */
  dataCalls: number;
}

interface ResolvedToolResult {
  toolResult: ToolResult;
  repeated: boolean;
  writeAttempt?: WriteAttempt;
}

interface WriteRecoveryContext {
  name: string;
  currency: string;
  input: Record<string, unknown>;
  all: WriteAttempt[];
  matchesInput: (attempt: WriteAttempt, candidate: Record<string, unknown>) => boolean;
  matches: (attempt: WriteAttempt) => boolean;
  isUnknown: (attempt: WriteAttempt) => boolean;
  unknownExpense: boolean;
  matchesDurableTarget: (attempt: WriteAttempt, candidate?: Record<string, unknown>) => boolean;
  partialBatches: WriteAttempt[];
  retryBatch: WriteAttempt | undefined;
  recoveryScope: readonly WriteAttempt[];
  complete: (attempt: WriteAttempt) => boolean;
  consumed: Set<WriteAttempt>;
}
interface BatchRecoveryState {
  children: WriteAttempt[];
  childErrors: unknown[];
  childIndex: number;
  batchConsumed: Set<WriteAttempt> | undefined;
}

export abstract class AgentToolExecution {
  protected abstract exposure: ToolExposure;
  protected abstract now(): number;
  protected abstract runStartedAt(): number;
  constructor(protected readonly ctx: AgentContext) {}

  /**
   * Results of read-only tool calls in the current run, keyed by tool name + canonical args.
   * Models without parallel tool calls repeat identical calls and burn the
   * round budget; a repeat gets the stored result back instead of running the tool again.
   */
  protected readonly readOnlyToolResults = new Map<string, ToolResult>();
  protected readonly readTraceOrigins = new Map<string, FinancialTraceOrigin>();
  /**
   * A write tool ran somewhere in the current run — also in an attempt runWithRetry threw away
   * (the data change stays). Such a run must answer; it never ends in silence.
   */
  protected writeToolRan = false;
  protected financialEvidence = new FinancialEvidence();
  protected readonly financialExecutionTrace = new FinancialExecutionTrace();
  protected readFinancialRevision: (() => string) | null = null;
  protected financialRevision = '';
  private externalRevision = 0;
  protected readOnlyRepair = false;
  protected recovering = false;
  protected monetaryMessage = '';
  protected monetaryCurrency: string | null = null;
  protected monetaryCurrencyRequired = false;
  /** Executed occurrences are distinct even when two requested purchases have identical fields. */
  protected readonly writeAttempts: WriteAttempt[] = [];
  protected recoveryWrites: WriteAttempt[] = [];
  protected recoveryBaseline: WriteAttempt[] = [];
  protected readonly completedBatchPlans = new Set<WriteAttempt>();
  /** Plans assembled during recovery retain the actual child occurrence objects. */
  protected readonly partialBatchPlans = new Set<WriteAttempt>();
  protected readonly replayedWrites = new Set<WriteAttempt>();
  protected resetToolState(): void {
    this.readOnlyToolResults.clear();
    this.readTraceOrigins.clear();
    this.writeToolRan = false;
    this.financialEvidence.clear();
    this.financialExecutionTrace.clear();
    this.readFinancialRevision = null;
    this.financialRevision = '';
    this.externalRevision = 0;
    this.monetaryMessage = '';
    this.readOnlyRepair = false;
    this.recovering = false;
    this.monetaryCurrency = null;
    this.monetaryCurrencyRequired = false;
    this.writeAttempts.length = 0;
    this.recoveryWrites = [];
    this.recoveryBaseline = [];
    this.completedBatchPlans.clear();
    this.partialBatchPlans.clear();
    this.replayedWrites.clear();
  }

  protected initializeFinancialRevision(): void {
    this.readFinancialRevision = financialRevisionReader(database.getDb(), this.ctx.groupId);
    this.financialRevision = this.readFinancialRevision();
  }

  /** Invalidate stored-data evidence without dropping receipts or immutable user arithmetic. */
  protected refreshFinancialRevision(knownWrite = false): boolean {
    let current: string | undefined;
    try {
      current = this.readFinancialRevision?.();
    } catch (error) {
      this.invalidateFinancialReads();
      throw error;
    }
    if (current === undefined || current === this.financialRevision) return false;
    this.financialRevision = current;
    if (!knownWrite) this.externalRevision++;
    this.invalidateFinancialReads();
    return true;
  }

  /** Each candidate keeps its original evidence identities through every wire attempt. */
  protected financialPublicationGuard(): () => boolean {
    const sources = this.financialEvidence.current().map((source) => ({
      source,
      currentSource: source.currentSource !== false,
    }));
    let cancelled = false;
    return () => {
      if (cancelled) return false;
      try {
        this.refreshFinancialRevision();
      } catch {
        // The reader already invalidated mutable reads. Durable receipts and their
        // immutable calculations still remain valid when revision storage is unavailable.
      }
      const current = new Set(this.financialEvidence.current());
      cancelled = sources.some(
        ({ source, currentSource }) =>
          !current.has(source) || (currentSource && source.currentSource === false),
      );
      return !cancelled;
    };
  }

  protected invalidateFinancialReads(): void {
    this.readOnlyToolResults.clear();
    this.readTraceOrigins.clear();
    this.financialEvidence.invalidateMutableReads();
  }

  /** Run every tool call of a round in order; `dataCalls` counts the ones that read or change data. */
  protected async executeRoundToolCalls(
    result: StreamRoundResult,
    writer: TelegramStreamWriter,
    debugCtx: AiDebugRunContext | null,
    toolCallNames: string[],
  ): Promise<ExecutedRound> {
    const executed: ExecutedRound = { results: [], repeatedCallIds: new Set(), dataCalls: 0 };
    this.financialEvidence.beginToolRound();
    for (const tc of result.toolCalls) {
      const input = parseToolInput(tc.arguments);
      if (input === null) {
        logger.error(
          `[AGENT] Malformed tool arguments for ${tc.name}: ${tc.arguments?.substring(0, 200)}`,
        );
        // The model is guessing arguments for a tool it has no schema for: load the schema so the
        // retry is informed (the result is moot — this call already failed as malformed).
        this.exposure.rejectUnexposedCall(tc.name);
        if (
          !this.readOnlyRepair &&
          READ_ONLY_TOOL_NAMES[tc.name] !== true &&
          !this.exposure.isDiscovery(tc.name)
        ) {
          this.financialEvidence.recordFailure(
            tc.name,
            tc.arguments || '',
            'Not run: malformed tool arguments.',
          );
        }
        executed.results.push({
          id: tc.id,
          tool: tc.name,
          argsKey: tc.arguments ?? '',
          result: this.financialExecutionTrace.record(
            tc.name,
            tc.arguments ?? '',
            {
              success: false,
              error: `Malformed arguments: ${tc.arguments?.substring(0, 100)}`,
              operationNotRun: true,
              dataChanged: false,
            },
            'blocked',
          ),
        });
        continue;
      }

      const call = await this.executeToolCall(tc, input, writer, debugCtx);
      if (call.repeated) executed.repeatedCallIds.add(tc.id);
      if (call.counted) {
        executed.dataCalls++;
        toolCallNames.push(tc.name);
      }
      executed.results.push(call.entry);
    }
    return executed;
  }

  /** Execute (or answer from cache / reject) one well-formed tool call, with its logging. */
  private async executeToolCall(
    tc: { id: string; name: string },
    input: Record<string, unknown>,
    writer: TelegramStreamWriter,
    debugCtx: AiDebugRunContext | null,
  ): Promise<{ entry: ExecutedToolCall; repeated: boolean; counted: boolean }> {
    const currency = this.defaultCurrency();
    input = effectiveToolInput(tc.name, input, currency);
    logger.info(`[AGENT] Tool call: ${tc.name} ${JSON.stringify(input)}`);
    debugCtx?.logToolCall(tc.name, input);

    this.refreshFinancialRevision();
    const argsKey = canonicalJson(input);
    const isDiscovery = this.exposure.isDiscovery(tc.name);
    const unexposed = isDiscovery ? null : this.exposure.rejectUnexposedCall(tc.name);
    let rejected =
      !isDiscovery && !unexposed ? this.preflightError(tc.name, input, currency) : null;
    // Never publish an unverified monetary argument (including a table) in the work log.
    writer.setToolLabel(tc.name, rejected ? {} : input);
    await writer.flush(true);
    if (this.refreshFinancialRevision() && !isDiscovery && !unexposed)
      rejected = this.preflightError(tc.name, input, currency);
    if (rejected && !this.readOnlyRepair)
      this.financialEvidence.recordFailure(tc.name, argsKey, rejected);
    const { toolResult, repeated } = rejected
      ? {
          toolResult: this.financialExecutionTrace.record(
            tc.name,
            argsKey,
            { success: false, error: rejected, operationNotRun: true, dataChanged: false },
            'blocked',
          ),
          repeated: false,
        }
      : await this.resolveToolResult(
          tc.name,
          input,
          currency,
          `${tc.name}:${argsKey}`,
          isDiscovery,
          unexposed,
        );

    this.logToolResult(tc.name, toolResult, debugCtx);
    writer.markToolResult(toolResult.success);

    return {
      entry: { id: tc.id, tool: tc.name, argsKey, result: toolResult },
      repeated,
      // Discovery and a rejected call read and change no data: neither counts as a data tool call
      // (a run of only those must still go through the no-tools answer validation).
      counted: !isDiscovery && !unexposed,
    };
  }

  private logToolResult(
    name: string,
    toolResult: ToolResult,
    debugCtx: AiDebugRunContext | null,
  ): void {
    if (toolResult.success) {
      const preview = toolResult.output ? toolResult.output.substring(0, 300) : '(no output)';
      const total = toolResult.output?.length ?? 0;
      logger.info(
        `[AGENT] Tool result: ${name} OK (${total} chars) preview: ${preview}${total > 300 ? '...' : ''}`,
      );
    } else {
      logger.info(`[AGENT] Tool result: ${name} ERR: ${toolResult.error}`);
    }

    debugCtx?.logToolResult(
      name,
      toolResult.success,
      toolResult.output,
      toolResult.error,
      toolResult.data,
      toolResult.summary,
    );
  }

  private preflightError(
    name: string,
    input: Record<string, unknown>,
    currency: string,
  ): string | null {
    if (this.readOnlyRepair && READ_ONLY_TOOL_NAMES[name] !== true) {
      return 'Not run: answer repair cannot execute write tools. Use the successful receipt already present.';
    }
    const idError = durableInputError(name, input);
    if (idError) return idError;
    const monetary = monetaryInputError(
      name,
      input,
      this.monetaryMessage,
      this.financialEvidence.current(),
      currency,
      this.monetaryCurrency,
      this.monetaryCurrencyRequired,
    );
    if (monetary) return monetary;
    if (name === 'render_table' && !checkFinancialTable(input, this.financialEvidence.current())) {
      return 'Not run: the table columns, scope or values are not supported by the current source. Return its source result as text.';
    }

    return null;
  }

  private tablePublicationGuard(input: Parameters<typeof checkFinancialTable>[0]): () => boolean {
    const isCurrent = this.financialPublicationGuard();
    return () => isCurrent() && checkFinancialTable(input, this.financialEvidence.current());
  }

  private writeKey(name: string, input: Record<string, unknown>): string {
    return canonicalWriteKey(name, input, this.defaultCurrency());
  }
  private defaultCurrency(): string {
    return database.groups.findById(this.ctx.groupId)?.default_currency || 'EUR';
  }

  private makeWriteAttempt(name: string, input: Record<string, unknown>): WriteAttempt {
    return {
      name,
      input,
      externalRevision: this.externalRevision,
      rawKey: `${name}:${canonicalJson(input)}`,
      key: this.writeKey(name, input),
      result: null,
      children: (operationItems(name, input) || []).map((item) =>
        this.makeWriteAttempt(name, item),
      ),
    };
  }

  private finishWriteAttempt(attempt: WriteAttempt, result: ToolResult): void {
    attempt.result = result;
    if (result.operationNotRun && !result.items) {
      for (const child of attempt.children) this.finishWriteAttempt(child, result);
      return;
    }
    for (let index = 0; index < (result.items?.length || 0); index++) {
      const child = result.items?.[index];
      if (!child) continue;
      const entry =
        attempt.children[index] ||
        this.makeWriteAttempt(
          attempt.name,
          operationItemInput(attempt.name, attempt.input, child.input),
        );
      attempt.children[index] = entry;
      this.finishWriteAttempt(entry, child.result);
    }
  }

  /** The journal shares occurrence identity with recovery, but never controls recovery decisions. */
  private traceOrigin(attempt: WriteAttempt): FinancialTraceOrigin {
    return {
      occurrence: attempt,
      children: attempt.children.map((child) => this.traceOrigin(child)),
    };
  }

  private evidenceOperation(
    attempt: WriteAttempt,
    retryOf?: FinancialOperationIdentity,
  ): FinancialEvidenceOperation {
    return {
      attempt,
      ...(retryOf ? { retryOf } : {}),
      children: attempt.children.map((child) => this.evidenceOperation(child)),
    };
  }

  private allWriteAttempts(attempts = this.writeAttempts): WriteAttempt[] {
    return attempts.flatMap((attempt) => [attempt, ...this.allWriteAttempts(attempt.children)]);
  }

  protected prepareWriteRecovery(writeOffset: number): void {
    this.recovering = true;
    this.recoveryBaseline = this.allWriteAttempts();
    this.recoveryWrites = this.allWriteAttempts(this.writeAttempts.slice(writeOffset));
    // Revisit only the interrupted scope; older partial-batch siblings keep their identity.
    for (const attempt of this.recoveryWrites) this.replayedWrites.delete(attempt);
  }

  private consumeRecoveredWrite(attempt: WriteAttempt, consumed = this.replayedWrites): void {
    consumed.add(attempt);
    for (const child of attempt.children) this.consumeRecoveredWrite(child, consumed);
  }

  /** A receipt can replay its occurrence once, but cannot undo a later mutation by assertion. */
  private recoveredWriteIsCurrent(attempt: WriteAttempt, all: readonly WriteAttempt[]): boolean {
    if (attempt.name === 'add_expense') return true;
    if (attempt.externalRevision !== this.externalRevision) return false;
    const own = new Set(this.allWriteAttempts([attempt]));
    const leaves = [...own].filter((entry) => entry.children.length === 0);
    return !all.slice(all.indexOf(attempt) + 1).some((later) => {
      if (own.has(later) || later.children.length > 0) return false;
      const result = later.result;
      if (result?.operationNotRun && result.dataChanged !== true) return false;
      if (result && !result.success && result.dataChanged === false) return false;
      return leaves.some((entry) => writeMaySupersede(entry, later));
    });
  }

  private blockedWrite(
    name: string,
    input: Record<string, unknown>,
    error: string,
  ): ResolvedToolResult {
    if (!this.readOnlyRepair)
      this.financialEvidence.recordFailure(name, canonicalJson(input), error);
    return {
      toolResult: this.financialExecutionTrace.record(
        name,
        canonicalJson(input),
        { success: false, error, operationNotRun: true, dataChanged: false },
        'blocked',
      ),
      repeated: false,
    };
  }

  private writeRecoveryContext(
    name: string,
    input: Record<string, unknown>,
    currency: string,
    parentRecoveryScope?: readonly WriteAttempt[],
    parentReplayed?: Set<WriteAttempt>,
  ): WriteRecoveryContext {
    const all = this.allWriteAttempts();
    const matchesInput = (attempt: WriteAttempt, candidate: Record<string, unknown>) =>
      attempt.key === this.writeKey(name, candidate);
    const matches = (attempt: WriteAttempt) => matchesInput(attempt, input);
    const isUnknown = (attempt: WriteAttempt) =>
      attempt.result === null ||
      (!attempt.result.success &&
        !attempt.result.items &&
        !attempt.result.operationNotRun &&
        attempt.result.dataChanged !== false);
    const unknownExpense =
      name === 'add_expense' &&
      all.some((attempt) => attempt.name === 'add_expense' && isUnknown(attempt));
    const matchesDurableTarget = (
      attempt: WriteAttempt,
      candidate: Record<string, unknown> = input,
    ) => sameDurableTarget(name, attempt, candidate);
    // A failed batch creates a recovery scope only for its own occurrences. It must not
    // turn unrelated successful writes in this provider attempt into deduplication entries.
    const partialBatches = [...this.writeAttempts, ...this.partialBatchPlans].filter(
      (attempt) =>
        !this.completedBatchPlans.has(attempt) &&
        attempt.result?.items?.some((child) => !child.result.success),
    );
    const retryBatch = partialBatches.find(matches);
    const recoveryScope = parentRecoveryScope ?? [
      ...(this.recovering ? this.recoveryWrites : []),
      ...(retryBatch ? this.allWriteAttempts(retryBatch.children) : []),
    ];
    const complete = (attempt: WriteAttempt): boolean =>
      attempt.result?.success === true && attempt.children.every(complete);
    const consumed = parentReplayed ?? this.replayedWrites;

    return {
      name,
      input,
      currency,
      all,
      matchesInput,
      matches,
      isUnknown,
      unknownExpense,
      matchesDurableTarget,
      partialBatches,
      retryBatch,
      recoveryScope,
      complete,
      consumed,
    };
  }

  private unknownWriteResult(state: WriteRecoveryContext): ResolvedToolResult | null {
    const { name, input, all, matches, isUnknown, unknownExpense, matchesDurableTarget } = state;
    if (
      unknownExpense ||
      all.some(
        (attempt) => (matches(attempt) || matchesDurableTarget(attempt)) && isUnknown(attempt),
      )
    ) {
      const error = unknownExpense
        ? 'Not run: an earlier expense outcome is unknown. No further expenses can be written in this answer; reconcile the recorder and sheet state before a new request.'
        : 'Not run: this operation target has an unknown earlier outcome. A local read alone cannot establish that the remote operation did not happen.';
      if (!this.readOnlyRepair)
        this.financialEvidence.recordFailure(name, canonicalJson(input), error);
      const unknown = all.find((attempt) => matches(attempt) && isUnknown(attempt));
      return {
        // Only a matching retry references the original operation. A wider target/creation
        // barrier rejects a new request; it cannot forge an origin for changed arguments.
        toolResult: this.financialExecutionTrace.record(
          name,
          canonicalJson(unknown?.input ?? input),
          { success: false, error, operationNotRun: true, dataChanged: false },
          'blocked',
          unknown ? this.traceOrigin(unknown) : undefined,
        ),
        repeated: false,
      };
    }
    return null;
  }

  private replayAvailable(attempt: WriteAttempt, state: WriteRecoveryContext): boolean {
    return (
      state.complete(attempt) &&
      !state.consumed.has(attempt) &&
      !attempt.children.some((child) => state.consumed.has(child)) &&
      this.recoveredWriteIsCurrent(attempt, state.all)
    );
  }

  private replayRecovered(
    attempt: WriteAttempt,
    state: WriteRecoveryContext,
  ): ResolvedToolResult | null {
    if (!attempt.result) return null;
    this.consumeRecoveredWrite(attempt, state.consumed);
    return {
      toolResult: this.financialExecutionTrace.record(
        state.name,
        canonicalJson(attempt.input),
        attempt.result,
        'replayed',
        this.traceOrigin(attempt),
      ),
      repeated: true,
      writeAttempt: attempt,
    };
  }

  private completedWriteResult(state: WriteRecoveryContext): ResolvedToolResult | null {
    const { name, matches, matchesDurableTarget, recoveryScope } = state;
    const completedTarget =
      name === 'add_expense'
        ? undefined
        : this.recoveryBaseline.find(
            (attempt) =>
              this.replayAvailable(attempt, state) &&
              (matches(attempt) ||
                ((name === 'delete_expense' || name === 'delete_budget') &&
                  matchesDurableTarget(attempt))),
          );
    if (completedTarget) return this.replayRecovered(completedTarget, state);
    const previous = recoveryScope.find(
      (attempt) => matches(attempt) && this.replayAvailable(attempt, state),
    );
    if (previous) return this.replayRecovered(previous, state);
    // A consumed or superseded deletion receipt cannot authorize a fresh fuzzy lookup.
    if (
      name === 'delete_budget' &&
      [...this.recoveryBaseline, ...recoveryScope].some(
        (attempt) => state.complete(attempt) && (matches(attempt) || matchesDurableTarget(attempt)),
      )
    )
      return this.blockedWrite(
        name,
        state.input,
        'Not run: this budget deletion already completed. Its receipt is retained; confirm a new target in a new request before deleting another budget.',
      );
    return null;
  }

  private historicalSetterChanged(state: WriteRecoveryContext): boolean {
    return (
      state.name !== 'add_expense' &&
      [...this.recoveryBaseline, ...state.recoveryScope].some(
        (attempt) =>
          state.complete(attempt) &&
          (state.matches(attempt) ||
            (state.name === 'delete_budget' && state.matchesDurableTarget(attempt))) &&
          !state.consumed.has(attempt) &&
          attempt.externalRevision !== this.externalRevision,
      )
    );
  }

  private overlappingExpenseResult(
    state: WriteRecoveryContext,
    parentRecoveryScope?: readonly WriteAttempt[],
  ): ResolvedToolResult | null {
    const { name, input, retryBatch, partialBatches, complete, matchesInput } = state;
    if (name === 'add_expense' && !retryBatch && parentRecoveryScope === undefined) {
      const incoming = this.allWriteAttempts([this.makeWriteAttempt(name, input)]).filter(
        (attempt) => attempt.children.length === 0,
      );
      const overlapsSaved = partialBatches.some((plan) =>
        this.allWriteAttempts(plan.children).some(
          (saved) =>
            saved.children.length === 0 &&
            complete(saved) &&
            incoming.some((candidate) => matchesInput(saved, candidate.input)),
        ),
      );
      if (overlapsSaved) {
        const error =
          'Not run: a partial expense batch already saved a matching occurrence. The continuation is ambiguous; completed receipts are retained and no additional expense was written.';
        this.financialEvidence.recordFailure(name, canonicalJson(input), error);
        return {
          toolResult: this.financialExecutionTrace.record(
            name,
            canonicalJson(input),
            { success: false, error, operationNotRun: true, dataChanged: false },
            'blocked',
          ),
          repeated: false,
        };
      }
    }
    return null;
  }

  private needsChildRecovery(
    state: WriteRecoveryContext,
    items: readonly Record<string, unknown>[] | null,
    parentRecoveryScope?: readonly WriteAttempt[],
  ): boolean {
    const { retryBatch, all, matchesInput, matchesDurableTarget, isUnknown, recoveryScope } = state;
    return Boolean(
      items &&
        (this.recovering ||
          parentRecoveryScope !== undefined ||
          this.recoveryBaseline.length > 0 ||
          retryBatch !== undefined ||
          items.some(
            (item) =>
              all.some(
                (attempt) =>
                  (matchesInput(attempt, item) || matchesDurableTarget(attempt, item)) &&
                  isUnknown(attempt),
              ) || recoveryScope.some((attempt) => matchesInput(attempt, item)),
          )),
    );
  }

  private async recoverBatchChild(
    state: WriteRecoveryContext,
    batch: BatchRecoveryState,
    item: Record<string, unknown>,
  ): Promise<ToolResult> {
    const { name, retryBatch, recoveryScope } = state;
    if (batch.childErrors.length > 0) throw batch.childErrors[0];
    try {
      const priorChild = retryBatch?.children[batch.childIndex++];
      const knownFailure =
        priorChild?.result &&
        !priorChild.result.success &&
        priorChild.children.length === 0 &&
        (priorChild.result.operationNotRun || priorChild.result.dataChanged === false)
          ? priorChild
          : undefined;
      const resolved = await this.resolveToolResult(
        name,
        item,
        state.currency,
        `${name}:${canonicalJson(item)}`,
        false,
        null,
        recoveryScope,
        batch.batchConsumed,
        knownFailure,
      );
      // Replayed children keep their original occurrence identity. A pre-execution refusal
      // has its own known-not-run plan slot, not an unknown executor invocation.
      const child = resolved.writeAttempt || this.makeWriteAttempt(name, item);
      if (!resolved.writeAttempt)
        this.finishWriteAttempt(
          child,
          resolved.toolResult.success
            ? resolved.toolResult
            : { ...resolved.toolResult, operationNotRun: true },
        );
      batch.children.push(child);
      return resolved.toolResult;
    } catch (error) {
      batch.childErrors.push(error);
      throw error;
    }
  }

  private async recoverBatch(
    state: WriteRecoveryContext,
    items: Record<string, unknown>[],
    parentReplayed?: Set<WriteAttempt>,
  ): Promise<ResolvedToolResult> {
    const { name, input, retryBatch } = state;
    const batch: BatchRecoveryState = {
      children: [],
      childErrors: [],
      childIndex: 0,
      batchConsumed: retryBatch ? new Set<WriteAttempt>() : parentReplayed,
    };
    const result = await executeBatchItems(items, name, (item) =>
      this.recoverBatchChild(state, batch, item),
    );
    // Batch item errors are returned results. A thrown run-level fault must stop all
    // further writes and reach failRun with every confirmed receipt still recorded.
    if (batch.childErrors.length > 0) throw batch.childErrors[0];
    if (result.operationNotRun && !result.items) {
      // The batch cap can reject before recursive children run. Preserve every requested
      // child as known-not-run evidence and journal the blocked parent without an execution.
      this.financialEvidence.record(name, canonicalJson(input), result);
      return {
        toolResult: this.financialExecutionTrace.record(
          name,
          canonicalJson(input),
          result,
          'blocked',
        ),
        repeated: false,
      };
    }
    if (retryBatch) this.completedBatchPlans.add(retryBatch);
    if (result.items?.some((child) => !child.result.success)) {
      const plan = this.makeWriteAttempt(name, input);
      plan.result = result;
      plan.children = batch.children;
      this.partialBatchPlans.add(plan);
    }
    // Recursive children already journaled their actual execution, replay or refusal.
    return { toolResult: result, repeated: false };
  }

  private ambiguousCreationResult(state: WriteRecoveryContext): ResolvedToolResult | null {
    const { name, input, all, matches, complete } = state;
    if (
      name === 'add_expense' &&
      this.recoveryBaseline.some(
        (attempt) =>
          attempt.name === 'add_expense' && attempt.children.length === 0 && complete(attempt),
      )
    ) {
      const latest = all.filter(matches).at(-1)?.result;
      const knownNotWritten =
        latest && !latest.success && (latest.operationNotRun || latest.dataChanged === false);
      if (!knownNotWritten) {
        const error =
          'Not run: this expense creation is ambiguous after provider recovery. Completed receipts are retained; no additional expense was written.';
        this.financialEvidence.recordFailure(name, canonicalJson(input), error);
        return {
          toolResult: this.financialExecutionTrace.record(
            name,
            canonicalJson(input),
            { success: false, error, operationNotRun: true, dataChanged: false },
            'blocked',
          ),
          repeated: false,
        };
      }
    }
    return null;
  }

  private async resolveWriteRecovery(
    name: string,
    input: Record<string, unknown>,
    currency: string,
    parentRecoveryScope?: readonly WriteAttempt[],
    parentReplayed?: Set<WriteAttempt>,
  ): Promise<ResolvedToolResult | null> {
    const state = this.writeRecoveryContext(
      name,
      input,
      currency,
      parentRecoveryScope,
      parentReplayed,
    );
    const unknown = this.unknownWriteResult(state);
    if (unknown) return unknown;
    // Historical setter receipts remain visible without asserting current state or redoing a write.
    if (this.historicalSetterChanged(state))
      return this.blockedWrite(
        name,
        input,
        'Not run: the stored state changed after this operation. Its historical receipt is retained; confirm the current state before another write.',
      );
    const completed = this.completedWriteResult(state);
    if (completed) return completed;
    const items = operationItems(name, input);
    if (items?.some((item) => operationItems(name, item) !== null))
      return this.blockedWrite(
        name,
        input,
        'Not run: nested batches are not supported. Supply one flat batch of atomic operations.',
      );
    const overlap = this.overlappingExpenseResult(state, parentRecoveryScope);
    if (overlap) return overlap;
    if (items && this.needsChildRecovery(state, items, parentRecoveryScope))
      return this.recoverBatch(state, items, parentReplayed);
    return this.ambiguousCreationResult(state);
  }

  /** Where a tool call's result comes from: discovery, rejection, the run's cache, a time stop, or the tool. */
  private async resolveToolResult(
    name: string,
    input: Record<string, unknown>,
    currency: string,
    cacheKey: string,
    isDiscovery: boolean,
    unexposed: ToolResult | null,
    parentRecoveryScope?: readonly WriteAttempt[],
    parentReplayed?: Set<WriteAttempt>,
    retryOf?: FinancialOperationIdentity,
  ): Promise<ResolvedToolResult> {
    this.refreshFinancialRevision();
    if (isDiscovery) {
      // Loads schemas for the next round; reads and changes no data.
      return { toolResult: this.exposure.discover(input), repeated: false };
    }
    if (unexposed) {
      logger.warn(`[AGENT] ${name} called before its schema was loaded — rejected, loaded`);
      if (!this.readOnlyRepair)
        this.financialEvidence.recordFailure(
          name,
          canonicalJson(input),
          unexposed.error || 'Tool schema was not loaded.',
        );
      return {
        toolResult: this.financialExecutionTrace.record(
          name,
          canonicalJson(input),
          { ...unexposed, operationNotRun: true, dataChanged: false },
          'blocked',
        ),
        repeated: false,
      };
    }
    const isReadOnly = READ_ONLY_TOOL_NAMES[name] === true;
    if (!isReadOnly) {
      const recovered = await this.resolveWriteRecovery(
        name,
        input,
        currency,
        parentRecoveryScope,
        parentReplayed,
      );
      if (recovered) return recovered;
    }
    const cached = isReadOnly ? this.readOnlyToolResults.get(cacheKey) : undefined;
    if (cached) {
      logger.info(`[AGENT] Repeated tool call: ${name} — reusing the earlier result`);
      return {
        toolResult: this.financialExecutionTrace.record(
          name,
          canonicalJson(input),
          cached,
          'replayed',
          this.readTraceOrigins.get(cacheKey),
        ),
        repeated: true,
      };
    }
    // Checked right before the tool starts (after the awaited Telegram flush, which can wait
    // out a 429): once the final-round reserve is reached a tool is not started — an earlier
    // call may have been slow — so the forced answer keeps its time. A started tool is never
    // aborted, so writes stay whole.
    if (this.now() - this.runStartedAt() >= RUN_DEADLINE_MS - FINAL_ROUND_RESERVE_MS) {
      logger.warn(`[AGENT] Tool call ${name} skipped — no time left before the final answer`);
      if (!this.readOnlyRepair)
        this.financialEvidence.recordFailure(
          name,
          canonicalJson(input),
          'Not run: no time left for more tool calls in this answer.',
        );
      return {
        toolResult: this.financialExecutionTrace.record(
          name,
          canonicalJson(input),
          {
            success: false,
            error: 'Not run: no time left for more tool calls in this answer.',
            operationNotRun: true,
            dataChanged: false,
          },
          'blocked',
        ),
        repeated: false,
      };
    }
    const writeOffset = this.writeAttempts.length;
    const toolResult = await this.runTool(name, input, currency, isReadOnly, cacheKey, retryOf);
    const writeAttempt = isReadOnly ? undefined : this.writeAttempts[writeOffset];
    return { toolResult, repeated: false, ...(writeAttempt ? { writeAttempt } : {}) };
  }

  private recordInvocationFailure(
    name: string,
    input: Record<string, unknown>,
    isReadOnly: boolean,
    returnedResult: ToolResult | null,
    invocationStarted: boolean,
    attempt: WriteAttempt | null,
    retryOf?: FinancialOperationIdentity,
  ): void {
    this.invalidateFinancialReads();
    if (isReadOnly) {
      this.financialEvidence.record(name, canonicalJson(input), { success: false });
    } else {
      const outcome =
        returnedResult ??
        (invocationStarted
          ? {
              success: false,
              error: 'Operation outcome is unknown. Verify stored records before repeating it.',
            }
          : {
              success: false,
              error:
                'Not run: financial revision could not be read before starting this operation.',
              operationNotRun: true,
              dataChanged: false,
            });
      if (!invocationStarted && attempt) {
        this.finishWriteAttempt(attempt, outcome);
        this.financialExecutionTrace.record(name, canonicalJson(input), outcome, 'blocked');
      }
      this.financialEvidence.record(
        name,
        canonicalJson(input),
        outcome,
        attempt ? this.evidenceOperation(attempt, retryOf) : undefined,
      );
    }
  }

  /** Sync finishes before this synchronous check and the first requested mutation. */
  private authorizeMonetaryWrite(
    name: string,
    input: WriteAttempt['input'],
    currency: string,
    attempt: WriteAttempt | null,
    syncedDataChanged: boolean | undefined,
  ): string | null {
    this.refreshFinancialRevision();
    if (syncedDataChanged !== false) this.invalidateFinancialReads();
    const error = this.preflightError(name, input, currency);
    if (!error && attempt) {
      // A pre-write sync is not an external edit made after this completed occurrence.
      for (const occurrence of this.allWriteAttempts([attempt]))
        occurrence.externalRevision = this.externalRevision;
    }
    return error;
  }

  private async runTool(
    name: string,
    input: Record<string, unknown>,
    currency: string,
    isReadOnly: boolean,
    cacheKey: string,
    retryOf?: FinancialOperationIdentity,
  ): Promise<ToolResult> {
    const attempt = isReadOnly ? null : this.makeWriteAttempt(name, input);
    if (attempt) {
      this.writeToolRan = true;
      this.writeAttempts.push(attempt);
    }
    let lastOrigin: FinancialTraceOrigin | undefined;
    let invocationStarted = false;
    let returnedResult: ToolResult | null = null;
    // Only the executor await defines an invocation. Revision-reader errors outside this
    // closure must not invent an execution or relabel an already returned result as unknown.
    const executeTraced = async (): Promise<ToolResult> => {
      const invocationOrigin = attempt ? this.traceOrigin(attempt) : { occurrence: {} };
      let result: ToolResult;
      try {
        invocationStarted = true;
        const context =
          name === 'render_table'
            ? { ...this.ctx, tablePublicationGuard: this.tablePublicationGuard(input) }
            : this.ctx;
        result = await executeTool(name, input, context, (syncedDataChanged) =>
          this.authorizeMonetaryWrite(name, input, currency, attempt, syncedDataChanged),
        );
        returnedResult = result;
      } catch (error) {
        this.financialExecutionTrace.record(
          name,
          canonicalJson(input),
          {
            success: false,
            error: 'Operation outcome is unknown. Verify stored records before repeating it.',
          },
          'unknown',
          invocationOrigin,
        );
        throw error;
      }
      // Actual normalized batch children now have their recovery occurrence identities.
      if (attempt) this.finishWriteAttempt(attempt, result);
      lastOrigin = attempt ? this.traceOrigin(attempt) : invocationOrigin;
      this.financialExecutionTrace.record(
        name,
        canonicalJson(input),
        result,
        'executed',
        lastOrigin,
      );
      return result;
    };
    let toolResult: ToolResult;
    try {
      this.refreshFinancialRevision();
      toolResult = await executeTraced();
      const knownWrite = !isReadOnly && toolResult.dataChanged !== false;
      if (this.refreshFinancialRevision(knownWrite) && isReadOnly) {
        // A concurrent commit (or this read's pre-sync) crossed its read window. Repeat only
        // a read, once; never relabel the older payload with the newer revision.
        toolResult = await executeTraced();
        if (this.refreshFinancialRevision())
          toolResult = {
            success: false,
            dataChanged: true,
            error: 'Data changed while reading. Request a fresh source before using these values.',
          };
      }
    } catch (error) {
      this.recordInvocationFailure(
        name,
        input,
        isReadOnly,
        returnedResult,
        invocationStarted,
        attempt,
        retryOf,
      );
      throw error;
    }
    this.financialEvidence.record(
      name,
      canonicalJson(input),
      toolResult,
      attempt ? this.evidenceOperation(attempt, retryOf) : undefined,
    );
    if (invalidatesFinancialReads(name, toolResult)) {
      this.readOnlyToolResults.clear();
      this.readTraceOrigins.clear();
    }
    if (isReadOnly && toolResult.success) {
      this.readOnlyToolResults.set(cacheKey, toolResult);
      if (lastOrigin) this.readTraceOrigins.set(cacheKey, lastOrigin);
    }
    return toolResult;
  }
}
