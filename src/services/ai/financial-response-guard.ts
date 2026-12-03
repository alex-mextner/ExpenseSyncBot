/** Validates the complete candidate; semantic rewrites use the complete source without another model loop. */
import { neutralizeHtml, stripAllHtml } from '../../utils/html';
import { createLogger } from '../../utils/logger.ts';
import { checkFinancialResponse, type FinancialEvidence } from './financial-evidence';
import {
  FINANCIAL_TRACE_SCHEMA_VERSION,
  type FinancialExecutionTrace,
} from './financial-execution-trace';
import {
  classifyFinancialResponse,
  type FinancialClassifierOptions,
} from './financial-response-classifier';
import { isSkipSignal, NO_ANSWER_MESSAGE } from './telegram-stream';

const logger = createLogger('financial-response-guard');

interface FinancialAnswerInput {
  response: string;
  userMessage?: string;
  evidence: FinancialEvidence;
  executionTrace?: FinancialExecutionTrace;
  classifierUserMessage?: string;
  classifier?: FinancialClassifierOptions;
  repair: (reason: string) => Promise<string>;
}

function checked(input: FinancialAnswerInput, response: string) {
  return checkFinancialResponse(response, input.evidence.current(), input.userMessage);
}

function accepted(input: FinancialAnswerInput, response: string): string {
  const verdict = checked(input, response);
  // A literal tool quote can contain user-controlled category/comment markup.
  return input.evidence.withReceipts(
    verdict.financial ? neutralizeHtml(stripAllHtml(response)) : response,
  );
}

/** Qualification can resolve semantic ambiguity, but cannot override a deterministic rejection. */
async function semanticallyApproved(
  input: FinancialAnswerInput,
  response: string,
  verdict: ReturnType<typeof checked>,
): Promise<boolean> {
  if (!verdict.approved) return false;
  if (!verdict.financial) return true;
  const trace = input.executionTrace?.snapshot();
  const result = await classifyFinancialResponse(
    {
      userMessage: input.classifierUserMessage ?? input.userMessage ?? '',
      response,
      evidence: input.evidence.current(),
      evidenceComplete: true,
      executionTraceSchemaVersion: FINANCIAL_TRACE_SCHEMA_VERSION,
      executionTrace: trace?.entries ?? [],
      executionTraceComplete: trace?.complete ?? false,
    },
    input.classifier ?? {},
  );
  if (result.status === 'approve') return true;
  if (result.status === 'reject') {
    logger.warn({ issues: result.issues }, '[FINANCIAL] Semantic validation withheld the answer');
    return false;
  }
  // Pending, absent or unavailable Jev keeps the current deterministic ambiguity fallback.
  return !verdict.ambiguous;
}

/** Rejected commentary never replaces a successful receipt or hides a failed operation. */
export async function guardFinancialAnswer(input: FinancialAnswerInput): Promise<string> {
  if (
    input.evidence.hasFailures() ||
    (input.evidence.hasReceipts() &&
      (input.response === NO_ANSWER_MESSAGE || isSkipSignal(input.response)))
  )
    return input.evidence.fallback();
  // This exact system refusal contains no financial claim. Keep the no-answer outcome
  // while successful receipts and unresolved operations still take precedence above.
  if (input.response === NO_ANSWER_MESSAGE) return NO_ANSWER_MESSAGE;
  const verdict = checked(input, input.response);
  if (verdict.approved) {
    return (await semanticallyApproved(input, input.response, verdict))
      ? accepted(input, input.response)
      : input.evidence.fallback();
  }
  logger.warn({ reason: verdict.reason }, '[FINANCIAL] Answer withheld before delivery');
  try {
    const repaired = await input.repair(verdict.reason);
    if (repaired !== NO_ANSWER_MESSAGE && !isSkipSignal(repaired)) {
      const result = checked(input, repaired);
      if (await semanticallyApproved(input, repaired, result)) return accepted(input, repaired);
    }
  } catch (err) {
    logger.warn({ err }, '[FINANCIAL] Repair failed; keeping successful receipts');
  }
  return input.evidence.fallback();
}
