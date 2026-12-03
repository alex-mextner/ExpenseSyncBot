/** Final calculation quotes retain operand provenance; input examples never hide real spending claims. */
import { expect, test } from 'bun:test';
import type { CurrencyCode } from '../../config/constants';
import { evaluateCurrencyExpression } from '../currency/calculator';
import { checkFinancialResponse, FinancialEvidence } from './financial-evidence';
import { guardFinancialAnswer } from './financial-response-guard';

const budget = 'Coffee: 1900.00 RSD/3000.00 RSD (63%) [OK]';
function recordCalculation(
  evidence: FinancialEvidence,
  expression: string,
  currency: CurrencyCode = 'RSD',
) {
  const calculated = evaluateCurrencyExpression(expression, currency);
  if (!calculated) throw new Error('Fixture expression must be calculable');
  const output = calculated.hasCurrency
    ? `${calculated.value.toString()} ${currency}`
    : calculated.value.toString();
  evidence.record('calculate', JSON.stringify({ expression, target_currency: currency }), {
    success: true,
    output,
  });
  return output;
}
function recordBudget(evidence: FinancialEvidence) {
  evidence.record('get_budgets', '{}', { success: true, output: budget, dataChanged: false });
}

test.each([
  '4444 RSD',
  '3000 RSD - 1856 RSD',
])('a successful calculator call with invented operands cannot become the final answer: %s', async (expression) => {
  const userMessage = 'Сколько осталось в бюджете кофе?';
  const evidence = new FinancialEvidence(userMessage, 'RSD');
  recordBudget(evidence);
  const output = recordCalculation(evidence, expression);
  const verdict = checkFinancialResponse(output, evidence.current(), userMessage);
  const answer = await guardFinancialAnswer({
    response: output,
    userMessage,
    evidence,
    repair: async () => output,
  });

  expect(verdict.approved).toBe(false);
  expect(answer).not.toContain(output);
  expect(answer).not.toContain(expression);
  expect(answer).toContain(budget);
  expect(evidence.fallback()).not.toContain(output);
});

test('a complete calculator result from the actual budget values remains deliverable', async () => {
  const userMessage = 'Сколько осталось в бюджете кофе?';
  const evidence = new FinancialEvidence(userMessage, 'RSD');
  recordBudget(evidence);
  const output = recordCalculation(evidence, '3000 RSD - 1900 RSD');
  const answer = await guardFinancialAnswer({
    response: output,
    userMessage,
    evidence,
    repair: async () => '',
  });
  expect(answer).toBe(output);
  expect(checkFinancialResponse(output, evidence.current(), userMessage)).toMatchObject({
    approved: true,
    ambiguous: false,
  });
});

test('a complete calculator result grounded in the user request remains deliverable', async () => {
  const userMessage = 'Посчитай 10% от 100 EUR через калькулятор.';
  const evidence = new FinancialEvidence(userMessage, 'EUR');
  const output = recordCalculation(evidence, '100 EUR * 10 / 100', 'EUR');
  const answer = await guardFinancialAnswer({
    response: output,
    userMessage,
    evidence,
    repair: async () => '',
  });
  expect(answer).toBe(output);
  expect(evidence.fallback()).toContain(output);
});

test('asking for an example of actual spending does not authorize a fabricated quoted amount', async () => {
  const userMessage = 'Покажи на примере, сколько я потратил на кофе.';
  const response = 'Например: «за ноябрь на кофе ушло 4444 RSD».';
  const evidence = new FinancialEvidence(userMessage, 'RSD');
  const source =
    'Period: 2026-11-01 to 2026-11-30\nTotal for all 1 expenses: 150.00 RSD\n[id:701] 2026-11-15 | Coffee | 150.00 RSD';
  evidence.record('get_expenses', '{}', { success: true, output: source, dataChanged: false });
  const answer = await guardFinancialAnswer({
    userMessage,
    response,
    evidence,
    repair: async () => response,
  });
  expect(checkFinancialResponse(response, evidence.current(), userMessage).approved).toBe(false);
  expect(answer).not.toContain('4444');
  expect(answer).toContain(source);
});
