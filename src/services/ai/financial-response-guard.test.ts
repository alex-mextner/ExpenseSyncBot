/** The final source refresh remains authoritative at the candidate publication boundary. */
import { expect, mock, test } from 'bun:test';
import { FinancialEvidence } from './financial-evidence';
import { guardFinancialAnswer } from './financial-response-guard';

const receipt = 'Expense added: 100 RSD in Coffee on 2026-11-16. ID: 801';
const budget = 'Coffee: 100.00 RSD/300.00 RSD (33%) [OK]';

test('a refresh that invalidates the checked source cannot publish its stale candidate', async () => {
  const evidence = new FinancialEvidence('Кофе 100 RSD', 'RSD');
  evidence.record('add_expense', '{"amount":100,"category":"Coffee","currency":"RSD"}', {
    success: true,
    output: receipt,
  });
  evidence.record('get_budgets', '{}', { success: true, output: budget });
  let refreshes = 0;
  const repair = mock(async () => '');
  const response = await guardFinancialAnswer({
    response: budget,
    userMessage: 'Покажи бюджет кофе.',
    evidence,
    refreshEvidence: () => {
      refreshes++;
      if (refreshes === 2) evidence.invalidateMutableReads();
    },
    repair,
  });
  expect(refreshes).toBe(2);
  expect(response).toContain('ID: 801');
  expect(response).not.toContain('300.00 RSD');
  expect(response).toBe(evidence.fallback());
  expect(repair).not.toHaveBeenCalled();
});

test('an unchanged complete source remains deliverable with its saved receipt', async () => {
  const evidence = new FinancialEvidence('Кофе 100 RSD', 'RSD');
  evidence.record('add_expense', '{"amount":100,"category":"Coffee","currency":"RSD"}', {
    success: true,
    output: receipt,
  });
  evidence.record('get_budgets', '{}', { success: true, output: budget });
  const response = await guardFinancialAnswer({
    response: budget,
    userMessage: 'Покажи бюджет кофе.',
    evidence,
    repair: async () => '',
  });
  expect(response).toContain('ID: 801');
  expect(response).toContain(budget);
});
