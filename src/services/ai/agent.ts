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

import type { Bot } from 'gramio';
import type OpenAI from 'openai';
import { TextDeliveryCancelledError } from '../../bot/telegram-text-boundary';
import { SUPPORTED_CURRENCIES } from '../../config/constants';
import { env } from '../../config/env';
import { database } from '../../database';
import type { AgentRunOutcome } from '../../database/repositories/agent-trajectory.repository';
import type { ChatMessage } from '../../database/types';
import { AgentError } from '../../errors';
import { createLogger } from '../../utils/logger.ts';
import { amountCurrencies, sanitizeAssistantToolCalls, toolResultContent } from './agent-helpers';
import { AgentToolExecution, type ExecutedRound } from './agent-tool-execution';
import { newTrajectory, type RunTrajectory, recordTrajectory } from './agent-trajectory';
import { cacheableSystemMessage } from './claude-cache-prefix';
import { AiDebugLogger, type AiDebugRunContext } from './debug-logger';
import { reportAiFailureToAdmin } from './error-reporter';
import {
  checkFinancialResponse,
  FinancialEvidence,
  monetaryRequestContext,
} from './financial-evidence';
import { guardFinancialAnswer } from './financial-response-guard';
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
import { buildToolIndex, createToolExposure, type ToolExposure } from './tool-exposure';
import { type ToolSchemaMode, toolSchemaModeFor } from './tool-schema-mode';
import { READ_ONLY_TOOL_NAMES } from './tools';
import type { AgentContext } from './types';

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
class FirstAnswerDeliveryError extends AgentError {}

const DELIVERY_FAILURE_MESSAGE = '⚠️ Ответ подготовлен, но доставить его не удалось.';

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

export class ExpenseBotAgent extends AgentToolExecution {
  /** Tool schemas the model sees in this run (hybrid/lazy modes reveal more on request). */
  protected override exposure: ToolExposure;
  private lastRunOutcome: AgentRunOutcome | null = null;
  /** Currency codes seen in this run's tool results (see amountCurrencies). */
  private readonly toolResultCurrencies = new Set<string>();
  /** Stall guard state and features of the current run (reset at the start of each run). */
  private trajectory: RunTrajectory = newTrajectory(0);

  constructor(_apiKey: string, ctx: AgentContext) {
    super(ctx);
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
    this.resetToolState();
    this.toolResultCurrencies.clear();
    this.trajectory = newTrajectory(this.now());
    // Clear all previous-run state before a fallible source read or startup lookup.
    this.initializeFinancialRevision();
    try {
      database.agentTrajectories.markFollowUp(this.ctx.groupId, this.trajectory.startedAt);
    } catch (err) {
      logger.error({ err }, '[AGENT] Failed to mark the previous run trajectory as followed up');
    }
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
    await this.publishFinalAnswer(writer, answer.text, debugCtx);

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
    response: string,
    debugCtx: AiDebugRunContext | null = null,
    guard = this.financialEvidence.checkResponse(response).financial
      ? this.financialPublicationGuard()
      : () => true,
  ): Promise<void> {
    try {
      await writer.publish(guard);
    } catch (error) {
      if (error instanceof TextDeliveryCancelledError) throw error;
      logger.error({ err: error }, '[AGENT] Final answer delivery failed');
      debugCtx?.logError('delivery: final answer was not acknowledged');
      debugCtx?.flush();
      if (this.lastRunOutcome !== 'error') this.recordTrajectory('error', 'delivery');
      this.refreshFailureEvidence();
      const history =
        this.financialEvidence.hasCompletedOperations() || this.financialEvidence.hasFailures()
          ? this.financialEvidence.operationFallback().text + '\n\n' + DELIVERY_FAILURE_MESSAGE
          : DELIVERY_FAILURE_MESSAGE;
      await writer.reportPartialDelivery(DELIVERY_FAILURE_MESSAGE);
      throw new FirstAnswerDeliveryError(history, error);
    }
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
    if (error instanceof PartialAnswerDeliveryError || error instanceof FirstAnswerDeliveryError)
      throw error;
    this.refreshFailureEvidence();
    if (error instanceof TextDeliveryCancelledError && !this.writeToolRan) {
      const response = this.financialEvidence.fallback();
      writer.reset();
      writer.appendText(response);
      await writer.finalize();
      await this.publishFinalAnswer(writer, response, debugCtx);
      this.recordTrajectory('no_answer');
      return response;
    }
    const classification = classifyAiError(error);
    debugCtx?.logError(
      `${classification?.kind ?? 'unclassified'}: ${error instanceof Error ? error.message : String(error)}`,
    );
    debugCtx?.flush();
    this.recordTrajectory('error', classification?.kind ?? 'unclassified');
    if (!classification) return this.failUnclassifiedRun(error, writer);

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

  private async failUnclassifiedRun(error: unknown, writer: TelegramStreamWriter): Promise<string> {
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

  private async publishSavedReceipts(writer: TelegramStreamWriter): Promise<string> {
    this.refreshFailureEvidence();
    const publication = this.financialEvidence.operationFallback();
    const response = `${publication.text}\n\n${INCOMPLETE_RUN_MESSAGE}`;
    writer.reset();
    writer.appendText(response);
    await writer.finalize();
    await this.publishFinalAnswer(writer, response, null, () => {
      this.refreshFailureEvidence();
      return publication.isCurrent();
    });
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

  /** Best-effort feature persistence never changes the terminal user outcome. */
  private recordTrajectory(outcome: AgentRunOutcome, errorKind: string | null = null): void {
    this.lastRunOutcome = outcome;
    recordTrajectory(this.ctx, this.trajectory, () => this.now(), outcome, errorKind);
  }

  protected override runStartedAt(): number {
    return this.trajectory.startedAt;
  }

  /** Clock of the stall guard and the trajectory log; a seam for tests. */
  protected override now(): number {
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
