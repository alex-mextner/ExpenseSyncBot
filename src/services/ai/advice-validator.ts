/** Validates advice as complete, contextual source facts and a fixed nonfinancial action. */
import type { AdviceTier } from '../analytics/types';

export const ADVICE_ACTIONS = [
  'Проверь последние расходы в /stats.',
  'Перед следующей покупкой сверься с бюджетом.',
  'Проверь, нет ли повторных списаний.',
  'Проверь ожидаемый платёж перед повторной записью.',
] as const;

interface AdviceValidationInput {
  tier: AdviceTier;
  advice: string;
  /** Complete user-facing lines rendered from typed analytics, including category and period. */
  sourceFacts: readonly string[];
}

export type ValidationResult = { approved: true } | { approved: false; reason: string };

const FACT_LIMITS: Record<AdviceTier, number> = { quick: 1, alert: 2, deep: 5 };

export function validateAdvice(input: AdviceValidationInput): ValidationResult {
  const lines = input.advice
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length || input.advice.length > 2800) {
    return { approved: false, reason: 'Advice is empty or exceeds the message limit' };
  }

  const facts = new Set(input.sourceFacts);
  const actions = new Set<string>(ADVICE_ACTIONS);
  const selected = new Set<string>();
  let factCount = 0;
  let actionCount = 0;
  for (const line of lines) {
    if (selected.has(line)) {
      return { approved: false, reason: 'Advice repeats a source fact or action' };
    }
    selected.add(line);
    if (facts.has(line)) factCount++;
    else if (actions.has(line)) actionCount++;
    else {
      return { approved: false, reason: 'Advice changes a source fact or adds unsupported text' };
    }
  }
  if (!factCount || factCount > FACT_LIMITS[input.tier] || actionCount > 1) {
    return {
      approved: false,
      reason: 'Advice must select bounded source facts and at most one action',
    };
  }
  return { approved: true };
}
