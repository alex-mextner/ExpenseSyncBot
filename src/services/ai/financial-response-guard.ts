/** Validates the complete candidate; semantic rewrites use the complete source without another model loop. */
import { neutralizeHtml, stripAllHtml } from '../../utils/html';
import { createLogger } from '../../utils/logger.ts';
import { checkFinancialResponse, type FinancialEvidence } from './financial-evidence';
import type { FinancialExecutionTrace } from './financial-execution-trace';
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
  classifier?: FinancialClassifierOptions;
  repair: (reason: string) => Promise<string>;
}

function checked(input: FinancialAnswerInput, response: string) {
  return checkFinancialResponse(response, input.evidence.current(), input.userMessage);
}
function accepted(input: FinancialAnswerInput, response: string): string {
  const verdict = checked(input, response);
  return input.evidence.withReceipts(
    verdict.financial ? neutralizeHtml(stripAllHtml(response)) : response,
  );
}

/** A qualified semantic pass can resolve ambiguity, but never override deterministic rejection. */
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
      userMessage: input.userMessage ?? '',
      response,
      evidence: input.evidence.current(),
      evidenceComplete: true,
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
  // Pending policy, absent credentials and provider failures retain the core's strict fallback.
  return !verdict.ambiguous;
}

export async function guardFinancialAnswer(input: FinancialAnswerInput): Promise<string> {
  if (
    input.evidence.hasFailures() ||
    (input.evidence.hasReceipts() &&
      (input.response === NO_ANSWER_MESSAGE || isSkipSignal(input.response)))
  )
    return input.evidence.fallback();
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
