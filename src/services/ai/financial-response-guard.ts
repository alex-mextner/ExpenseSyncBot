/** Validates the complete candidate and permits one repair that cannot repeat completed writes. */
import { createLogger } from '../../utils/logger.ts';
import { checkFinancialResponse, type FinancialEvidence } from './financial-evidence';
import { isSkipSignal, NO_ANSWER_MESSAGE } from './telegram-stream';

const logger = createLogger('financial-response-guard');

interface FinancialAnswerInput {
  response: string;
  evidence: FinancialEvidence;
  repair: (reason: string) => Promise<string>;
}

function rejection(input: FinancialAnswerInput, response: string): string | null {
  const evidence = input.evidence.current();
  const checked = checkFinancialResponse(response, evidence);
  if (!checked.approved) return checked.reason;
  if (checked.ambiguous) {
    return 'The financial meaning is not verified. Quote the complete authoritative result directly.';
  }
  return null;
}

/** Rejected commentary never replaces a successful receipt; failed repairs use source-only text. */
export async function guardFinancialAnswer(input: FinancialAnswerInput): Promise<string> {
  if (
    input.evidence.hasReceipts() &&
    (input.response === NO_ANSWER_MESSAGE || isSkipSignal(input.response))
  ) {
    return input.evidence.fallback();
  }
  const reason = rejection(input, input.response);
  if (!reason) return input.evidence.withReceipts(input.response);
  logger.warn({ reason }, '[FINANCIAL] Answer withheld before delivery');
  try {
    const repaired = await input.repair(reason);
    if (repaired !== NO_ANSWER_MESSAGE && !isSkipSignal(repaired) && !rejection(input, repaired)) {
      return input.evidence.withReceipts(repaired);
    }
  } catch (err) {
    logger.warn({ err }, '[FINANCIAL] Repair failed; keeping successful receipts');
  }
  return input.evidence.fallback();
}
