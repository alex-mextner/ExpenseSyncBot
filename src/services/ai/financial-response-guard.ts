/** Validates the complete candidate; semantic rewrites use the complete source without another model loop. */
import { SUPPORTED_CURRENCIES } from '../../config/constants';
import { neutralizeHtml, sanitizeHtmlForTelegram, stripAllHtml } from '../../utils/html';
import { createLogger } from '../../utils/logger.ts';
import type { FinancialEvidence } from './financial-evidence';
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
  /** True means the refresh consumed a financial data revision; legacy callbacks may return void. */
  refreshEvidence?: (() => boolean) | (() => void);
  executionTrace?: FinancialExecutionTrace;
  classifierUserMessage?: string;
  classifier?: FinancialClassifierOptions;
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
  const revisionChanged = input.refreshEvidence?.() === true;
  return {
    ...input.evidence.checkResponse(response, input.userMessage),
    revisionChanged,
  };
}

function accepted(
  input: FinancialAnswerInput,
  response: string,
  verdict = checked(input, response),
  qualifiedSemanticApproval = false,
): string {
  if (!verdict.approved || (verdict.ambiguous && !qualifiedSemanticApproval))
    return input.evidence.fallback();
  // A literal tool quote can contain user-controlled category/comment markup.
  return input.evidence.withReceipts(
    verdict.financial
      ? neutralizeHtml(stripAllHtml(sanitizeHtmlForTelegram(response)).replace(/\p{Cf}/gu, ''))
      : response.replace(/\p{Cf}/gu, ''),
  );
}

/** Qualification can resolve ambiguity only for the unchanged, freshly rechecked source state. */
async function semanticallyAccepted(
  input: FinancialAnswerInput,
  response: string,
  verdict: ReturnType<typeof checked>,
): Promise<string | null> {
  if (!verdict.approved) return null;
  if (!verdict.financial) return accepted(input, response);
  const trace = input.executionTrace?.snapshot();
  const evidence = input.evidence.current();
  const state = JSON.stringify({ evidence, trace });
  const result = await classifyFinancialResponse(
    {
      userMessage: input.classifierUserMessage ?? input.userMessage ?? '',
      response,
      // Historical receipts retain operation provenance without supplying current values.
      evidence: evidence
        .filter((entry) => entry.currentSource !== false)
        .map(({ name, input, output, success }) => ({
          name,
          input,
          output,
          success,
        })),
      evidenceComplete: true,
      executionTraceSchemaVersion: FINANCIAL_TRACE_SCHEMA_VERSION,
      executionTrace: trace?.entries ?? [],
      executionTraceComplete: trace?.complete ?? false,
    },
    input.classifier ?? {},
  );
  // This refresh may consume a database revision change. Reject here, before the agent's
  // later delivery check, and never use an approval bound to older evidence or chronology.
  const current = checked(input, response);
  if (
    current.revisionChanged ||
    !current.approved ||
    input.evidence.hasFailures() ||
    state !==
      JSON.stringify({
        evidence: input.evidence.current(),
        trace: input.executionTrace?.snapshot(),
      })
  )
    return null;
  if (result.status === 'reject') {
    logger.warn({ issues: result.issues }, '[FINANCIAL] Semantic validation withheld the answer');
    return null;
  }
  // Pending, absent or unavailable Jev keeps the current deterministic ambiguity fallback.
  if (result.status !== 'approve' && current.ambiguous) return null;
  return accepted(input, response, current, result.status === 'approve');
}

/** Rejected commentary never replaces a successful receipt or hides a failed operation. */
export async function guardFinancialAnswer(input: FinancialAnswerInput): Promise<string> {
  if (input.evidence.hasFailures()) {
    input.refreshEvidence?.();
    return (
      input.evidence.rejectedOperationClarification(input.response, input.userMessage) ??
      input.evidence.fallback()
    );
  }
  if (
    input.evidence.hasReceipts() &&
    (input.response === NO_ANSWER_MESSAGE || isSkipSignal(input.response))
  )
    return input.evidence.fallback();
  // This exact system refusal contains no financial claim. Keep the no-answer outcome
  // while successful receipts and unresolved operations still take precedence above.
  if (input.response === NO_ANSWER_MESSAGE) return NO_ANSWER_MESSAGE;
  const help = generalFinancialHelp(input.userMessage || '');
  if (help) return input.evidence.withReceipts(help);
  const verdict = checked(input, input.response);
  if (verdict.approved) {
    return (
      (await semanticallyAccepted(input, input.response, verdict)) ?? input.evidence.fallback()
    );
  }
  logger.warn({ reason: verdict.reason }, '[FINANCIAL] Answer withheld before delivery');
  // A provider failure remains a failed run: the caller publishes receipts with its terminal notice.
  const repaired = await input.repair(verdict.reason);
  if (repaired !== NO_ANSWER_MESSAGE && !isSkipSignal(repaired)) {
    const result = checked(input, repaired);
    const approved = await semanticallyAccepted(input, repaired, result);
    if (approved !== null) return approved;
  }
  return input.evidence.fallback();
}
