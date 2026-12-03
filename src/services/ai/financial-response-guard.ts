/** Validates the complete candidate; semantic rewrites use the complete source without another model loop. */
import { SUPPORTED_CURRENCIES } from '../../config/constants';
import { neutralizeHtml, sanitizeHtmlForTelegram, stripAllHtml } from '../../utils/html';
import { createLogger } from '../../utils/logger.ts';
import { checkFinancialResponse, type FinancialEvidence } from './financial-evidence';
import { isSkipSignal, NO_ANSWER_MESSAGE } from './telegram-stream';

const logger = createLogger('financial-response-guard');

interface FinancialAnswerInput {
  response: string;
  userMessage?: string;
  evidence: FinancialEvidence;
  refreshEvidence?: () => void;
  repair: (reason: string) => Promise<string>;
}

/** Fixed product explanations answer complete general questions without claiming group state. */
function generalFinancialHelp(userMessage: string): string | null {
  const question = stripAllHtml(sanitizeHtmlForTelegram(userMessage)).normalize('NFKC').trim();
  if (
    /^(?:что такое бюджет|как работает бюджет|what is a budget|how does a budget work)[?.!]*$/iu.test(
      question,
    )
  ) {
    return 'Бюджет — это месячный лимит по категории. Укажи категорию, сумму и валюту, чтобы задать лимит. Записанные расходы этой категории учитываются в бюджете.';
  }
  if (
    /^(?:какие валюты поддерживаются|which currencies are supported|what currencies do you support)[?.!]*$/iu.test(
      question,
    )
  ) {
    return `Поддерживаемые валюты: ${SUPPORTED_CURRENCIES.join(', ')}.`;
  }
  return null;
}

function checked(input: FinancialAnswerInput, response: string) {
  input.refreshEvidence?.();
  return checkFinancialResponse(response, input.evidence.current(), input.userMessage);
}

function accepted(input: FinancialAnswerInput, response: string): string {
  const verdict = checked(input, response);
  if (!verdict.approved || verdict.ambiguous) return input.evidence.fallback();
  // A literal tool quote can contain user-controlled category/comment markup.
  return input.evidence.withReceipts(
    verdict.financial ? neutralizeHtml(stripAllHtml(sanitizeHtmlForTelegram(response))) : response,
  );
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
  const help = generalFinancialHelp(input.userMessage || '');
  if (help) return input.evidence.withReceipts(help);
  const verdict = checked(input, input.response);
  if (verdict.approved) {
    return verdict.ambiguous ? input.evidence.fallback() : accepted(input, input.response);
  }
  logger.warn({ reason: verdict.reason }, '[FINANCIAL] Answer withheld before delivery');
  try {
    const repaired = await input.repair(verdict.reason);
    if (repaired !== NO_ANSWER_MESSAGE && !isSkipSignal(repaired)) {
      const result = checked(input, repaired);
      if (result.approved && !result.ambiguous) return accepted(input, repaired);
    }
  } catch (err) {
    logger.warn({ err }, '[FINANCIAL] Repair failed; keeping successful receipts');
  }
  return input.evidence.fallback();
}
