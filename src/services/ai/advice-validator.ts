/**
 * Advice-specific validation: checks AI-generated financial advice for errors before sending.
 * Separate from response-validator.ts which handles interactive Q&A validation.
 * Routes through the shared `aiStreamRound` (fast chain) — no direct SDK access.
 */
import { env } from '../../config/env';
import { createLogger } from '../../utils/logger.ts';
import type { AdviceTier, TriggerResult } from '../analytics/types';
import { checkFinancialResponse } from './financial-evidence';
import { classifyFinancialResponse } from './financial-response-classifier';
import { aiStreamRound } from './streaming';

const logger = createLogger('advice-validator');

const VALIDATION_TIMEOUT_MS = 15_000;
const VALIDATION_MAX_TOKENS = 256;

const ADVICE_VALIDATION_PROMPT = `You are a strict QA validator for a financial bot's proactive advice messages.

Your job: check the advice for problems BEFORE it's sent to users. Be fast and decisive.

## AUTOMATIC REJECT reasons:
1. **Hallucinated numbers** — amounts, percentages, or dates that weren't provided in the trigger data and likely came from nowhere.
2. **Internal contradictions** — e.g. "spending is down" but then "spending increased significantly".
3. **Generic filler** — advice that could apply to anyone without specific numbers. Every claim must have a number.
4. **Invented links or URLs** — any URL is suspicious.
5. **Wrong language** — advice must be in Russian.
6. **Unreasonable claims** — e.g. "save 50% of income" without context, or mathematically impossible suggestions.

## AUTOMATIC APPROVE:
- Advice contains specific numbers from the trigger data.
- Advice is actionable with concrete suggestions.
- No contradictions or hallucinations detected.

Respond with EXACTLY one line:
APPROVE
or
REJECT: <short reason in Russian>`;

interface AdviceValidationInput {
  tier: AdviceTier;
  trigger: TriggerResult;
  advice: string;
  /** Actual deterministic analytics output, never model-written context. */
  snapshotText?: string;
}

export type ValidationResult = { approved: true } | { approved: false; reason: string };

export async function validateAdvice(input: AdviceValidationInput): Promise<ValidationResult> {
  const evidence = [
    {
      name: 'get_technical_analysis',
      input: '{}',
      output: input.snapshotText ?? '',
      success: true,
    },
  ];
  const financial = checkFinancialResponse(input.advice, evidence);
  if (!financial.approved) return { approved: false, reason: financial.reason };
  if (financial.financial) {
    const semantic = await classifyFinancialResponse(
      {
        userMessage: 'Validate proactive advice against the supplied analytics source.',
        response: input.advice,
        evidence,
        evidenceComplete: Boolean(input.snapshotText),
        // Advice generation has no tools or writes. Its deterministic snapshot is evidence,
        // not an invented get_technical_analysis tool execution.
        executionTrace: [],
        executionTraceComplete: true,
      },
      { apiKey: env.JEV_API_KEY || env.AI_GATEWAY_API_KEY },
    );
    if (semantic.status === 'reject') return { approved: false, reason: semantic.reason };
    if (financial.ambiguous && semantic.status !== 'approve') {
      return {
        approved: false,
        reason: 'Financial advice could not be verified against its analytics source.',
      };
    }
  }
  const userContent = `TIER: ${input.tier}
TRIGGER: ${input.trigger.type} — ${JSON.stringify(input.trigger.data)}

ANALYTICS SOURCE:
${input.snapshotText ?? '(none)'}

ADVICE TEXT:
${input.advice}`;

  try {
    const result = await aiStreamRound({
      messages: [
        { role: 'system', content: ADVICE_VALIDATION_PROMPT },
        { role: 'user', content: userContent },
      ],
      maxTokens: VALIDATION_MAX_TOKENS,
      chain: 'fast',
      purpose: 'advice_validator',
      signal: AbortSignal.timeout(VALIDATION_TIMEOUT_MS),
    });

    const text = result.text.trim();
    logger.info(`[ADVICE-VALIDATOR] Result: ${text} (via ${result.providerUsed})`);

    if (/^APPROVE\b/.test(text)) {
      return { approved: true };
    }

    const reason = text.replace(/^REJECT:\s*/i, '').trim() || 'Validation failed';
    return { approved: false, reason };
  } catch (error) {
    logger.error({ err: error }, '[ADVICE-VALIDATOR] Validation pass failed');
    // Missing validation must not authorize model-written financial advice.
    return { approved: false, reason: 'Advice validator unavailable' };
  }
}
