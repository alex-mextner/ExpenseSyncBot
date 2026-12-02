/**
 * Unified AI streaming round with automatic provider fallback.
 *
 * Three chains, selected via options.chain:
 *   SMART: configured AI_SMART_CHAIN, default z.ai ${AI_MODEL} → Claude ${CLAUDE_MODEL} → HF ${HF_MODEL}
 *   FAST:  configured AI_FAST_CHAIN, default z.ai ${AI_FAST_MODEL} → Claude ${CLAUDE_FAST_MODEL} → HF ${HF_FAST_MODEL}
 *   OCR:   Claude ${CLAUDE_VISION_MODEL} → HF ${HF_VISION_MODEL}     (vision-only)
 * The Claude slot is skipped when its key is absent (OCR then runs HF-only); the OCR order is fixed.
 *
 * Callers that need live updates pass `onTextDelta` / `onToolCallStart` callbacks.
 * Callers that just want the final text (validator, prefill, merchant-agent) omit callbacks.
 *
 * Fallback rules:
 *  - Any error (including 4xx)             → try next provider in the chain
 *  - Provider streams text then fails      → propagate (cannot splice another model's output)
 *  - All providers exhausted               → throw an aggregated error (status/code chosen
 *                                            order-independently, see pickRepresentativeError)
 *
 * A durable circuit (provider-circuit.ts) skips a provider slot whose account or model reported it
 * cannot serve requests (quota or credits spent, key rejected, repeated connection failures) without
 * sending a request, until the time the provider itself stated (Retry-After, a reset timestamp) or a
 * backoff has passed; a single probe then decides. The state survives restarts.
 * The agent's stall handoff (stall-guard.ts) passes `excludeProviders` to keep a stalled model out
 * of the rest of a run; `nextProvider` names the slot such a round would try first.
 */

import OpenAI from 'openai';
import { type ChainOrder, env } from '../../config/env';
import type {
  AiPromptSize,
  AiUsageErrorClass,
  AiUsageEventInput,
} from '../../database/repositories/ai-usage-events.repository';
import { createLogger } from '../../utils/logger';
import { claudeClient, hfClient, openrouterClient, zaiClient } from './clients';
import {
  computeCostMicroUsd,
  isExcludedModel,
  isQualifiedFor,
  type ModelPreset,
  presetRequestParams,
  type Role,
} from './model-presets';
import { estimatePromptSize } from './prompt-size';
import {
  admitProvider,
  type CircuitContext,
  type CircuitFailureClass,
  peekProvider,
  providerCircuitKey,
  settleAnswered,
  settleFailure,
  settleInconclusive,
  settleResponded,
} from './provider-circuit';
import type { ProviderId } from './provider-ids';
import { recordAiUsage } from './usage-recorder';

const logger = createLogger('ai-streaming');

// ── Constants ───────────────────────────────────────────────────────────────

const DEFAULT_TEMPERATURE = 0.3;

/**
 * Per-provider wall-clock budget. Each provider in the fallback chain gets its
 * own fresh timeout — a slow/hung provider aborts after this and the loop tries
 * the next one with a clean signal. NOT shared across providers, so one stuck
 * provider does not poison the fallback chain.
 */
const PER_PROVIDER_TIMEOUT_MS = 45_000;

// ── Types ───────────────────────────────────────────────────────────────────

export type ChainName = 'smart' | 'fast' | 'ocr';

/** What a round is for — stored with every usage event so spend and failures can be told apart by feature. */
export type AiPurpose =
  | 'agent'
  | 'agent_final'
  | 'agent_batch'
  | 'advice'
  | 'validator'
  | 'advice_validator'
  | 'prefill'
  | 'merchant'
  | 'receipt_parse'
  | 'receipt_summary'
  | 'ocr'
  | 'dev_agent'
  | 'code_review'
  | 'replay'
  | 'probe';

export interface StreamToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface StreamRoundResult {
  text: string;
  toolCalls: StreamToolCall[];
  finishReason: string;
  /** Full assistant message for appending to conversation history */
  assistantMessage: OpenAI.ChatCompletionMessageParam;
  /** Which provider slot actually produced the result (e.g. "z.ai (glm-5.3)") */
  providerUsed: string;
}

export interface StreamRoundOptions {
  messages: OpenAI.ChatCompletionMessageParam[];
  tools?: OpenAI.ChatCompletionTool[];
  /**
   * 'none': the model sees `tools` but must answer in text. For a round whose history holds tool
   * calls but must not make new ones. Sent only together with `tools`.
   */
  toolChoice?: 'none';
  maxTokens: number;
  temperature?: number;
  /** Which chain to run. Default: 'smart'. */
  chain?: ChainName;
  /**
   * Routing role of the round (stage B3). Takes effect only on the smart chain while
   * AI_ROUTING=roles; the caller decides which users it applies to (rolesRoutingAppliesTo).
   */
  role?: Role | undefined;
  /** What this round is for; recorded with the usage events of every provider attempt. */
  purpose: AiPurpose;
  /** Overall caller deadline. When aborted, the fallback chain stops immediately. */
  signal?: AbortSignal;
  /**
   * Slot names (`StreamRoundResult.providerUsed`) this round must not use: a model the agent
   * handed the run away from stays out for the rest of that run.
   */
  excludeProviders?: readonly string[];
  /** Per-provider timeout override (defaults to PER_PROVIDER_TIMEOUT_MS). For tests. */
  perProviderTimeoutMs?: number;
}

export interface StreamCallbacks {
  onTextDelta?: (text: string) => void;
  onToolCallStart?: (name: string) => void;
}

// ── Error helpers (exported for tests) ──────────────────────────────────────

/**
 * Build an Error classified as an abort. A plain Error with name='AbortError'
 * (not a DOMException) so upstream `error.name === 'AbortError'` checks match
 * the existing convention and the timeout user message fires.
 */
function makeAbortError(message: string): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

// Internal tag: marks a thrown stream error as "the provider had already emitted output (text or a
// tool-call chunk) before failing" — i.e. it was reachable. A Symbol keeps it off any real error
// shape so it never collides with status/code/message.
const PROVIDER_RESPONDED: unique symbol = Symbol('providerResponded');
interface RespondedTag {
  [PROVIDER_RESPONDED]?: boolean;
}

function markProviderResponded(error: unknown, responded: boolean): void {
  if (responded && error && typeof error === 'object') {
    (error as RespondedTag)[PROVIDER_RESPONDED] = true;
  }
}

function providerResponded(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as RespondedTag)[PROVIDER_RESPONDED]);
}

// ── Token usage and attempt failure classes (stored in ai_usage_events) ─────

/** Token counts of one attempt. NULL = the provider did not report it; a reported 0 stays 0. */
export interface TokenUsage {
  promptTokens: number | null;
  completionTokens: number | null;
  reasoningTokens: number | null;
  cachedTokens: number | null;
}

const UNKNOWN_USAGE: TokenUsage = {
  promptTokens: null,
  completionTokens: null,
  reasoningTokens: null,
  cachedTokens: null,
};

function reportedTokens(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

/** The OpenAI-compatible usage object of a stream's final chunk → nullable token counts. */
export function normalizeUsage(usage: OpenAI.CompletionUsage | null | undefined): TokenUsage {
  if (!usage) return UNKNOWN_USAGE;
  return {
    promptTokens: reportedTokens(usage.prompt_tokens),
    completionTokens: reportedTokens(usage.completion_tokens),
    reasoningTokens: reportedTokens(usage.completion_tokens_details?.reasoning_tokens),
    cachedTokens: reportedTokens(usage.prompt_tokens_details?.cached_tokens),
  };
}

// Internal tag: carries the tokens a provider reported before its attempt failed (an empty answer
// still bills tokens) from the slot to the usage event of the failed attempt.
const ATTEMPT_USAGE: unique symbol = Symbol('attemptUsage');
interface AttemptUsageTag {
  [ATTEMPT_USAGE]?: TokenUsage;
}

function tagAttemptUsage(error: unknown, usage: TokenUsage): void {
  if (error && typeof error === 'object') (error as AttemptUsageTag)[ATTEMPT_USAGE] = usage;
}

function attemptUsage(error: unknown): TokenUsage {
  const tag =
    error && typeof error === 'object' ? (error as AttemptUsageTag)[ATTEMPT_USAGE] : undefined;
  return tag ?? UNKNOWN_USAGE;
}

/** A provider answered 200 but produced no text and no tool call (z.ai reasoning-only replies, a refusal). */
export class EmptyProviderResponseError extends Error {
  constructor(slotName: string) {
    super(
      `Provider ${slotName} returned empty response (no text, no tool calls) — treating as failure`,
    );
    this.name = 'EmptyProviderResponseError';
  }
}

/**
 * An out-of-credits / exhausted-quota answer, as opposed to a plain per-minute rate limit. z.ai
 * answers 429 "Weekly/Monthly Limit Exhausted. Your limit will reset at …" (live, 2026-10-23).
 */
const QUOTA_TEXT = /quota|credit|usage limit|limit exhausted|will reset/i;

export interface AttemptFailure {
  errorClass: AiUsageErrorClass;
  /** HTTP status when the provider answered with one. */
  httpStatus: number | null;
}

/**
 * Failure class of one provider attempt, from the SDK error's status, code and name. Only the
 * class and status are kept — never the provider's error body. `callerAborted` (the caller's
 * overall deadline) and `providerTimedOut` (this slot's own timer) take precedence over the error
 * shape: both surface as the same APIUserAbortError. A status-less connection failure is `server`
 * (provider unreachable), matching classifyAiError's provider_down.
 */
export function classifyAttemptFailure(
  error: unknown,
  signals: { callerAborted: boolean; providerTimedOut: boolean },
): AttemptFailure {
  const status = numericStatus(error);
  const failure = (errorClass: AiUsageErrorClass): AttemptFailure => ({
    errorClass,
    httpStatus: status ?? null,
  });

  if (signals.callerAborted) return failure('aborted');
  if (signals.providerTimedOut) return failure('timeout');
  if (error instanceof EmptyProviderResponseError) return failure('empty');

  if (status !== undefined) {
    if (status === 402) return failure('quota');
    if (status === 429 || status === 400) {
      if (QUOTA_TEXT.test(errorText(error))) return failure('quota');
      return failure(status === 429 ? 'rate_limit' : 'bad_request');
    }
    if (status === 401 || status === 403) return failure('auth');
    if (status === 408) return failure('timeout');
    if (status >= 500) return failure('server');
    if (status >= 400) return failure('bad_request');
    return failure('other');
  }

  if (
    error instanceof OpenAI.APIConnectionTimeoutError ||
    errorCode(error) === 'ETIMEDOUT' ||
    /timed out|timeout/i.test(errorText(error))
  ) {
    return failure('timeout');
  }
  if (isAbortLike(error)) return failure('aborted');
  if (isConnectionLike(error)) return failure('server');
  return failure('other');
}

/**
 * Provider-down: 5xx or a connection/network failure. Means "try next", retrying same provider is
 * hopeless. A DEFINED status is authoritative (only >= 500 is down) — a concrete 4xx is a client
 * error and stays non-retryable even if its message mentions "connection"/"timed out", matching
 * classifyAiError (which keeps a non-429 4xx generic). Only a STATUS-LESS error falls through to
 * isConnectionLike (code/message), so an `APIConnectionError` outage aggregate (no status, joined
 * "Connection error" message) is still recognised. (429 retryability is handled by isRetryableError.)
 */
function isProviderDown(error: unknown): boolean {
  const status = numericStatus(error);
  if (status !== undefined) return status >= 500;
  return isConnectionLike(error);
}

/**
 * Retryable for same-provider retry (backoff): 429, 5xx, timeout, abort.
 * NOT used for cross-provider fallback — the chain always tries the next provider.
 * Status is read structurally so the aggregate chain error (a plain `Error` with a copied transient
 * `status`) stays retryable — otherwise a chain that ends in 5xx/429 would silently lose its retry.
 */
export function isRetryableError(error: unknown): boolean {
  if (isProviderDown(error)) return true;
  if (numericStatus(error) === 429) return true;
  if (error instanceof Error && error.name === 'AbortError') return true;
  // OpenAI SDK v6: APIUserAbortError extends APIError with status=undefined —
  // catches abort errors that don't set .name to 'AbortError'.
  if (error instanceof OpenAI.APIError && error.status === undefined) return true;
  return false;
}

function readErrorHeader(error: unknown, name: string): string | undefined {
  const headers = (error as { headers?: unknown } | null | undefined)?.headers;
  if (!headers || typeof headers !== 'object') return undefined;
  const maybeGet = (headers as { get?: (key: string) => string | null }).get;
  if (typeof maybeGet === 'function') {
    return maybeGet.call(headers, name) ?? undefined;
  }
  const record = headers as Record<string, unknown>;
  const value = record[name] ?? record[name.toLowerCase()];
  return typeof value === 'string' ? value : undefined;
}

/** Exponential backoff: 2s → 6s → 18s capped at 30s. 429 uses Retry-After if present. */
export function getBackoffDelay(attempt: number, error: unknown): number {
  if (numericStatus(error) === 429) {
    const retryAfter = readErrorHeader(error, 'retry-after');
    if (retryAfter) {
      const seconds = Number.parseFloat(retryAfter);
      if (!Number.isNaN(seconds) && seconds > 0) return Math.min(seconds * 1000, 30_000);
    }
    return 5000;
  }
  return Math.min(2000 * 3 ** attempt, 30_000);
}

// ── Provider slots ──────────────────────────────────────────────────────────

/**
 * Wall-clock shape of one successful stream, in whole milliseconds. `firstTokenMs` runs from the
 * request start to the first content or tool-call delta (thinking that is billed but not streamed
 * sits inside it); `generationMs` from that delta to the last content or tool-call delta, so the
 * trailing usage-only chunk does not stretch the window. A one-delta answer has `generationMs` 0.
 */
export interface StreamTiming {
  firstTokenMs: number | null;
  generationMs: number | null;
}

const UNKNOWN_TIMING: StreamTiming = { firstTokenMs: null, generationMs: null };

/** What a slot hands back: the caller-facing result plus the tokens the provider reported and the stream timing. */
interface SlotOutput {
  result: StreamRoundResult;
  usage: TokenUsage;
  timing: StreamTiming;
}

interface ProviderSlot {
  /** Human-readable, per-model label for logs/errors, e.g. "z.ai (glm-5.3)". */
  name: string;
  /** Stable endpoint id shared across chains/models — with the model, it names the slot's circuit. */
  key: ProviderId;
  /** Model id the slot sends, e.g. "glm-5.3". */
  model: string;
  /** Registry preset the slot runs (role-routed slots only). */
  presetId?: string;
  /** Role whose chain this slot belongs to; unset on legacy-chain slots. */
  role?: Role;
  stream: (opts: StreamRoundOptions, cbs: StreamCallbacks) => Promise<SlotOutput>;
}

interface SlotOptions {
  /**
   * Anthropic (Claude) request shape: never send `temperature` (Claude 5.x → 400 "temperature is
   * deprecated"); thinking and max_tokens come from claudeRequestParams(model, maxTokens).
   */
  anthropic?: boolean;
  /**
   * Role-routed slot: the preset's measured settings (reasoning effort, temperature, output
   * ceiling) replace the caller defaults. Ignored on Anthropic slots, whose request shape is fixed
   * by claudeRequestParams.
   */
  preset?: ModelPreset;
  /** Provider id of the slot; picks the preset's per-provider settings. */
  provider?: ProviderId;
}

/**
 * Extra output tokens granted on top of the caller's budget when Claude thinks. Thinking is billed
 * against the same max_tokens as the visible answer: Sonnet 5.5 spent ~150 tokens thinking on a
 * 10-item prefill prompt and truncated the answer in 3/6 calls at max_tokens=200.
 * max_tokens is only a cap — unused reserve costs nothing. No clamp to the model's output ceiling is
 * needed: measured ceiling for claude-sonnet-5-5 is 128000 (2026-10-10), and the largest caller
 * budget is 8192, so 8192 + 8192 stays far below it (#144).
 */
export const CLAUDE_THINKING_RESERVE_TOKENS = 8192;

/** Anthropic-only request fields accepted by its OpenAI-compat endpoint; the SDK forwards them as-is. */
interface ClaudeParams {
  max_tokens: number;
  thinking?: { type: 'disabled' };
}

/**
 * Thinking settings for a Claude model (measured against the live API, 2026-10). Sonnet/Opus/Fable
 * (and any unlisted model) think at the model's own level — the OpenAI-compat endpoint ignores
 * `reasoning_effort`, `output_config.effort` and `thinking.budget_tokens`, so none is sent (#146) —
 * with CLAUDE_THINKING_RESERVE_TOKENS on top, so the caller's whole budget stays available for the
 * visible answer. Haiku serves the latency-sensitive fast chain (validators, prefill) and runs with
 * thinking disabled: with thinking on it spent the entire small budget (validators 256, prefill 200)
 * and streamed zero text. The endpoint rejects explicit adaptive thinking and handles tool rounds
 * without thinking blocks in the history.
 */
export function claudeRequestParams(model: string, maxTokens: number): ClaudeParams {
  if (model.startsWith('claude-haiku')) {
    return { thinking: { type: 'disabled' }, max_tokens: maxTokens };
  }
  return { max_tokens: maxTokens + CLAUDE_THINKING_RESERVE_TOKENS };
}

/** Budget/sampling fields for one chat request: Claude shape for Anthropic slots, otherwise max_tokens + temperature. */
export function chatRequestParams(
  model: string,
  maxTokens: number,
  temperature: number,
  anthropic: boolean,
): ClaudeParams | { max_tokens: number; temperature: number } {
  return anthropic ? claudeRequestParams(model, maxTokens) : { max_tokens: maxTokens, temperature };
}

/**
 * Endpoint+model pairs (`key:model`) that answered 400/422 to `stream_options`. They are asked
 * without it from then on; their usage rows carry NULL tokens. Per model, not per endpoint: HF
 * Router fronts different backends per model. Module state, like the provider circuit's in-memory fallback.
 */
const providersWithoutStreamingUsage = new Set<string>();

/** Forget which endpoints rejected `stream_options` (tests). */
export function resetStreamingUsageCompatibility(): void {
  providersWithoutStreamingUsage.clear();
}

/**
 * A 400/422 that names the streaming-usage option: the request itself is
 * fine without it, so it is retried instead of failing over — the last fallback (HF Router) is
 * one endpoint in front of many backends, and an unsupported option there must not cost the chain
 * its only remaining slot.
 */
function rejectsUsageStreamOption(error: unknown): boolean {
  const status = numericStatus(error);
  if (status !== 400 && status !== 422) return false;
  return /stream_options|include_usage/i.test(errorText(error));
}

/**
 * Standard OpenAI streaming adapter. Works for any OpenAI-compat provider
 * (z.ai, Claude, HF, OpenRouter) via the shared OpenAI SDK.
 */
function streamingSlot(
  name: string,
  key: ProviderId,
  getClient: () => OpenAI,
  model: string,
  slotOptions: SlotOptions = {},
): ProviderSlot {
  return {
    name,
    key,
    model,
    ...(slotOptions.preset ? { presetId: slotOptions.preset.id } : {}),
    stream: async (opts, cbs) => {
      const params: OpenAI.ChatCompletionCreateParamsStreaming & Omit<ClaudeParams, 'max_tokens'> =
        {
          model,
          messages: opts.messages,
          stream: true,
          ...(slotOptions.preset && slotOptions.provider && !slotOptions.anthropic
            ? presetRequestParams(
                slotOptions.preset,
                slotOptions.provider,
                opts.temperature ?? DEFAULT_TEMPERATURE,
                opts.maxTokens,
              )
            : chatRequestParams(
                model,
                opts.maxTokens,
                opts.temperature ?? DEFAULT_TEMPERATURE,
                slotOptions.anthropic ?? false,
              )),
        };
      if (opts.tools && opts.tools.length > 0) {
        params.tools = opts.tools;
        if (opts.toolChoice) params.tool_choice = opts.toolChoice;
      }

      const requestStartedPerf = performance.now();
      const client = getClient();
      const request = (withUsage: boolean) =>
        client.chat.completions.create(
          withUsage ? { ...params, stream_options: { include_usage: true } } : params,
          opts.signal ? { signal: opts.signal } : undefined,
        );
      // Ask for the final usage chunk; a provider that rejects the option is remembered and
      // retried at once without it (same attempt, one usage row — its tokens stay unknown).
      const openStream = async () => {
        const usageOptionKey = `${key}:${model}`;
        if (providersWithoutStreamingUsage.has(usageOptionKey)) return request(false);
        try {
          return await request(true);
        } catch (error) {
          if (!rejectsUsageStreamOption(error)) throw error;
          providersWithoutStreamingUsage.add(usageOptionKey);
          logger.warn(
            { provider: key, model },
            '[AI_STREAM] Provider rejected streaming usage — retrying without usage telemetry',
          );
          return request(false);
        }
      };
      const stream = await openStream();

      let text = '';
      const toolCalls = new Map<number, { id: string; name: string; args: string }>();
      let lastToolCallKey = -1;
      let finishReason = 'stop';
      let usage: OpenAI.CompletionUsage | null = null;
      let firstTokenPerf: number | null = null;
      let lastTokenPerf: number | null = null;

      try {
        for await (const chunk of stream) {
          // The usage-only final chunk has no choices: capture it before the delta guard below.
          if (chunk.usage) usage = chunk.usage;
          const delta = chunk.choices[0]?.delta;
          if (!delta) continue;

          if (delta.content || (delta.tool_calls && delta.tool_calls.length > 0)) {
            const deltaPerf = performance.now();
            firstTokenPerf ??= deltaPerf;
            lastTokenPerf = deltaPerf;
          }

          if (delta.content) {
            text += delta.content;
            cbs.onTextDelta?.(delta.content);
          }

          if (delta.tool_calls) {
            for (const tc of delta.tool_calls) {
              // Resolve index: some providers (HF Router) omit tc.index.
              // Fallback: new tool call if id/name present, otherwise append to last.
              let key: number;
              if (typeof tc.index === 'number') {
                key = tc.index;
              } else if (tc.id || tc.function?.name) {
                key = toolCalls.size;
              } else if (lastToolCallKey >= 0) {
                key = lastToolCallKey;
              } else {
                continue;
              }

              const existing = toolCalls.get(key);
              if (existing) {
                existing.args += tc.function?.arguments ?? '';
                if (tc.id && !existing.id) existing.id = tc.id;
                if (tc.function?.name && !existing.name) existing.name = tc.function.name;
              } else {
                const tcName = tc.function?.name ?? '';
                if (tcName) cbs.onToolCallStart?.(tcName);
                toolCalls.set(key, {
                  id: tc.id ?? '',
                  name: tcName,
                  args: tc.function?.arguments ?? '',
                });
                lastToolCallKey = key;
              }
            }
          }

          if (chunk.choices[0]?.finish_reason) {
            finishReason = chunk.choices[0].finish_reason;
          }
        }
      } catch (streamError) {
        // Tag whether ANY output (text or a tool-call chunk — even before a tool name arrives) was
        // received before the drop. The chain uses this so the circuit doesn't treat a late drop
        // after a real response as "provider unreachable".
        markProviderResponded(streamError, text.length > 0 || toolCalls.size > 0);
        if (usage) tagAttemptUsage(streamError, normalizeUsage(usage));
        throw streamError;
      }
      const tokenUsage = normalizeUsage(usage);
      const timing: StreamTiming =
        firstTokenPerf === null || lastTokenPerf === null
          ? UNKNOWN_TIMING
          : {
              firstTokenMs: Math.round(firstTokenPerf - requestStartedPerf),
              generationMs: Math.round(lastTokenPerf - firstTokenPerf),
            };

      const toolCallsArray: StreamToolCall[] = [...toolCalls.values()].map((tc) => ({
        id: tc.id,
        name: tc.name,
        arguments: tc.args,
      }));

      // z.ai coding endpoint quirk: for pure text responses (no tools) it returns
      // content='' and populates reasoning_content instead. We can't read
      // reasoning_content via the OpenAI SDK, so we treat this as a failure and
      // fall through to the next provider. Tool-calling responses are unaffected.
      if (!text && toolCallsArray.length === 0) {
        const empty = new EmptyProviderResponseError(name);
        tagAttemptUsage(empty, tokenUsage);
        throw empty;
      }

      const assistantMessage: OpenAI.ChatCompletionMessageParam = {
        role: 'assistant',
        content: text || null,
        ...(toolCallsArray.length > 0
          ? {
              tool_calls: toolCallsArray.map((tc) => ({
                id: tc.id,
                type: 'function' as const,
                function: { name: tc.name, arguments: tc.arguments },
              })),
            }
          : {}),
      };

      return {
        result: {
          text,
          toolCalls: toolCallsArray,
          finishReason,
          assistantMessage,
          providerUsed: name,
        },
        usage: tokenUsage,
        timing,
      };
    },
  };
}

// ── Chain builders ──────────────────────────────────────────────────────────
// Lazy — read env on each build so tests can mock env per-test.

/** What a provider needs before it can be put in a text chain: both must be set. */
interface ProviderAvailability {
  model: string;
  apiKey: string;
}

const TEXT_PROVIDER_LABELS: Record<ProviderId, string> = {
  zai: 'z.ai',
  claude: 'Claude',
  hf: 'HF',
  openrouter: 'OpenRouter',
};

// Resolved at call time, not captured: tests replace the client factories after import.
const TEXT_PROVIDER_CLIENTS: Record<ProviderId, () => OpenAI> = {
  zai: () => zaiClient(),
  claude: () => claudeClient(),
  hf: () => hfClient(),
  openrouter: () => openrouterClient(),
};

const loggedSkips = new Set<string>();

/**
 * Builds one text chain in the configured order (AI_SMART_CHAIN / AI_FAST_CHAIN, default
 * z.ai → Claude → HF), skipping — and logging once — any provider whose key or model is
 * missing. A named-but-unconfigured provider warns; one only in the default order is debug.
 * When nothing in an operator-configured order is usable the default order is tried instead.
 */
function buildTextChain(
  kind: 'smart' | 'fast',
  chain: ChainOrder,
  available: Record<ProviderId, ProviderAvailability>,
): ProviderSlot[] {
  const slotsFor = (ids: readonly ProviderId[], named: boolean): ProviderSlot[] => {
    const slots: ProviderSlot[] = [];
    for (const provider of ids) {
      const { model, apiKey } = available[provider];
      if (model && isExcludedModel(model)) {
        const marker = `${kind}:${provider}:excluded:${model}`;
        if (!loggedSkips.has(marker)) {
          loggedSkips.add(marker);
          logger.warn(
            { chain: kind, provider, model },
            '[AI_STREAM] Model is on the excluded list — skipping it',
          );
        }
        continue;
      }
      if (!model || !apiKey) {
        const marker = `${kind}:${provider}:${!!model}:${!!apiKey}`;
        if (!loggedSkips.has(marker)) {
          loggedSkips.add(marker);
          const detail = { chain: kind, provider, hasModel: !!model, hasKey: !!apiKey };
          if (named) {
            logger.warn(
              detail,
              '[AI_STREAM] Provider named in the chain order is not configured — skipping it',
            );
          } else {
            logger.debug(
              detail,
              '[AI_STREAM] Provider in the default chain order is not configured — skipping it',
            );
          }
        }
        continue;
      }
      slots.push(
        streamingSlot(
          `${TEXT_PROVIDER_LABELS[provider]} (${model})`,
          provider,
          TEXT_PROVIDER_CLIENTS[provider],
          model,
          provider === 'claude' ? { anthropic: true } : {},
        ),
      );
    }
    return slots;
  };

  const configured = slotsFor(chain.order, chain.fromEnv);
  if (configured.length > 0 || !chain.fromEnv) return configured;
  // Rebuilt on every round, so this is logged once per process, like the skips above.
  const marker = `${kind}:nothing-configured`;
  if (!loggedSkips.has(marker)) {
    loggedSkips.add(marker);
    logger.error(
      { chain: kind, order: chain.order },
      '[AI_STREAM] Configured provider order named nothing that is configured — using the default order',
    );
  }
  return slotsFor(chain.fallback, false);
}

function smartAvailability(): Record<ProviderId, ProviderAvailability> {
  return {
    zai: { model: env.AI_MODEL, apiKey: env.ANTHROPIC_API_KEY },
    claude: { model: env.CLAUDE_MODEL, apiKey: env.CLAUDE_API_TOKEN },
    hf: { model: env.HF_MODEL, apiKey: env.HF_TOKEN },
    openrouter: { model: env.OPENROUTER_MODEL, apiKey: env.OPENROUTER_API_KEY },
  };
}

function fastAvailability(): Record<ProviderId, ProviderAvailability> {
  return {
    zai: { model: env.AI_FAST_MODEL, apiKey: env.ANTHROPIC_API_KEY },
    claude: { model: env.CLAUDE_FAST_MODEL, apiKey: env.CLAUDE_API_TOKEN },
    hf: { model: env.HF_FAST_MODEL, apiKey: env.HF_TOKEN },
    openrouter: { model: env.OPENROUTER_FAST_MODEL, apiKey: env.OPENROUTER_API_KEY },
  };
}

function buildSmartChain(): ProviderSlot[] {
  return buildTextChain('smart', env.AI_SMART_CHAIN, smartAvailability());
}

function buildFastChain(): ProviderSlot[] {
  return buildTextChain('fast', env.AI_FAST_CHAIN, fastAvailability());
}

/**
 * The slots of a role's chain (AI_PLANNER_CHAIN / AI_EXECUTOR_CHAIN / AI_REPAIR_CHAIN), in order.
 * A `provider:preset` entry loads only when the preset is qualified for the role; a bare provider
 * entry uses the provider's own model (the fast model for the planner, the smart one otherwise).
 * Anything unusable is skipped and logged once; an empty result makes the caller use the legacy chain.
 */
function buildRoleChain(role: Role): ProviderSlot[] {
  const available = role === 'planner' ? fastAvailability() : smartAvailability();
  const slots: ProviderSlot[] = [];
  const skip = (provider: ProviderId, detail: string, why: string): void => {
    const marker = `role:${role}:${provider}:${detail}:${why}`;
    if (loggedSkips.has(marker)) return;
    loggedSkips.add(marker);
    logger.error({ role, provider, entry: detail }, `[AI_STREAM] Role chain entry skipped: ${why}`);
  };
  for (const { provider, preset } of env.AI_ROLE_CHAINS[role]) {
    const { apiKey, model: ownModel } = available[provider];
    const model = preset ? preset.models[provider] : ownModel;
    const detail = preset ? `${provider}:${preset.id}` : provider;
    if (!apiKey || !model) {
      skip(provider, detail, 'no key or model configured');
      continue;
    }
    if (isExcludedModel(model)) {
      skip(provider, detail, 'model is on the excluded list');
      continue;
    }
    if (preset && !isQualifiedFor(preset, role)) {
      skip(provider, detail, `preset is not qualified for ${role}`);
      continue;
    }
    slots.push({
      ...streamingSlot(
        `${TEXT_PROVIDER_LABELS[provider]} (${model})`,
        provider,
        TEXT_PROVIDER_CLIENTS[provider],
        model,
        {
          ...(provider === 'claude' ? { anthropic: true } : {}),
          ...(preset ? { preset, provider } : {}),
        },
      ),
      role,
    });
  }
  return slots;
}

function buildOcrChain(): ProviderSlot[] {
  const chain: ProviderSlot[] = [];
  if (env.CLAUDE_API_TOKEN) {
    chain.push(
      streamingSlot(
        `Claude (${env.CLAUDE_VISION_MODEL})`,
        'claude',
        claudeClient,
        env.CLAUDE_VISION_MODEL,
        { anthropic: true },
      ),
    );
  }
  chain.push(streamingSlot(`HF (${env.HF_VISION_MODEL})`, 'hf', hfClient, env.HF_VISION_MODEL));
  return chain;
}

/**
 * Role-routed rounds exist only on the smart chain and only while AI_ROUTING=roles: flipping the
 * env back to `legacy` is the rollback for every caller at once. A role whose chain has nothing
 * loadable runs the legacy chain instead of failing the round.
 */
function buildChain(chain: ChainName, role?: Role): ProviderSlot[] {
  switch (chain) {
    case 'smart': {
      if (role && env.AI_ROUTING === 'roles') {
        const roleSlots = buildRoleChain(role);
        if (roleSlots.length > 0) return roleSlots;
        const marker = `role:${role}:nothing-loadable`;
        if (!loggedSkips.has(marker)) {
          loggedSkips.add(marker);
          logger.error(
            { role },
            '[AI_STREAM] Role chain has nothing loadable — using the legacy chain',
          );
        }
      }
      return buildSmartChain();
    }
    case 'fast':
      return buildFastChain();
    case 'ocr':
      return buildOcrChain();
  }
}

/** Endpoint and credential a provider's requests go out with — the circuit keys fingerprint them. */
const PROVIDER_CREDENTIALS: Record<ProviderId, () => { baseUrl: string; apiKey: string }> = {
  zai: () => ({ baseUrl: env.AI_BASE_URL, apiKey: env.ANTHROPIC_API_KEY }),
  claude: () => ({ baseUrl: env.CLAUDE_BASE_URL, apiKey: env.CLAUDE_API_TOKEN }),
  hf: () => ({ baseUrl: env.HF_BASE_URL, apiKey: env.HF_TOKEN }),
  openrouter: () => ({ baseUrl: env.OPENROUTER_BASE_URL, apiKey: env.OPENROUTER_API_KEY }),
};

/**
 * Providers whose quota/rate limits belong to one MODEL behind a shared credential: z.ai's weekly limit
 * (code 1310) covers its premium models while its flash model still answers (checked live 2026-10-24),
 * and OpenRouter serves many models per key. Their slots get a circuit per model plus one for the whole
 * key; every other provider has a single circuit per key. Same set as HyperCalendarBot.
 */
const MODEL_SCOPED_CIRCUIT_PROVIDERS: readonly ProviderId[] = ['zai', 'openrouter'];

function circuitContextOf(slot: ProviderSlot): CircuitContext {
  const { baseUrl, apiKey } = PROVIDER_CREDENTIALS[slot.key]();
  const accountKey = providerCircuitKey(slot.key, baseUrl, apiKey);
  const key = MODEL_SCOPED_CIRCUIT_PROVIDERS.includes(slot.key)
    ? providerCircuitKey(slot.key, `${baseUrl}#${slot.model}`, apiKey)
    : accountKey;
  return { provider: slot.key, key, accountKey, label: slot.name };
}

/** The chain's slots minus the excluded names, in configured order. */
function availableSlots(chain: ChainName, exclude: readonly string[], role?: Role): ProviderSlot[] {
  return buildChain(chain, role).filter((slot) => !exclude.includes(slot.name));
}

/** The chain's slots named in `exclude` — a round skips them without requesting. */
function excludedSlots(chain: ChainName, exclude: readonly string[], role?: Role): ProviderSlot[] {
  return buildChain(chain, role).filter((slot) => exclude.includes(slot.name));
}

/**
 * Name of the slot a round on `chain` would try first with `exclude` left out and every slot whose
 * circuit is open skipped, or null when none is left — the agent's handoff target.
 */
export function nextProvider(
  chain: ChainName,
  exclude: readonly string[],
  role?: Role,
): string | null {
  return (
    availableSlots(chain, exclude, role).find(
      (slot) => peekProvider(circuitContextOf(slot)) !== 'skip',
    )?.name ?? null
  );
}

function numericStatus(error: unknown): number | undefined {
  // Optional chain: isProviderDown/isRetryableError call this on `unknown`, which may be a thrown
  // null/undefined/primitive — those must classify as not-retryable, never throw a TypeError.
  const status = (error as { status?: unknown } | null | undefined)?.status;
  return typeof status === 'number' ? status : undefined;
}

/**
 * Pick the error whose status/code best represents an all-providers-failed chain. The aggregate
 * feeds BOTH the user-facing classifier (classifyAiError) and the retry decision (isRetryableError),
 * so a transient signal must win over a co-occurring 4xx — otherwise a chain where one provider 400s
 * and the rest 5xx would lose its retry. Priority:
 *   1. 429 (rate limit) / 529 (overloaded) — the most actionable, retryable signals.
 *   2. any other transient failure — a 5xx response or a connection error — → provider_down + retry.
 *   3. otherwise a 4xx response — the request itself is the problem (generic, not retryable).
 *   4. fallback (the last error) when nothing else matched.
 *
 * The resulting CATEGORY is independent of the order providers were tried (the circuit can skip slots
 * of the chain). The exact status WITHIN a tier follows try order — but every error in a tier maps to
 * the same classifyAiError/isRetryableError category, so the user-facing outcome is stable.
 */
export function pickRepresentativeError(errors: Error[], fallback: Error | null): Error | null {
  const rateLimited = errors.find((e) => numericStatus(e) === 429);
  if (rateLimited) return rateLimited;
  const overloaded = errors.find((e) => numericStatus(e) === 529);
  if (overloaded) return overloaded;

  const transient = errors.find((e) => {
    const status = numericStatus(e);
    return (status !== undefined && status >= 500) || (status === undefined && isConnectionLike(e));
  });
  if (transient) return transient;

  const clientError = errors.find((e) => numericStatus(e) !== undefined);
  return clientError ?? fallback;
}

/**
 * Circuit-specific: only a STATUS-less connection error is a true "provider unreachable" event.
 * A 4xx/5xx response — even one whose message happens to mention "connection" / "timed out" — means
 * the provider WAS reachable, so it does not count toward an availability circuit (isConnectionLike
 * also matches by message and would otherwise count such responses).
 */
function isUnreachableFailure(error: unknown): boolean {
  if (numericStatus(error) !== undefined) return false;
  return isConnectionLike(error);
}

// ── Public API ──────────────────────────────────────────────────────────────

interface UsageRound {
  chain: ChainName;
  purpose: AiPurpose;
  /** Shared by every attempt of one aiStreamRound call, so a failed attempt links to its fallback. */
  requestId: string;
  /** Estimated request size, the same for every attempt of the round (messages and tools do not change per slot). */
  promptSize: AiPromptSize;
}

type AttemptResult = Pick<
  AiUsageEventInput,
  | 'outcome'
  | 'errorClass'
  | 'httpStatus'
  | 'durationMs'
  | 'firstTokenMs'
  | 'generationMs'
  | 'promptTokens'
  | 'completionTokens'
  | 'reasoningTokens'
  | 'cachedTokens'
  | 'skipReason'
>;

/** A slot the round never requested because the agent handed the run away from its model. */
const SKIPPED_ATTEMPT: AttemptResult = {
  outcome: 'skipped',
  errorClass: null,
  httpStatus: null,
  durationMs: null,
  ...UNKNOWN_TIMING,
  skipReason: 'handoff',
  ...UNKNOWN_USAGE,
};

function usageEvent(
  round: UsageRound,
  slot: ProviderSlot,
  at: number,
  attempt: AttemptResult,
): AiUsageEventInput {
  return {
    at,
    provider: slot.key,
    model: slot.model,
    chain: round.chain,
    purpose: round.purpose,
    requestId: round.requestId,
    promptSize: attempt.outcome === 'skipped' ? null : round.promptSize,
    role: slot.role ?? null,
    preset: slot.presetId ?? null,
    costMicroUsd: computeCostMicroUsd(
      slot.key,
      slot.model,
      attempt.promptTokens,
      attempt.completionTokens,
    ),
    ...attempt,
  };
}

/**
 * Execute one AI round with automatic provider fallback.
 *
 * With callbacks: streams text deltas and tool-call starts to the caller
 * (used by the agent for live Telegram updates).
 *
 * Without callbacks: collects the full result and returns it at the end
 * (used by validator, prefill, merchant-agent, OCR).
 */
export async function aiStreamRound(
  options: StreamRoundOptions,
  callbacks: StreamCallbacks = {},
): Promise<StreamRoundResult> {
  const chainName: ChainName = options.chain ?? 'smart';
  const now = Date.now();
  const excludeProviders = options.excludeProviders ?? [];
  const chain = availableSlots(chainName, excludeProviders, options.role);
  const round: UsageRound = {
    chain: chainName,
    purpose: options.purpose,
    requestId: crypto.randomUUID(),
    promptSize: estimatePromptSize(options.messages, options.tools),
  };
  if (excludeProviders.length > 0) {
    recordAiUsage(
      excludedSlots(chainName, excludeProviders, options.role).map((slot) =>
        usageEvent(round, slot, now, SKIPPED_ATTEMPT),
      ),
    );
  }
  let lastError: Error | null = null;
  // Once text reaches the user we cannot splice another model's output on a fallback. (Whether the
  // provider was reachable before a failure is read separately, off the thrown error's tag.)
  let textEmitted = false;

  const wrappedCallbacks: StreamCallbacks = {
    onTextDelta: (text) => {
      textEmitted = true;
      callbacks.onTextDelta?.(text);
    },
  };
  if (callbacks.onToolCallStart) {
    wrappedCallbacks.onToolCallStart = callbacks.onToolCallStart;
  }

  const providerErrors: Array<{ name: string; error: Error }> = [];
  // Slots whose circuit was open: no request was sent, so they say nothing about the chain's health.
  const skippedSlots: Array<{ name: string; readyAt: number; failureClass: CircuitFailureClass }> =
    [];
  const perProviderTimeoutMs = options.perProviderTimeoutMs ?? PER_PROVIDER_TIMEOUT_MS;

  for (const slot of chain) {
    // Overall caller deadline already passed — trying more providers is pointless.
    if (options.signal?.aborted) {
      logger.warn('[AI_STREAM] Overall deadline exceeded, stopping fallback chain');
      throw makeAbortError('AI overall deadline exceeded');
    }

    // The last gate before the request: a slot skipped earlier (excluded) never spends the half-open probe.
    const circuit = circuitContextOf(slot);
    const admission = admitProvider(circuit);
    if (admission.kind === 'skip') {
      skippedSlots.push({
        name: slot.name,
        readyAt: admission.readyAt,
        failureClass: admission.failureClass,
      });
      logger.info(
        {
          provider: slot.key,
          model: slot.model,
          failureClass: admission.failureClass,
          status: admission.status,
        },
        `[AI_STREAM] ${chainName} → ${slot.name} skipped: circuit open until ${new Date(admission.readyAt).toISOString()}`,
      );
      recordAiUsage([
        usageEvent(round, slot, Date.now(), {
          ...SKIPPED_ATTEMPT,
          skipReason: 'circuit_open',
        }),
      ]);
      continue;
    }

    // Each provider gets its own fresh timeout combined with the overall signal.
    // A slow provider aborts after perProviderTimeoutMs without poisoning the next one.
    const perProviderController = new AbortController();
    const perProviderTimeout = setTimeout(
      () => perProviderController.abort(),
      perProviderTimeoutMs,
    );
    const combinedSignal = options.signal
      ? AbortSignal.any([options.signal, perProviderController.signal])
      : perProviderController.signal;

    const attemptStartedAt = Date.now();
    const attemptStartedPerf = performance.now();
    try {
      logger.info(`[AI_STREAM] Trying ${chainName} → ${slot.name}`);
      const { result, usage, timing } = await slot.stream(
        { ...options, signal: combinedSignal },
        wrappedCallbacks,
      );
      settleAnswered(circuit); // an answer closes the incident of a slot that was open
      recordAiUsage([
        usageEvent(round, slot, attemptStartedAt, {
          outcome: 'ok',
          errorClass: null,
          httpStatus: null,
          durationMs: Math.round(performance.now() - attemptStartedPerf),
          ...timing,
          ...usage,
        }),
      ]);
      return result;
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      providerErrors.push({ name: slot.name, error: lastError });
      recordAiUsage([
        usageEvent(round, slot, attemptStartedAt, {
          outcome: 'error',
          ...classifyAttemptFailure(lastError, {
            callerAborted: options.signal?.aborted === true,
            providerTimedOut: perProviderController.signal.aborted,
          }),
          durationMs: Math.round(performance.now() - attemptStartedPerf),
          ...UNKNOWN_TIMING,
          // The tag sits on the ORIGINAL thrown value, like the responded tag below.
          ...attemptUsage(error),
        }),
      ]);
      logger.error({ err: lastError }, `[AI_STREAM] ${slot.name} failed: ${lastError.message}`);

      // Text already sent to user — can't splice another model's output. The provider proved it was
      // reachable (it streamed text), so its connection-failure streak is over before bailing out.
      if (textEmitted) {
        if (isAbortLike(lastError)) settleInconclusive(admission, { pushBack: false });
        else settleResponded(circuit, admission);
        logger.error(
          `[AI_STREAM] ${slot.name} died mid-stream after text was emitted — cannot fallback`,
        );
        throw error;
      }

      // An abort (the agent's 60s timeout / caller cancellation) is not evidence about the provider,
      // so it only hands a probe lease back. Anything else goes to the circuit, which decides from
      // the status, code, headers and message whether the slot is out (quota, credits, key) and until
      // when; a truly unreachable failure (no status, connection-like, AND no output this attempt)
      // counts toward an availability streak, and a plain answer (a 5xx, an empty reply, a late drop
      // after streamed text/tool-calls) breaks that streak.
      // Read the responded tag off the ORIGINAL thrown value — it's set on `error`, while `lastError`
      // may be a fresh wrapper Error (for a non-Error throw) that never carried the tag.
      if (isAbortLike(lastError)) {
        settleInconclusive(admission, { pushBack: false });
      } else {
        settleFailure(circuit, admission, {
          status: numericStatus(lastError),
          code: errorCode(lastError),
          message: errorText(lastError),
          headers: (error as { headers?: unknown } | null)?.headers,
          providerDown: isUnreachableFailure(lastError) && !providerResponded(error),
        });
      }

      // Overall deadline fired (not just this provider's timeout) — stop the chain
      // and signal a timeout so the caller surfaces the "time exceeded" message.
      if (options.signal?.aborted) {
        logger.warn('[AI_STREAM] Overall deadline exceeded mid-provider, stopping fallback chain');
        throw makeAbortError('AI overall deadline exceeded');
      }

      // Always try the next provider in the chain.
      // isRetryableError is for same-provider retry (backoff), not for fallback decisions.
      // Different providers have different quirks — one may fail where another succeeds.
      logger.warn(`[AI_STREAM] ${slot.name} failed, trying next provider`);
    } finally {
      clearTimeout(perProviderTimeout);
    }
  }

  // Aggregate all provider errors so the caller (and logs) see the full picture,
  // not just the last provider's error. The message lists each provider and its
  // failure reason — much more useful for debugging than "400 (no body)".
  // A slot skipped for repeated connection errors says so in the same words as a real one, so a chain
  // that is down only for that reason still reads as a retryable provider_down (isConnectionLike).
  const summary = [
    ...providerErrors.map((e) => `${e.name}: ${e.error.message.slice(0, 120)}`),
    ...skippedSlots.map(
      (s) =>
        `${s.name}: skipped, circuit open until ${new Date(s.readyAt).toISOString()}${
          s.failureClass === 'unavailable' ? ' after repeated connection error' : ''
        }`,
    ),
  ].join('; ');
  const aggregated = new Error(
    `All ${providerErrors.length + skippedSlots.length} providers in ${chainName} chain failed: ${summary}`,
  );
  // Carry status/code for upstream classification (classifyAiError) and retry (isRetryableError),
  // both of which read error.status/code. The choice must NOT depend on which provider failed LAST
  // — the chain's health can change between rounds, so "last error" is unstable. pickRepresentativeError
  // prefers a transient signal (429/529/5xx/connection → retryable provider_down) over a co-occurring
  // 4xx, so a chain where one provider 400s and the rest are down still reads as "try later".
  const representative = pickRepresentativeError(
    providerErrors.map((e) => e.error),
    lastError,
  );
  if (representative) {
    Object.assign(aggregated, {
      status: (representative as { status?: number }).status,
      code: (representative as { code?: string }).code,
    });
  }
  throw aggregated;
}

/** Strip `<think>…</think>` blocks emitted by reasoning models (DeepSeek-R1, Qwen3). */
export function stripThinkingTags(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

// ── Error classification (informative, user-safe) ────────────────────────────

/** User-facing Telegram messages per error class. Short, no internals, address user as "ты". */
const AI_ERROR_MESSAGES = {
  rateLimit: '⏳ Слишком много запросов к AI. Подожди минуту.',
  overloaded: '⚡ AI сервер перегружен. Попробуй позже.',
  timeout: '⏳ Время ожидания истекло. Попробуй ещё раз.',
  providerDown:
    '⚠️ AI временно недоступен (сбой на стороне провайдера). Уже разбираемся — попробуй через минуту.',
  generic: '❌ Ошибка AI. Попробуй позже.',
} as const;

/**
 * Error classes the agent surfaces to the user. `provider_down` covers connection/network
 * failures and 5xx from the providers (the whole chain is unreachable); `generic` is a
 * recognized-but-uncategorized API error; a null classification (see `classifyAiError`)
 * means "not an AI error" and the caller should rethrow.
 */
export type AiErrorKind = 'rate_limit' | 'overloaded' | 'timeout' | 'provider_down' | 'generic';

export interface AiErrorClassification {
  kind: AiErrorKind;
  /** Short, user-safe Telegram message (no stack, no IDs, no provider internals). */
  userMessage: string;
}

const NETWORK_ERROR_CODES = ['ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'ENETUNREACH', 'ENOTFOUND'];

function errorStatus(error: unknown): number | undefined {
  if (error && typeof error === 'object' && 'status' in error) {
    const value = (error as { status?: unknown }).status;
    return typeof value === 'number' ? value : undefined;
  }
  return undefined;
}

function errorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error) {
    const value = (error as { code?: unknown }).code;
    if (typeof value === 'number') return String(value);
    return typeof value === 'string' ? value : undefined;
  }
  return undefined;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The agent's abort timer fired (or a user/SDK abort) — distinct from a provider being down. */
// INVARIANT (the provider circuit depends on this): this must distinguish APIUserAbortError (an
// abort → leave the circuit alone) from APIConnectionError (a real outage → counts toward opening it). Both are
// `APIError` with `status === undefined`, so the match is by name/message ("aborted"), NEVER by
// `status === undefined` — broadening it that way would silently stop counting real connection
// outages, the main case the availability circuit exists for.
function isAbortLike(error: unknown): boolean {
  if (
    error instanceof Error &&
    (error.name === 'AbortError' || error.name === 'APIUserAbortError')
  ) {
    return true;
  }
  return /\baborted\b|was aborted|operation was aborted/i.test(errorText(error));
}

/** Connection/network failure to a provider (includes the z.ai "Connection error." case). */
function isConnectionLike(error: unknown): boolean {
  if (error instanceof OpenAI.APIConnectionError) return true;
  const code = errorCode(error);
  if (code && NETWORK_ERROR_CODES.includes(code)) return true;
  return /connection error|connection refused|network error|fetch failed|socket hang up|timed out|econnreset|econnrefused|enotfound|enetunreach|etimedout/i.test(
    errorText(error),
  );
}

/**
 * The "All N providers in <chain> chain failed: …" aggregate thrown by aiStreamRound once every
 * provider in the chain has failed. That exact prefix is produced ONLY there, so matching it can't
 * swallow an unrelated non-AI error (a bug elsewhere never carries this message). Used as a final
 * floor in classifyAiError: an exhausted chain is, by construction, always an AI failure.
 */
function isExhaustedChainError(error: unknown): boolean {
  return /^All \d+ providers? in \w+ chain failed/.test(errorText(error));
}

/**
 * Classify an error from the AI pipeline into a user-facing message.
 *
 * Returns `null` when the error is not recognizably an AI/network/timeout failure, so the
 * caller can rethrow it instead of masking an unrelated bug behind a generic AI message.
 *
 * Order matters: rate-limit/overloaded are checked by status first; a concrete non-429 4xx
 * is authoritative next (a request/client error — don't let an aggregate's text about an
 * earlier provider's connection blip mask it as an outage); then the agent-level abort
 * (60s timeout) is detected before connection failures so a timed-out chain reads as
 * "timeout" rather than "provider down". Aggregated "All N providers failed" errors are
 * thus classified by their real status/code/message (e.g. all-400 stays generic, not masked
 * as an outage), since the aggregate carries the last provider's status/code and the joined
 * messages. As a final floor, an exhausted-chain aggregate with NO classifiable signal — every
 * provider returned an empty body (a plain Error: no status, no abort, no connection match) — is
 * still `generic` rather than `null`, so the user gets a safe message and the admin a report
 * instead of the in-progress message silently vanishing on a rethrow.
 */
export function classifyAiError(error: unknown): AiErrorClassification | null {
  const status = errorStatus(error);
  if (status === 429) return { kind: 'rate_limit', userMessage: AI_ERROR_MESSAGES.rateLimit };
  if (status === 529) return { kind: 'overloaded', userMessage: AI_ERROR_MESSAGES.overloaded };
  if (status !== undefined && status >= 400 && status < 500) {
    return { kind: 'generic', userMessage: AI_ERROR_MESSAGES.generic };
  }
  if (isAbortLike(error)) return { kind: 'timeout', userMessage: AI_ERROR_MESSAGES.timeout };
  if (isConnectionLike(error) || (status !== undefined && status >= 500)) {
    return { kind: 'provider_down', userMessage: AI_ERROR_MESSAGES.providerDown };
  }
  if (status !== undefined) return { kind: 'generic', userMessage: AI_ERROR_MESSAGES.generic };
  if (isExhaustedChainError(error)) {
    return { kind: 'generic', userMessage: AI_ERROR_MESSAGES.generic };
  }
  return null;
}
