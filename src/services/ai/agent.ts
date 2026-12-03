/**
 * ExpenseBotAgent — OpenAI SDK agent with tool calling for expense management
 *
 * Streams tool progress, executes tools, and publishes validated final text to Telegram.
 * Only final text responses are saved to chat history (not intermediate tool_use rounds).
 * A run always ends in a real answer, a short failure message, or (for unaddressed chatter
 * without tool calls only) intentional silence — never in an empty or tools-only message.
 * A stall guard watches the tool rounds: a stuck model is nudged, then the run moves to the next
 * provider of the chain, then it must answer; every run's features go to agent_trajectories.
 */

import { format } from 'date-fns';
import type { Bot } from 'gramio';
import type OpenAI from 'openai';
import { SUPPORTED_CURRENCIES } from '../../config/constants';
import { env } from '../../config/env';
import { database } from '../../database';
import type { AgentRunOutcome } from '../../database/repositories/agent-trajectory.repository';
import type { ChatMessage } from '../../database/types';
import { AgentError } from '../../errors';
import { normalizeCategoryName } from '../../utils/fuzzy-search';
import { createLogger } from '../../utils/logger.ts';
import { normalizeCurrencyCode } from '../currency/tokens';
import {
  amountCurrencies,
  canonicalJson,
  parseToolInput,
  sanitizeAssistantToolCalls,
  toolResultContent,
} from './agent-helpers';
import { executeBatchItems } from './batch';
import { cacheableSystemMessage } from './claude-cache-prefix';
import { AiDebugLogger, type AiDebugRunContext } from './debug-logger';
import { reportAiFailureToAdmin } from './error-reporter';
import {
  checkFinancialResponse,
  checkFinancialTable,
  FinancialEvidence,
  type FinancialEvidenceOperation,
  type FinancialOperationIdentity,
  invalidatesFinancialReads,
  monetaryInputError,
  monetaryRequestContext,
} from './financial-evidence';
import { FinancialExecutionTrace, type FinancialTraceOrigin } from './financial-execution-trace';
import { guardFinancialAnswer } from './financial-response-guard';
import { financialRevisionReader } from './financial-revision';
import type { Role } from './model-presets';
import { findReasoningLeak } from './reasoning-leak';
import { validateResponse } from './response-validator';
import { rolesRoutingAppliesTo } from './role-routing';
import {
  FINAL_ROUND_RESERVE_MS,
  type FinalizeReason,
  hashFeature,
  RUN_DEADLINE_MS,
  type StallDecision,
  StallGuard,
  type StallSignal,
  type ToolCallRecord,
} from './stall-guard';
import {
  aiStreamRound,
  classifyAiError,
  getBackoffDelay,
  isRetryableError,
  nextProvider,
  type StreamCallbacks,
  type StreamRoundResult,
} from './streaming';
import { buildSystemPrompt, buildSystemPromptPrefix } from './system-prompt';
import { isSkipSignal, NO_ANSWER_MESSAGE, TelegramStreamWriter } from './telegram-stream';
import { executeTool } from './tool-executor';
import { buildToolIndex, createToolExposure, type ToolExposure } from './tool-exposure';
import { operationItemInput, operationItems } from './tool-operation-input';
import { type ToolSchemaMode, toolSchemaModeFor } from './tool-schema-mode';
import { READ_ONLY_TOOL_NAMES } from './tools';
import type { AgentContext, ToolCallResult, ToolResult } from './types';

const logger = createLogger('agent');

/** Failure text for a non-AI error mid-run; ask.ts shows the same one when it owns the reply. */
export const UNCLASSIFIED_FAILURE_MESSAGE = '❌ Ошибка при обработке вопроса. Попробуй еще раз.';

/** Trusted terminal notice; saved operations must not look like a complete answer. */
const INCOMPLETE_RUN_MESSAGE =
  '⚠️ Ответ не завершён из-за ошибки. Остальную часть запроса подтвердить не удалось.';

const PARTIAL_DELIVERY_MESSAGE =
  '⚠️ Часть ответа доставлена. Оставшуюся часть отправить не удалось.';

/** Acknowledged final text must never be replaced by the ordinary run-failure path. */
class PartialAnswerDeliveryError extends AgentError {}

/** Singleton debug logger — writes full AI conversations to logs/chats/ when enabled */
export const aiDebugLogger = new AiDebugLogger(env.AI_DEBUG_LOGS, 'logs');

/**
 * Stage QA of PR #170: after reading page 1 of 8 a model summed those rows and answered them as the
 * month's total. Quoted in the nudge, the handoff note and the forced final round.
 */
const PARTIAL_DATA_RULE =
  'If a get_expenses result says "More pages", the rows you saw are only part of the data: for totals use its "Total for all" line (it covers every page), or call get_expenses with summary_only and currency, or read all the pages first — never present a sum of part of the data as the total.';
/**
 * Sent as the last message when the stall guard ends the tool rounds (a safety cap, or a stall
 * with no escalation left): the next round forbids tool calls, so the model has to answer from
 * what it already gathered instead of ending with no text.
 */
const FINAL_ANSWER_PROMPT = `[SYSTEM] The tool-call limit for this question is reached. Do NOT call any more tools. Answer the user now, using only the tool results above. Never write an amount or a currency that is not in the tool results — do not convert currencies yourself. No arithmetic is allowed here, including adding amounts from tool results. Quote only values already computed by successful tools; if a calculation is missing, say it is unavailable. ${PARTIAL_DATA_RULE} If some numbers are missing, give what you have and say what is missing.`;
/**
 * Sent when the model wrote its own notes about the task into the answer (seen on stage,
 * PR #170 QA). The leaked answer itself is not sent back.
 */
const REASONING_LEAK_NOTE =
  "[SYSTEM] Your previous reply mixed your internal notes about the conversation into the answer, so it was not shown to the user. Answer the user's last message again: only the final answer, in the user's language, without any notes about the task, the conversation or what you are going to do. Do not call tools: answer from the tool results above.";

/**
 * What the model was doing when the stall guard stepped in — quoted in the nudge (the first stall
 * of a run) and in the note for the model that takes the run over (later stalls).
 */
const STALL_DESCRIPTIONS: Record<StallSignal, string> = {
  repeated_call: 'the same tool call with the same result, again and again',
  cheap_tool_streak: 'one calculate call per step instead of one call for the whole computation',
  error_streak: 'tool calls that keep failing',
  alternation: 'switching back and forth between the same two tool calls',
  no_new_info: 'tool calls that return nothing new',
};
const MAX_API_RETRIES = 2; // 3 attempts total (1 initial + 2 retries)

/** One agent run as the stall guard and the trajectory log see it. */
interface RunTrajectory {
  startedAt: number;
  /** Seed of this run's feature hashes (hashFeature); never stored. */
  hashSeed: number;
  guard: StallGuard;
  /** Providers the run was handed away from; every later round skips them. */
  excludedProviders: string[];
  /** Providers that answered a round, in first-use order. */
  providers: string[];
  lastProvider: string | null;
  finalizeReason: FinalizeReason | null;
  /** The stall guard intervened (nudge or handoff): later rounds run on the repair role. */
  repairing: boolean;
}

function newTrajectory(startedAt: number): RunTrajectory {
  return {
    startedAt,
    hashSeed: Math.floor(Math.random() * 2 ** 32),
    guard: new StallGuard(),
    excludedProviders: [],
    providers: [],
    lastProvider: null,
    finalizeReason: null,
    repairing: false,
  };
}

/** A system message whose content is known to be a string (`ChatCompletionSystemMessageParam` also allows parts). */
interface SystemMessage {
  role: 'system';
  content: string;
}

/** What a run's answer steps (leak re-run, validation) share. */
interface RunIo {
  userMessage: string;
  messages: OpenAI.ChatCompletionMessageParam[];
  writer: TelegramStreamWriter;
  debugCtx: AiDebugRunContext | null;
  toolCallNames: string[];
}

/** The completed assistant retains private native replay metadata during corrective passes. */
interface LoopAnswer {
  text: string;
  toolCount: number;
  assistantMessage: OpenAI.ChatCompletionMessageParam | undefined;
}

/** The answer being shaped by the post-loop steps. */
interface RunAnswer extends LoopAnswer {
  leakRerunDone: boolean;
}

type ExecutedToolCall = ToolCallResult & { tool: string; argsKey: string };

/** The tool calls of one round, in order. */
interface ExecutedRound {
  results: ExecutedToolCall[];
  /** Ids answered from the run's cache (the model repeated the call). */
  repeatedCallIds: Set<string>;
  /** Calls that read or changed data (not discovery, not rejected). */
  dataCalls: number;
}

interface WriteAttempt {
  name: string;
  input: Record<string, unknown>;
  rawKey: string;
  key: string;
  result: ToolResult | null;
  children: WriteAttempt[];
}

interface ResolvedToolResult {
  toolResult: ToolResult;
  repeated: boolean;
  writeAttempt?: WriteAttempt;
}

export class ExpenseBotAgent {
  private ctx: AgentContext;
  /** Tool schemas the model sees in this run (hybrid/lazy modes reveal more on request). */
  private exposure: ToolExposure;
  /**
   * Results of read-only tool calls in the current run, keyed by tool name + canonical args.
   * Models without parallel tool calls repeat identical calls and burn the
   * round budget; a repeat gets the stored result back instead of running the tool again.
   */
  private readonly readOnlyToolResults = new Map<string, ToolResult>();
  private readonly readTraceOrigins = new Map<string, FinancialTraceOrigin>();
  /**
   * A write tool ran somewhere in the current run — also in an attempt runWithRetry threw away
   * (the data change stays). Such a run must answer; it never ends in silence.
   */
  private writeToolRan = false;
  private lastRunOutcome: AgentRunOutcome | null = null;
  private financialEvidence = new FinancialEvidence();
  private readonly financialExecutionTrace = new FinancialExecutionTrace();
  private readFinancialRevision: (() => string) | null = null;
  private financialRevision = '';
  private readOnlyRepair = false;
  private recovering = false;
  private monetaryMessage = '';
  private monetaryCurrency: string | null = null;
  private monetaryCurrencyRequired = false;
  /** Executed occurrences are distinct even when two requested purchases have identical fields. */
  private readonly writeAttempts: WriteAttempt[] = [];
  private recoveryWrites: WriteAttempt[] = [];
  private recoveryBaseline: WriteAttempt[] = [];
  private readonly completedBatchPlans = new Set<WriteAttempt>();
  /** Plans assembled during recovery retain the actual child occurrence objects. */
  private readonly partialBatchPlans = new Set<WriteAttempt>();
  private readonly replayedWrites = new Set<WriteAttempt>();
  /** Currency codes seen in this run's tool results (see amountCurrencies). */
  private readonly toolResultCurrencies = new Set<string>();
  /** Stall guard state and features of the current run (reset at the start of each run). */
  private trajectory: RunTrajectory = newTrajectory(0);

  constructor(_apiKey: string, ctx: AgentContext) {
    this.ctx = ctx;
    this.exposure = this.newExposure();
  }

  private toolSchemaMode(): ToolSchemaMode {
    return toolSchemaModeFor(
      env.AI_TOOL_SCHEMA_MODE,
      env.AI_TOOL_SCHEMA_USER_IDS,
      this.ctx.telegramUserId,
    );
  }

  private newExposure(): ToolExposure {
    return createToolExposure(this.toolSchemaMode());
  }

  /** Terminal outcome is independent of whether a failed run could publish saved receipts. */
  getRunOutcome(): AgentRunOutcome | null {
    return this.lastRunOutcome;
  }

  /**
   * Run the full agent loop: show tool progress, execute tools, and validate the final answer
   */
  async run(
    userMessage: string,
    conversationHistory: ChatMessage[],
    bot: Bot,
    provenance?: { userMessage: string; history: readonly { role: string; content: string }[] },
  ): Promise<string> {
    const writer = new TelegramStreamWriter(bot, this.ctx.chatId, true);
    let debugCtx: AiDebugRunContext | null = null;
    const toolCallNames: string[] = [];
    try {
      this.resetRunState();
      debugCtx = aiDebugLogger.createRunContext(
        this.ctx.userId,
        this.ctx.chatId,
        this.ctx.userName,
        this.ctx.userFullName,
        userMessage,
      );
      const messages = this.beginRun(userMessage, conversationHistory, debugCtx);
      const monetaryRequest = monetaryRequestContext(
        provenance?.userMessage ?? userMessage,
        provenance?.history ?? conversationHistory,
      );
      this.monetaryMessage = monetaryRequest.text;
      this.monetaryCurrency = monetaryRequest.currency;
      this.monetaryCurrencyRequired = monetaryRequest.currencyRequired === true;
      this.financialEvidence = new FinancialEvidence(
        this.monetaryMessage,
        monetaryRequest.currency ||
          database.groups.findById(this.ctx.groupId)?.default_currency ||
          'EUR',
      );
      const result = await this.runWithRetry(messages, writer, debugCtx, toolCallNames);
      return await this.completeRun(
        { userMessage, messages, writer, debugCtx, toolCallNames },
        result,
      );
    } catch (error) {
      return this.failRun(error, userMessage, writer, debugCtx);
    }
  }

  /** Build the history for a run and log its start. */
  private beginRun(
    userMessage: string,
    conversationHistory: ChatMessage[],
    debugCtx: AiDebugRunContext | null,
  ): OpenAI.ChatCompletionMessageParam[] {
    this.exposure = this.newExposure();
    const systemMessage = this.buildSystemMessage(buildToolIndex(this.exposure.mode));
    const messages: OpenAI.ChatCompletionMessageParam[] = [
      systemMessage,
      ...this.buildHistoryMessages(conversationHistory),
      { role: 'user', content: userMessage },
    ];

    logger.info('[AGENT] Starting (smart chain)');
    logger.info(`[AGENT] Question: "${userMessage.substring(0, 150)}"`);

    debugCtx?.logSystemPrompt(systemMessage.content);
    debugCtx?.logHistory(conversationHistory.map((m) => ({ role: m.role, content: m.content })));
    return messages;
  }

  /** Fresh per-run state; the previous run of the group counts as followed up by this one. */
  private resetRunState(): void {
    this.lastRunOutcome = null;
    this.readOnlyToolResults.clear();
    this.readTraceOrigins.clear();
    this.writeToolRan = false;
    this.financialEvidence.clear();
    this.financialExecutionTrace.clear();
    this.readFinancialRevision = null;
    this.financialRevision = '';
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
    this.toolResultCurrencies.clear();
    this.trajectory = newTrajectory(this.now());
    // Clear all previous-run state before a fallible source read or startup lookup.
    this.readFinancialRevision = financialRevisionReader(database.getDb(), this.ctx.groupId);
    this.financialRevision = this.readFinancialRevision();
    try {
      database.agentTrajectories.markFollowUp(this.ctx.groupId, this.trajectory.startedAt);
    } catch (err) {
      logger.error({ err }, '[AGENT] Failed to mark the previous run trajectory as followed up');
    }
  }

  /** Invalidate stored-data evidence without dropping receipts or immutable user arithmetic. */
  private refreshFinancialRevision(): boolean {
    let current: string | undefined;
    try {
      current = this.readFinancialRevision?.();
    } catch (error) {
      this.invalidateFinancialReads();
      throw error;
    }
    if (current === undefined || current === this.financialRevision) return false;
    this.financialRevision = current;
    this.invalidateFinancialReads();
    return true;
  }

  private invalidateFinancialReads(): void {
    this.readOnlyToolResults.clear();
    this.readTraceOrigins.clear();
    this.financialEvidence.invalidateMutableReads();
  }

  /** Unknown freshness withholds mutable facts; confirmed receipts survive a broken reader. */
  private refreshFailureEvidence(): boolean {
    try {
      return this.refreshFinancialRevision();
    } catch {
      return true;
    }
  }

  /** A revision cannot replace an ordinary greeting; financial candidates still fail closed. */
  private refreshFinancialAnswer(response: string): boolean {
    const financial = this.financialEvidence.checkResponse(response).financial;
    return this.refreshFinancialRevision() && financial;
  }

  /** Leak re-run, validation, skip handling and trajectory record for a finished agent loop. */
  private async completeRun(io: RunIo, result: LoopAnswer): Promise<string> {
    const { userMessage, messages, writer, debugCtx, toolCallNames } = io;
    const answer: RunAnswer = {
      ...result,
      leakRerunDone: false,
    };

    // --- Reasoning leak: the model wrote its own notes about the task into the answer (seen on
    // stage, PR #170 QA). Checked on the first answer and again on a validator
    // re-run's answer; at most one leak re-run per run. ---
    await this.handleReasoningLeak(io, answer);

    // --- Validation pass (runs only when no tools were called in the whole run AND tools were
    // available) --- If the model called tools the data is real (a leak re-run reuses those
    // results); if no tools existed there's nothing to validate against. An intentional [SKIP]
    // is not an answer, so it is not validated.
    if (
      answer.toolCount === 0 &&
      !this.writeToolRan &&
      this.exposure.tools().length > 0 &&
      !isSkipSignal(answer.text)
    ) {
      const validated = await this.finalizeWithValidation({
        userMessage,
        messages,
        writer,
        debugCtx,
        toolCallNames,
        initial: answer,
      });
      answer.text = validated.text;
      answer.toolCount = validated.toolCount;
      answer.assistantMessage = validated.assistantMessage;
      await this.handleReasoningLeak(io, answer);
    }

    // Skip signal — bot chose to stay silent. The writer replaces a missing answer with the
    // failure message unless silence is allowed (no mention, no write tool, no forced answer;
    // after reads only an explicit [SKIP]), so a skip here is always intentional — including
    // one emitted by the validator re-run (#108).
    if (
      isSkipSignal(answer.text) &&
      !this.financialEvidence.hasFailures() &&
      !this.financialEvidence.hasCompletedOperations()
    ) {
      logger.info('[AGENT] Skip signal — staying silent');
      debugCtx?.logFinal(answer.text, answer.toolCount);
      debugCtx?.flush();
      this.recordTrajectory('silent');
      await writer.deleteSentMessage();
      return '';
    }

    await this.enforceFinancialEvidence(io, answer);
    // finalize awaited an outstanding work-log update; check again at the delivery boundary.
    if (this.refreshFinancialAnswer(answer.text)) {
      answer.text = this.financialEvidence.fallback();
      writer.reset();
      writer.appendText(answer.text);
    }
    await this.publishFinalAnswer(writer, debugCtx);

    debugCtx?.logAiText(answer.text);
    debugCtx?.logFinal(answer.text, answer.toolCount);
    debugCtx?.flush();
    this.recordTrajectory(answer.text === NO_ANSWER_MESSAGE ? 'no_answer' : 'answered');
    return answer.text;
  }

  /** Every candidate remains buffered until the complete financial check or source fallback. */
  private async enforceFinancialEvidence(io: RunIo, answer: RunAnswer): Promise<void> {
    this.refreshFinancialRevision();
    answer.text = await guardFinancialAnswer({
      response: answer.text,
      userMessage: this.monetaryMessage,
      refreshEvidence: () => this.refreshFinancialRevision(),
      evidence: this.financialEvidence,
      executionTrace: this.financialExecutionTrace,
      classifierUserMessage: this.monetaryMessage,
      classifier: { apiKey: env.JEV_API_KEY || env.AI_GATEWAY_API_KEY },
      repair: async (reason) => {
        // A new provider attempt needs the existing final-round reserve. A started repair
        // still propagates genuine provider errors through the normal terminal failure path.
        if (RUN_DEADLINE_MS - (this.now() - this.trajectory.startedAt) < FINAL_ROUND_RESERVE_MS)
          return this.financialEvidence.fallback();
        this.readOnlyRepair = true;
        this.trajectory.repairing = true;
        const retry = await this.rerunWithNote({
          ...io,
          rejectedText: null,
          note: `[SYSTEM] The answer was withheld: ${reason}. Use calculate for every new numerical value, then quote only successful current-run results. Read-only tools are allowed; write tools are forbidden. Do not invent causes, forecasts, or totals from partial pages.`,
          toolFree: false,
        });
        answer.toolCount += retry.toolCount;
        return retry.text;
      },
    });
    if (this.refreshFinancialAnswer(answer.text)) answer.text = this.financialEvidence.fallback();
    io.writer.reset();
    io.writer.appendText(answer.text);
    await io.writer.finalize();
  }

  private async handleReasoningLeak(io: RunIo, answer: RunAnswer): Promise<void> {
    if (answer.leakRerunDone || isSkipSignal(answer.text)) return;
    const { userMessage, messages, writer, debugCtx, toolCallNames } = io;
    const leak = findReasoningLeak(answer.text, userMessage);
    if (!leak) return;
    answer.leakRerunDone = true;
    logger.warn(
      { leak: leak.slice(0, 200) },
      '[AGENT] Answer contains the model reasoning — re-running once without it',
    );
    const retry = await this.rerunWithNote({
      messages,
      writer,
      debugCtx,
      toolCallNames,
      rejectedText: null,
      // Tool-free: the first answer's tool results are in the history, and a write tool that
      // already ran (add_expense) must not run a second time.
      note: REASONING_LEAK_NOTE,
      toolFree: true,
    });
    const leakAgain = findReasoningLeak(retry.text, userMessage);
    if (leakAgain) {
      logger.warn(
        { leak: leakAgain.slice(0, 200) },
        '[AGENT] The re-run answer still contains the model reasoning — surfacing it',
      );
    }
    answer.text = retry.text;
    answer.toolCount += retry.toolCount;
    answer.assistantMessage = retry.assistantMessage;
  }

  /** Once publication is acknowledged, a later delivery error keeps every acknowledged chunk. */
  private async publishFinalAnswer(
    writer: TelegramStreamWriter,
    debugCtx: AiDebugRunContext | null = null,
  ): Promise<void> {
    await writer.publish();
    try {
      await writer.sendRemainingChunks();
    } catch (error) {
      logger.error({ err: error }, '[AGENT] Final answer was only partially delivered');
      debugCtx?.logError(`delivery: ${error instanceof Error ? error.message : String(error)}`);
      debugCtx?.flush();
      // Receipt fallback may already have recorded the original run failure.
      if (this.lastRunOutcome !== 'error') this.recordTrajectory('error', 'delivery');
      await writer.reportPartialDelivery(PARTIAL_DELIVERY_MESSAGE);
      throw new PartialAnswerDeliveryError(PARTIAL_DELIVERY_MESSAGE, error);
    }
  }

  /** Preserve completed receipts on failure; otherwise report the classified failure. */
  private async failRun(
    error: unknown,
    userMessage: string,
    writer: TelegramStreamWriter,
    debugCtx: AiDebugRunContext | null,
  ): Promise<string> {
    if (error instanceof PartialAnswerDeliveryError) throw error;
    this.refreshFailureEvidence();
    const classification = classifyAiError(error);
    debugCtx?.logError(
      `${classification?.kind ?? 'unclassified'}: ${error instanceof Error ? error.message : String(error)}`,
    );
    debugCtx?.flush();
    this.recordTrajectory('error', classification?.kind ?? 'unclassified');
    if (!classification) {
      // Not a recognizable AI/network/timeout failure — a bug or an unrelated error.
      // (No admin AI-failure report here: it isn't an AI failure.)
      if (this.writeToolRan) {
        // A write tool already changed data: the work log is the user's only record of
        // what was done, so keep it and show the failure under it (issue #182). The
        // AgentError tells the caller the message is already on screen — no duplicate.
        logger.error(
          { err: error },
          '[AGENT] non-AI error after write tools — keeping the work log, failure under it',
        );
        if (this.financialEvidence.hasCompletedOperations() || this.financialEvidence.hasFailures())
          return this.publishSavedReceipts(writer);
        await writer.fail(UNCLASSIFIED_FAILURE_MESSAGE);
        throw new AgentError(UNCLASSIFIED_FAILURE_MESSAGE, error);
      }
      // Nothing user-visible was done — propagate so the caller (and logs) see the
      // real, unrelated error instead of a masked generic one.
      await writer.deleteSentMessage();
      throw error;
    }

    // Only genuine failures page the admin: provider_down (chain unreachable / 5xx) and generic
    // (a recognized-but-uncategorized API error, including an exhausted-chain empty-response). The
    // transient / user-side classes — rate_limit (429), overloaded (529), timeout (our own 60s
    // abort) — are self-resolving and would only spam the operator, so they are logged warn and
    // skipped here. This is the SAME split as the warn-vs-error logging below.
    const isGenuineFailure =
      classification.kind === 'provider_down' || classification.kind === 'generic';
    if (isGenuineFailure) {
      // Throttled, fire-and-forget — never blocks the user path, never throws back into it.
      reportAiFailureToAdmin({
        groupId: this.ctx.groupId,
        telegramGroupId: this.ctx.telegramGroupId,
        userMessage,
        error,
      }).catch((reportErr) =>
        logger.error({ err: reportErr }, '[AGENT] admin failure report errored'),
      );
    }
    // Keep the original error (stack, status) in the logs — the user only sees the
    // short classified message, so this is the one place it's recorded at the boundary.
    // Server-side / unknown failures are error-level; transient client-side ones are warn.
    const logFields = { err: error, kind: classification.kind };
    const logMsg = '[AGENT] AI run failed — surfacing classified error to user';
    if (isGenuineFailure) {
      logger.error(logFields, logMsg);
    } else {
      logger.warn(logFields, logMsg);
    }
    if (
      this.financialEvidence.hasCompletedOperations() ||
      (this.writeToolRan && this.financialEvidence.hasFailures())
    )
      return this.publishSavedReceipts(writer);
    // Under the work log when tools ran (they may have changed data), else as a plain message
    await writer.fail(classification.userMessage);
    throw new AgentError(classification.userMessage);
  }

  private async publishSavedReceipts(writer: TelegramStreamWriter): Promise<string> {
    this.refreshFailureEvidence();
    const composeResponse = () =>
      `${this.financialEvidence.fallback()}\n\n${INCOMPLETE_RUN_MESSAGE}`;
    let response = composeResponse();
    writer.reset();
    writer.appendText(response);
    await writer.finalize();
    if (this.refreshFailureEvidence()) {
      response = composeResponse();
      writer.reset();
      writer.appendText(response);
    }
    await this.publishFinalAnswer(writer);
    return response;
  }

  /**
   * Run in batch mode — no streaming, no bot, no conversation history.
   * Used by smart advice system which wants the final text without side effects.
   */
  async runBatch(userMessage: string): Promise<string> {
    let result = '';
    const { text } = await aiStreamRound(
      {
        messages: [this.buildSystemMessage('', false), { role: 'user', content: userMessage }],
        maxTokens: 1500,
        chain: 'smart',
        purpose: 'agent_batch',
      },
      {
        onTextDelta: (delta) => {
          result += delta;
        },
      },
    );
    const answer = text || result;
    const checked = checkFinancialResponse(answer, []);
    return checked.approved && !checked.ambiguous ? answer : new FinancialEvidence().fallback();
  }

  /**
   * Retry wrapper: runs runAgentLoop with exponential backoff for transient API errors.
   */
  private async runWithRetry(
    messages: OpenAI.ChatCompletionMessageParam[],
    writer: TelegramStreamWriter,
    debugCtx: AiDebugRunContext | null,
    toolCallNames: string[],
  ): Promise<LoopAnswer> {
    // One overall deadline spanning all retries — a truly-stuck run is bounded
    // by RUN_DEADLINE_MS, not RUN_DEADLINE_MS × attempts. Once it fires, the
    // signal stays aborted, so any retry attempt aborts immediately.
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), RUN_DEADLINE_MS);
    // Messages are append-only; preserve their native replay and cache metadata identities.
    let transcriptCheckpoint = messages.slice();
    let checkpointWriteOffset = this.writeAttempts.length;
    const checkpoint = () => {
      transcriptCheckpoint = messages.slice();
      checkpointWriteOffset = this.writeAttempts.length;
      this.recovering = false;
      this.recoveryWrites = [];
    };

    try {
      for (let attempt = 0; attempt <= MAX_API_RETRIES; attempt++) {
        try {
          return await this.runAgentLoop(
            messages,
            writer,
            debugCtx,
            controller.signal,
            toolCallNames,
            false,
            checkpoint,
          );
        } catch (error) {
          // Overall deadline fired — stop retrying, surface the timeout.
          if (controller.signal.aborted) {
            throw error;
          }
          if (attempt < MAX_API_RETRIES && isRetryableError(error)) {
            const delay = getBackoffDelay(attempt, error);
            const errName = error instanceof Error ? error.message : String(error);
            logger.warn(
              `[AGENT] Attempt ${attempt + 1}/${MAX_API_RETRIES + 1} failed (${errName}), retrying in ${delay}ms`,
            );
            // Keep completed rounds visible. Recovery separately preserves confirmed writes
            // and refuses new expense creation when its occurrence remains ambiguous.
            this.prepareWriteRecovery(checkpointWriteOffset);
            messages.splice(0, messages.length, ...transcriptCheckpoint);
            messages.push({
              role: 'user',
              content:
                '[SYSTEM] The provider was interrupted. Continue from these completed tool results and do not repeat their operations. Only the unfinished round may be retried; its completed occurrences are reused once. An unknown write outcome remains unresolved and must not be repeated or disguised with different wording.',
            });
            writer.reset();
            toolCallNames.length = 0;
            await this.sleep(delay);
            continue;
          }

          throw error;
        }
      }
    } finally {
      clearTimeout(timeout);
    }
    throw new Error('[AGENT] Retry loop exhausted');
  }

  /**
   * Validate the no-tool answer and, on a REJECT, re-run the agent EXACTLY ONCE. The re-run is
   * then surfaced as-is: trusted if it grounded itself in tool calls, otherwise surfaced
   * best-effort with a warning. We deliberately do NOT re-validate the re-run — at a one-retry
   * cap a second validator verdict can't change the outcome (we surface the re-run either way),
   * so re-validating would only add a second validator round-trip on the unhappy path.
   */
  private async finalizeWithValidation(args: {
    userMessage: string;
    messages: OpenAI.ChatCompletionMessageParam[];
    writer: TelegramStreamWriter;
    debugCtx: AiDebugRunContext | null;
    toolCallNames: string[];
    initial: LoopAnswer;
  }): Promise<LoopAnswer> {
    const { userMessage, messages, writer, debugCtx, toolCallNames, initial } = args;

    const validation = await validateResponse({
      userMessage,
      toolCalls: toolCallNames,
      response: initial.text,
    });
    if (validation.approved) {
      logger.info('[AGENT] Validation APPROVED');
      return initial;
    }

    logger.info(`[AGENT] Validation REJECTED: ${validation.reason} — re-running once`);
    const retry = await this.rerunWithNote({
      messages,
      writer,
      debugCtx,
      toolCallNames,
      rejectedText: initial.text,
      ...(initial.assistantMessage ? { rejectedAssistant: initial.assistantMessage } : {}),
      note: `[SYSTEM] Your previous response was rejected by the quality validator. Reason: ${validation.reason}. You MUST call the appropriate tools and re-answer the question properly. Do NOT repeat the same mistake.`,
      toolFree: false,
    });

    // Surface the re-run either way; the only difference is how we log it.
    if (toolCallNames.length > 0) {
      // The re-run grounded its answer in tool calls — trust it (same rule as the entry guard).
      logger.info('[AGENT] Retry called tools — accepted');
    } else {
      // Cap: one re-run already happened and it still called no tools. Surface the re-run's answer
      // (still subject to the financial evidence guard) instead of looping toward timeout. This is
      // a quality cap, not a failure — no exception, and since no tools were called nothing was
      // mutated/persisted — so it stays a warn, not an admin failure report.
      logger.warn(
        { reason: validation.reason },
        '[AGENT] Validator rejected and the retry still used no tools — capping, surfacing best-effort answer',
      );
    }
    return retry;
  }

  /**
   * Re-run the agent loop once with a `[SYSTEM]` note after a rejected answer (validator reject,
   * or the model's reasoning inside the answer). `rejectedText` goes back into the history as the
   * assistant turn, or null to leave it out (leaked reasoning must not be fed back).
   * Intentionally a single attempt via `runAgentLoop` (not `runWithRetry`): the initial run
   * already spent its backoff budget, and capping the re-run at one attempt bounds total latency
   * — a transient error here propagates to the caller's catch instead of compounding the wait.
   */
  private async rerunWithNote(args: {
    messages: OpenAI.ChatCompletionMessageParam[];
    writer: TelegramStreamWriter;
    debugCtx: AiDebugRunContext | null;
    toolCallNames: string[];
    rejectedText: string | null;
    rejectedAssistant?: OpenAI.ChatCompletionMessageParam;
    note: string;
    /** Answer from the results already gathered: no tool rounds (writes must not run twice). */
    toolFree: boolean;
  }): Promise<LoopAnswer> {
    const { messages, writer, debugCtx, toolCallNames, rejectedText, note, toolFree } = args;
    // The re-run shares the run's deadline: it gets only the time left since the run started, so
    // the stall guard's time budget and this abort measure the same clock.
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      Math.max(0, RUN_DEADLINE_MS - (this.now() - this.trajectory.startedAt)),
    );

    writer.reset();
    // Candidates remain buffered. Refresh only the progress mark while repairing the answer;
    // a Telegram 429 can delay this edit, but never beyond the run deadline.
    await Promise.race([
      writer.flush(true),
      new Promise<void>((resolve) =>
        controller.signal.addEventListener('abort', () => resolve(), { once: true }),
      ),
    ]);
    toolCallNames.length = 0;

    if (rejectedText !== null)
      messages.push(args.rejectedAssistant ?? { role: 'assistant', content: rejectedText });
    messages.push({ role: 'user', content: note });

    try {
      const retry = await this.runAgentLoop(
        messages,
        writer,
        debugCtx,
        controller.signal,
        toolCallNames,
        toolFree,
      );
      logger.info(
        `[AGENT] Retry response (${retry.text.length} chars): "${retry.text.substring(0, 200)}${retry.text.length > 200 ? '...' : ''}"`,
      );
      return retry;
    } finally {
      clearTimeout(timeout);
    }
  }

  protected async sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Execute the streaming agent loop: stream text, call tools, repeat until done.
   */
  private async runAgentLoop(
    messages: OpenAI.ChatCompletionMessageParam[],
    writer: TelegramStreamWriter,
    debugCtx: AiDebugRunContext | null,
    signal: AbortSignal,
    toolCallNames: string[],
    /** Skip the tool rounds: go straight to the forced, tool-free final round. */
    toolFree = false,
    checkpoint?: () => void,
  ): Promise<LoopAnswer> {
    let totalToolCalls = 0;
    let assistantMessage: OpenAI.ChatCompletionMessageParam | undefined;
    // A tool-free re-run, or a run the stall guard already ended (a re-run after a forced answer),
    // goes straight to the forced final round: tools do not open again.
    let mustAnswer = toolFree || this.trajectory.finalizeReason !== null;
    let continueLoop = !mustAnswer;
    let round = 0;

    // No fixed round cap here: the stall guard ends the tool rounds (40-round and time caps, or a
    // stall with no escalation left), and the run deadline bounds everything.
    while (continueLoop) {
      // Tool rounds only get the time before the final-round reserve: a round still running then
      // is cut, so the forced answer keeps one full provider timeout before the run deadline.
      const toolTimeLeft =
        RUN_DEADLINE_MS - FINAL_ROUND_RESERVE_MS - (this.now() - this.trajectory.startedAt);
      if (toolTimeLeft <= 0) {
        this.endToolRounds('time_budget');
        mustAnswer = true;
        break;
      }
      round++;
      debugCtx?.logRound(round);

      const result = await this.streamToolRound(
        messages,
        writer,
        signal,
        AbortSignal.timeout(toolTimeLeft),
      );
      if (result === null) {
        // Only the tool-round time ran out (the run deadline did not): the cut round's partial
        // text is dropped and the forced round answers from what was gathered.
        writer.commitIntermediate();
        this.endToolRounds('time_budget');
        mustAnswer = true;
        break;
      }
      assistantMessage = result.assistantMessage;
      this.logRoundProvider(round, result, debugCtx);

      const executed = await this.executeRoundToolCalls(result, writer, debugCtx, toolCallNames);
      totalToolCalls += executed.dataCalls;
      // Schemas revealed by this round's discover / rejected calls reach the model next round.
      this.exposure.endRound();

      if (executed.results.length > 0) {
        writer.commitIntermediate();
        mustAnswer = await this.concludeToolRound(result, executed, messages, writer);
        checkpoint?.();
        continueLoop = !mustAnswer;
      } else {
        continueLoop = false;
      }
    }

    if (mustAnswer) {
      assistantMessage = await this.runForcedFinalRound({
        messages,
        writer,
        debugCtx,
        signal,
        toolFree,
        round,
      });
    }

    // Silence is a choice only for chatter the bot was not asked about. A run that changed data
    // (a write tool ran in any attempt) or was forced to answer (in any loop of the run — a
    // validator re-run included) must answer; after read-only tools the writer accepts only an
    // explicit [SKIP], an empty text is still a failed answer.
    await writer.finalize({
      allowSilence:
        !this.ctx.isMention &&
        this.trajectory.finalizeReason === null &&
        !this.writeToolRan &&
        !this.financialEvidence.hasFailures(),
    });

    const finalText = writer.getText();
    logger.info(
      `[AGENT] Final response (${finalText.length} chars): "${finalText.substring(0, 200)}${finalText.length > 200 ? '...' : ''}"`,
    );

    return { text: finalText, toolCount: totalToolCalls, assistantMessage };
  }

  /** One streamed tool round of the smart chain; null when only the tool-round time ran out. */
  private async streamToolRound(
    messages: OpenAI.ChatCompletionMessageParam[],
    writer: TelegramStreamWriter,
    signal: AbortSignal,
    toolTime: AbortSignal,
  ): Promise<StreamRoundResult | null> {
    const callbacks: StreamCallbacks = {
      onTextDelta: (text) => writer.appendText(text),
      onToolCallStart: (name) => writer.setToolLabel(name, {}),
    };
    try {
      return await aiStreamRound(
        {
          messages,
          tools: this.readOnlyRepair
            ? this.exposure
                .tools()
                .filter(
                  (tool) =>
                    tool.type === 'function' &&
                    (READ_ONLY_TOOL_NAMES[tool.function.name] === true ||
                      this.exposure.isDiscovery(tool.function.name)),
                )
            : this.exposure.tools(),
          maxTokens: 4096,
          temperature: 0.3,
          chain: 'smart',
          role: this.routingRole(),
          purpose: 'agent',
          signal: AbortSignal.any([signal, toolTime]),
          excludeProviders: [...this.trajectory.excludedProviders],
        },
        callbacks,
      );
    } catch (err) {
      if (signal.aborted || !toolTime.aborted) throw err;
      return null;
    }
  }

  /** Run every tool call of a round in order; `dataCalls` counts the ones that read or change data. */
  private async executeRoundToolCalls(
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
    logger.info(`[AGENT] Tool call: ${tc.name} ${JSON.stringify(input)}`);
    debugCtx?.logToolCall(tc.name, input);

    this.refreshFinancialRevision();
    const argsKey = canonicalJson(input);
    const isDiscovery = this.exposure.isDiscovery(tc.name);
    const unexposed = isDiscovery ? null : this.exposure.rejectUnexposedCall(tc.name);
    let rejected = !isDiscovery && !unexposed ? this.preflightError(tc.name, input) : null;
    // Never publish an unverified monetary argument (including a table) in the work log.
    writer.setToolLabel(tc.name, rejected ? {} : input);
    await writer.flush(true);
    if (this.refreshFinancialRevision() && !isDiscovery && !unexposed)
      rejected = this.preflightError(tc.name, input);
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
          `${tc.name}:${argsKey}`,
          isDiscovery,
          unexposed,
        );

    if (toolResult.success) {
      const preview = toolResult.output ? toolResult.output.substring(0, 300) : '(no output)';
      const total = toolResult.output?.length ?? 0;
      logger.info(
        `[AGENT] Tool result: ${tc.name} OK (${total} chars) preview: ${preview}${total > 300 ? '...' : ''}`,
      );
    } else {
      logger.info(`[AGENT] Tool result: ${tc.name} ERR: ${toolResult.error}`);
    }

    debugCtx?.logToolResult(
      tc.name,
      toolResult.success,
      toolResult.output,
      toolResult.error,
      toolResult.data,
      toolResult.summary,
    );
    writer.markToolResult(toolResult.success);

    return {
      entry: { id: tc.id, tool: tc.name, argsKey, result: toolResult },
      repeated,
      // Discovery and a rejected call read and change no data: neither counts as a data tool call
      // (a run of only those must still go through the no-tools answer validation).
      counted: !isDiscovery && !unexposed,
    };
  }

  private preflightError(name: string, input: Record<string, unknown>): string | null {
    if (this.readOnlyRepair && READ_ONLY_TOOL_NAMES[name] !== true) {
      return 'Not run: answer repair cannot execute write tools. Use the successful receipt already present.';
    }
    const currency = database.groups.findById(this.ctx.groupId)?.default_currency || 'EUR';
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

  /** Normalize the actual executor defaults so provider retries cannot disguise the same write. */
  private writeKey(name: string, input: Record<string, unknown>): string {
    const normalized = { ...input };
    if (name === 'add_expense' || name === 'set_budget') {
      const items = operationItems(name, input);
      if (items) {
        // Batch root fields are ignored by the executor; retain the ordered child occurrences.
        return `${name}:${canonicalJson({ items: items.map((item) => this.writeKey(name, item)) })}`;
      }
      const useDefaultCurrency =
        name === 'set_budget' ? normalized['currency'] === undefined : !normalized['currency'];
      if (useDefaultCurrency)
        normalized['currency'] =
          database.groups.findById(this.ctx.groupId)?.default_currency || 'EUR';
      normalized['currency'] =
        normalizeCurrencyCode(normalized['currency']) ?? normalized['currency'];
      if (name === 'add_expense') {
        normalized['date'] ||= format(new Date(), 'yyyy-MM-dd');
        normalized['comment'] ||= '';
      } else normalized['month'] ||= format(new Date(), 'yyyy-MM');
    }
    if (name === 'delete_budget') normalized['month'] ||= format(new Date(), 'yyyy-MM');
    return `${name}:${canonicalJson(normalized)}`;
  }

  private makeWriteAttempt(name: string, input: Record<string, unknown>): WriteAttempt {
    return {
      name,
      input,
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

  private prepareWriteRecovery(writeOffset: number): void {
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

  /** Compare actual mutation targets; budget deletion may resolve a category fuzzily. */
  private writeMaySupersede(previous: WriteAttempt, later: WriteAttempt): boolean {
    const before = parseToolInput(previous.key.slice(previous.name.length + 1)) || previous.input;
    const after = parseToolInput(later.key.slice(later.name.length + 1)) || later.input;
    const sameField = (field: string) =>
      before[field] !== undefined && before[field] === after[field];
    const category = (value: unknown) =>
      typeof value === 'string' ? normalizeCategoryName(value) : null;
    if (previous.name === 'set_budget' || previous.name === 'delete_budget') {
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
    const setting = (attempt: WriteAttempt) =>
      attempt.name === 'set_custom_prompt'
        ? 'custom_prompt'
        : attempt.name === 'update_group_setting'
          ? attempt.input['setting']
          : null;
    if (setting(previous) !== null) return setting(previous) === setting(later);
    if (previous.name === 'manage_category') {
      if (later.name === 'sync_from_sheets') return true;
      if (later.name === 'manage_category')
        return category(before['name']) === category(after['name']);
      return (
        (later.name === 'add_expense' || later.name === 'set_budget') &&
        category(before['name']) === category(after['category'])
      );
    }
    if (previous.name === 'delete_expense')
      return (
        later.name === 'sync_from_sheets' ||
        (later.name === 'delete_expense' && sameField('expense_id'))
      );
    if (previous.name === 'manage_recurring_pattern')
      return later.name === previous.name && sameField('pattern_id');
    return later.name === previous.name;
  }

  /** A receipt can replay its occurrence once, but cannot undo a later mutation by assertion. */
  private recoveredWriteIsCurrent(attempt: WriteAttempt, all: readonly WriteAttempt[]): boolean {
    if (attempt.name === 'add_expense') return true;
    const own = new Set(this.allWriteAttempts([attempt]));
    const leaves = [...own].filter((entry) => entry.children.length === 0);
    return !all.slice(all.indexOf(attempt) + 1).some((later) => {
      if (own.has(later) || later.children.length > 0) return false;
      const result = later.result;
      if (result?.operationNotRun && result.dataChanged !== true) return false;
      if (result && !result.success && result.dataChanged === false) return false;
      return leaves.some((entry) => this.writeMaySupersede(entry, later));
    });
  }

  /** Where a tool call's result comes from: discovery, rejection, the run's cache, a time stop, or the tool. */
  private async resolveToolResult(
    name: string,
    input: Record<string, unknown>,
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
      const all = this.allWriteAttempts();
      const matchesInput = (attempt: WriteAttempt, candidate: Record<string, unknown>) =>
        attempt.rawKey === `${name}:${canonicalJson(candidate)}` ||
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
      const sameDurableTarget = (
        attempt: WriteAttempt,
        candidate: Record<string, unknown> = input,
      ) => {
        if (attempt.name !== name) return false;
        const field =
          name === 'delete_expense'
            ? 'expense_id'
            : name === 'manage_recurring_pattern'
              ? 'pattern_id'
              : null;
        return (
          field !== null &&
          !Array.isArray(candidate[field]) &&
          candidate[field] !== undefined &&
          String(attempt.input[field]) === String(candidate[field])
        );
      };
      if (
        unknownExpense ||
        all.some(
          (attempt) => (matches(attempt) || sameDurableTarget(attempt)) && isUnknown(attempt),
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
      const completedTarget =
        name === 'add_expense'
          ? undefined
          : this.recoveryBaseline.find(
              (attempt) =>
                complete(attempt) &&
                !consumed.has(attempt) &&
                !attempt.children.some((child) => consumed.has(child)) &&
                this.recoveredWriteIsCurrent(attempt, all) &&
                (matches(attempt) || (name === 'delete_expense' && sameDurableTarget(attempt))),
            );
      if (completedTarget?.result) {
        this.consumeRecoveredWrite(completedTarget, consumed);
        return {
          toolResult: this.financialExecutionTrace.record(
            name,
            canonicalJson(completedTarget.input),
            completedTarget.result,
            'replayed',
            this.traceOrigin(completedTarget),
          ),
          repeated: true,
          writeAttempt: completedTarget,
        };
      }
      const previous = recoveryScope.find(
        (attempt) =>
          matches(attempt) &&
          complete(attempt) &&
          this.recoveredWriteIsCurrent(attempt, all) &&
          !consumed.has(attempt) &&
          !attempt.children.some((child) => consumed.has(child)),
      );
      if (previous?.result) {
        this.consumeRecoveredWrite(previous, consumed);
        return {
          toolResult: this.financialExecutionTrace.record(
            name,
            canonicalJson(previous.input),
            previous.result,
            'replayed',
            this.traceOrigin(previous),
          ),
          repeated: true,
          writeAttempt: previous,
        };
      }
      const items = operationItems(name, input);
      if (items?.some((item) => operationItems(name, item) !== null)) {
        const error =
          'Not run: nested batches are not supported. Supply one flat batch of atomic operations.';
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
      const needsChildRecovery =
        items &&
        (this.recovering ||
          parentRecoveryScope !== undefined ||
          this.recoveryBaseline.length > 0 ||
          retryBatch !== undefined ||
          items.some(
            (item) =>
              all.some(
                (attempt) =>
                  (matchesInput(attempt, item) || sameDurableTarget(attempt, item)) &&
                  isUnknown(attempt),
              ) || recoveryScope.some((attempt) => matchesInput(attempt, item)),
          ));
      if (items && needsChildRecovery) {
        const batchConsumed = retryBatch ? new Set<WriteAttempt>() : parentReplayed;
        const children: WriteAttempt[] = [];
        const childErrors: unknown[] = [];
        let childIndex = 0;
        const result = await executeBatchItems(items, name, async (item) => {
          if (childErrors.length > 0) throw childErrors[0];
          try {
            const priorChild = retryBatch?.children[childIndex++];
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
              `${name}:${canonicalJson(item)}`,
              false,
              null,
              recoveryScope,
              batchConsumed,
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
            children.push(child);
            return resolved.toolResult;
          } catch (error) {
            childErrors.push(error);
            throw error;
          }
        });
        // Batch item errors are returned results. A thrown run-level fault must stop all
        // further writes and reach failRun with every confirmed receipt still recorded.
        if (childErrors.length > 0) throw childErrors[0];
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
          plan.children = children;
          this.partialBatchPlans.add(plan);
        }
        // Recursive children already journaled their actual execution, replay or refusal.
        return { toolResult: result, repeated: false };
      }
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
    if (this.now() - this.trajectory.startedAt >= RUN_DEADLINE_MS - FINAL_ROUND_RESERVE_MS) {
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
    const toolResult = await this.runTool(name, input, isReadOnly, cacheKey, retryOf);
    const writeAttempt = isReadOnly ? undefined : this.writeAttempts[writeOffset];
    return { toolResult, repeated: false, ...(writeAttempt ? { writeAttempt } : {}) };
  }

  private async runTool(
    name: string,
    input: Record<string, unknown>,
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
        result = await executeTool(name, input, this.ctx);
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
      if (this.refreshFinancialRevision() && isReadOnly) {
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

  /**
   * After a round with tool calls: push the assistant turn and the tool results into the history,
   * let the stall guard judge the round and act on its decision. Returns whether the run must
   * now give its final answer.
   */
  private async concludeToolRound(
    result: StreamRoundResult,
    executed: ExecutedRound,
    messages: OpenAI.ChatCompletionMessageParam[],
    writer: TelegramStreamWriter,
  ): Promise<boolean> {
    messages.push(sanitizeAssistantToolCalls(result.assistantMessage));

    // Add tool results (OpenAI format: role=tool)
    const seed = this.trajectory.hashSeed;
    const calls: ToolCallRecord[] = [];
    for (const tr of executed.results) {
      const content = toolResultContent(tr.result);
      // Evidence for the forced-answer check: currencies a successful result names (an error
      // listing every supported code is not data).
      if (tr.result.success) this.noteResultCurrencies(content);
      calls.push({
        tool: tr.tool,
        argsHash: hashFeature(tr.argsKey, seed),
        resultHash: hashFeature(content, seed),
        isError: !tr.result.success,
      });

      messages.push({
        role: 'tool',
        tool_call_id: tr.id,
        content: executed.repeatedCallIds.has(tr.id)
          ? `[This exact call was already made earlier in this answer — same result again. Do not repeat it; use the result.]\n${content}`
          : content,
      });
    }

    const decision = this.trajectory.guard.next(
      {
        round: this.trajectory.guard.entries.length + 1,
        provider: result.providerUsed,
        elapsedMs: this.now() - this.trajectory.startedAt,
        calls,
      },
      nextProvider(
        'smart',
        [...this.trajectory.excludedProviders, result.providerUsed],
        this.routingRole(),
      ) !== null,
    );
    await this.applyStallDecision(decision, result.providerUsed, messages, writer);
    return decision.action === 'finalize';
  }

  /**
   * Currencies a successful result names — as whole-word codes (JSON fields like "currency":"RSD"
   * carry no amount next to them) or as amounts with a symbol ("10.00 $").
   */
  private noteResultCurrencies(content: string): void {
    for (const code of SUPPORTED_CURRENCIES) {
      if (new RegExp(`(?<![A-Za-z])${code}(?![A-Za-z])`).test(content)) {
        this.toolResultCurrencies.add(code);
      }
    }
    for (const code of amountCurrencies(content)) this.toolResultCurrencies.add(code);
  }

  /**
   * The tool rounds are over while the model still wanted tools: without a last round that
   * forbids tool calls the run would end with no text at all (prod 2026-10-12, a model making
   * one call per round). The tools stay declared with tool_choice 'none', which every
   * smart-chain provider accepted in that live check. This round may quote existing
   * successful results only; missing arithmetic stays unavailable until a read-only repair.
   */
  private async runForcedFinalRound(args: {
    messages: OpenAI.ChatCompletionMessageParam[];
    writer: TelegramStreamWriter;
    debugCtx: AiDebugRunContext | null;
    signal: AbortSignal;
    toolFree: boolean;
    round: number;
  }): Promise<OpenAI.ChatCompletionMessageParam | undefined> {
    const { messages, writer, debugCtx, signal, toolFree, round } = args;
    // A tool-free re-run already ends with its own note asking for the answer.
    if (!toolFree) messages.push({ role: 'user', content: FINAL_ANSWER_PROMPT });
    debugCtx?.logRound(round + 1);
    try {
      const final = await aiStreamRound(
        {
          messages,
          tools: this.readOnlyRepair
            ? this.exposure
                .tools()
                .filter(
                  (tool) =>
                    tool.type === 'function' &&
                    (READ_ONLY_TOOL_NAMES[tool.function.name] === true ||
                      this.exposure.isDiscovery(tool.function.name)),
                )
            : this.exposure.tools(),
          toolChoice: 'none',
          maxTokens: 4096,
          temperature: 0.3,
          chain: 'smart',
          role: this.routingRole(),
          purpose: 'agent_final',
          signal,
          excludeProviders: [...this.trajectory.excludedProviders],
        },
        { onTextDelta: (text) => writer.appendText(text) },
      );
      this.logRoundProvider(round + 1, final, debugCtx);
      this.warnOnForcedAnswerAnomalies(final);
      // Calls ignored after tool_choice none have no results; never replay that invalid turn.
      return final.toolCalls.length === 0 ? final.assistantMessage : undefined;
    } catch (err) {
      if (signal.aborted) {
        // The run deadline fired: report the timeout whatever error the round ended with.
        // runWithRetry never retries once the deadline fired, so no tool round is replayed.
        const deadlineError = new Error('AI overall deadline exceeded', { cause: err });
        deadlineError.name = 'AbortError';
        throw deadlineError;
      }
      // Rethrowing would make runWithRetry replay all tool rounds, and write tools
      // (add_expense, …) would run twice. The finalize below shows the failure message.
      logger.warn(
        { err },
        '[AGENT] Forced final answer round failed — showing the failure message',
      );
    }
  }

  private warnOnForcedAnswerAnomalies(final: StreamRoundResult): void {
    const unseen = amountCurrencies(final.text).filter(
      (code) => !this.toolResultCurrencies.has(code),
    );
    if (unseen.length > 0) {
      // Not blocked: a log signal for review and the phase-1 dataset, not a verifier.
      logger.warn(
        { currencies: unseen, provider: final.providerUsed },
        '[AGENT] Forced final answer names amounts in a currency not in any tool result — possibly invented',
      );
    }
    if (final.toolCalls.length > 0) {
      // The provider ignored tool_choice 'none'. Its calls never run: once the tool rounds are
      // over only the text counts (none of the providers did this in the 2026-10-12 smoke).
      logger.warn(
        { provider: final.providerUsed, toolCalls: final.toolCalls.map((tc) => tc.name) },
        '[AGENT] Forced final round returned tool calls despite tool_choice none — ignored',
      );
    }
  }

  /** Record which provider actually answered — the chain can fall back on any round. */
  private logRoundProvider(
    round: number,
    result: StreamRoundResult,
    debugCtx: AiDebugRunContext | null,
  ): void {
    logger.info(
      { round, provider: result.providerUsed, toolCalls: result.toolCalls.length },
      '[AGENT] Round answered',
    );
    debugCtx?.logProvider(result.providerUsed);
    const { providers } = this.trajectory;
    if (!providers.includes(result.providerUsed)) providers.push(result.providerUsed);
    this.trajectory.lastProvider = result.providerUsed;
  }

  /**
   * Act on the stall guard's decision after a tool round (`finalize` only needs the reason kept:
   * the caller then runs the forced final round). `provider` answered the round just judged.
   */
  private async applyStallDecision(
    decision: StallDecision,
    provider: string,
    messages: OpenAI.ChatCompletionMessageParam[],
    writer: TelegramStreamWriter,
  ): Promise<void> {
    switch (decision.action) {
      case 'continue':
        return;
      case 'nudge':
        this.trajectory.repairing = true;
        logger.warn(
          { signal: decision.signal, provider },
          '[AGENT] Stall detected — nudging the model to change course',
        );
        messages.push({
          role: 'user',
          content: `[SYSTEM] You are going in circles: ${STALL_DESCRIPTIONS[decision.signal]}. Do not repeat tool calls. If the tool results above already answer the question, answer now. Otherwise change approach: for totals call get_expenses with summary_only and currency (converted per-category and grand totals in one call), or read all the pages; one calculate call takes a whole expression. ${PARTIAL_DATA_RULE}`,
        });
        return;
      case 'handoff': {
        // The stalled model stays out for the rest of the run (retries and the forced round too);
        // the next one gets the whole history, every tool result included.
        this.trajectory.excludedProviders.push(provider);
        this.trajectory.repairing = true;
        const next = nextProvider('smart', this.trajectory.excludedProviders, this.routingRole());
        logger.warn(
          { signal: decision.signal, from: provider, to: next },
          '[AGENT] Stall detected — handing the run to the next provider',
        );
        messages.push({
          role: 'user',
          content: `[SYSTEM] You are taking over this answer from another model that got stuck (${STALL_DESCRIPTIONS[decision.signal]}). The tool results above are real — reuse them and do not call the same tools again. Answer the user, calling only the tools that are still needed. ${PARTIAL_DATA_RULE}`,
        });
        await writer.addWorkLogNote(`🔄 Передаю задачу ${next ?? 'другой модели'}…`);
        return;
      }
      case 'finalize':
        this.endToolRounds(decision.reason);
        return;
    }
  }

  /**
   * Routing role of the next agent round (stage B3), or undefined for the legacy chain: roles
   * routing must be on for this Telegram user, and a run the stall guard already stepped in on is
   * repair, otherwise executor. Rounds already executed are never replayed — a round is one request.
   */
  private routingRole(): Role | undefined {
    if (!rolesRoutingAppliesTo(env.AI_ROUTING, env.AI_ROUTING_USER_IDS, this.ctx.telegramUserId)) {
      return undefined;
    }
    return this.trajectory.repairing ? 'repair' : 'executor';
  }

  /** No more tool rounds in this run: the forced final round answers from what was gathered. */
  private endToolRounds(reason: FinalizeReason): void {
    this.trajectory.finalizeReason = reason;
    logger.warn(
      { reason, toolRounds: this.trajectory.guard.entries.length },
      '[AGENT] Tool rounds over — forcing a final answer with tool calls forbidden',
    );
  }

  /**
   * Store the finished run's features (stall-classifier dataset). Best effort: a failed write is
   * logged and never reaches the user.
   */
  private recordTrajectory(outcome: AgentRunOutcome, errorKind: string | null = null): void {
    this.lastRunOutcome = outcome;
    const run = this.trajectory;
    try {
      database.agentTrajectories.create({
        groupId: this.ctx.groupId,
        startedAt: run.startedAt,
        finishedAt: this.now(),
        outcome,
        errorKind,
        isMention: this.ctx.isMention === true,
        // Every call the model made in a tool round, malformed ones included — the same calls
        // the round rows list.
        toolCalls: run.guard.entries.reduce((sum, entry) => sum + entry.calls.length, 0),
        nudges: run.guard.nudges,
        handoffs: run.guard.handoffs,
        providers: run.providers,
        answerProvider: outcome === 'error' ? null : run.lastProvider,
        finalizeReason: run.finalizeReason,
        rounds: run.guard.entries.map((entry) => ({
          round: entry.round,
          provider: entry.provider,
          elapsedMs: entry.elapsedMs,
          calls: entry.calls,
          decision: entry.decision.action,
          reason:
            'signal' in entry.decision
              ? entry.decision.signal
              : 'reason' in entry.decision
                ? entry.decision.reason
                : null,
        })),
      });
    } catch (err) {
      logger.error({ err }, '[AGENT] Failed to record the run trajectory');
    }
  }

  /** Clock of the stall guard and the trajectory log; a seam for tests. */
  protected now(): number {
    return Date.now();
  }

  /**
   * One system message: the static rules first (identical for every request, so a provider prefix
   * cache can reuse them), then the mode-static tool index (hybrid/lazy tool schemas), then the
   * per-request block (date, user, forum state, custom instructions). One message, not two: HF chat templates may reject adjacent system messages.
   * No data dumps -- data comes from tools.
   */
  private buildSystemMessage(toolIndex: string, cacheHistory = true): SystemMessage {
    return cacheableSystemMessage(
      buildSystemPrompt(this.ctx, new Date(), toolIndex),
      buildSystemPromptPrefix(toolIndex),
      cacheHistory,
    );
  }

  /**
   * Convert stored chat messages to OpenAI message format
   */
  private buildHistoryMessages(history: ChatMessage[]): OpenAI.ChatCompletionMessageParam[] {
    return history.map((msg) => ({
      role: msg.role as 'user' | 'assistant',
      content: msg.content,
    }));
  }
}
