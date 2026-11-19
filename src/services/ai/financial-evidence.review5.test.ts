/** Source-binding regressions from the independent release review. */
import { expect, test } from 'bun:test';
import {
  checkFinancialResponse,
  FinancialEvidence,
  type FinancialToolEvidence,
} from './financial-evidence';

const source = (name: string, output: string, input = '{}'): FinancialToolEvidence => ({
  name,
  output,
  input,
  success: true,
});
const first = source('get_expenses', 'ID: 702 | 2026-11-14 | Coffee | 150.00 RSD');
const second = source('get_expenses', 'ID: 703 | 2026-11-15 | Taxi | 200.00 RSD');

test.each([
  ['deleted', 'Удалил расход ID 702.', 'Удали расход ID 702.'],
  ['updated', 'Изменил расход ID 702.', 'Измени расход ID 702.'],
  ['record identity', 'Расход ID 702 от 2026-11-15.', 'Покажи расход ID 702.'],
])('does not approve a free %s claim from independently matching identifiers', (_label, response, request) => {
  const verdict = checkFinancialResponse(response, [first, second], request);
  expect(verdict.approved && !verdict.ambiguous).toBe(false);
});

test('a budget percentage is never an expense count', () => {
  const budget = source('get_budgets', 'Coffee: 1900.00 RSD/3000.00 RSD (63%) [OK]');
  const receipt = source(
    'add_expense',
    'Expense added: 150.00 RSD in Coffee on 2026-11-14. ID: 702',
  );
  const verdict = checkFinancialResponse(
    'Записал 63 расхода.',
    [budget, receipt],
    'Запиши кофе 150 RSD.',
  );
  expect(verdict.approved && !verdict.ambiguous).toBe(false);
});

test('an exact complete receipt and ordinary thanks remain deliverable', () => {
  const receipt = source('delete_expense', 'Expense ID 702 deleted.');
  expect(checkFinancialResponse(receipt.output, [receipt], 'Удали расход ID 702.')).toMatchObject({
    approved: true,
    ambiguous: false,
  });
  expect(checkFinancialResponse('Спасибо!', [first], 'Спасибо!')).toMatchObject({
    approved: true,
    financial: false,
    ambiguous: false,
  });
});

test('a refused display does not leave an unresolved financial mutation after source-text recovery', () => {
  const ledger = new FinancialEvidence();
  ledger.record('get_expenses', '{}', { success: true, output: first.output });
  ledger.recordFailure(
    'render_table',
    '{"title":"Расходы за ноябрь","columns":["Details"],"rows":[["Coffee"]]}',
    'Not run: the table columns, scope or values are not supported by the current source. Return its source result as text.',
  );
  expect(ledger.hasFailures()).toBe(false);
  expect(ledger.withReceipts(first.output)).toBe(first.output);
});

test.each([
  ['TOOL_SCHEMA_NOT_EXPOSED: add_expense'],
  ['Not run: the monetary amount must be copied from the user or a successful calculator result.'],
])('a different successful purchase does not clear %s', (error) => {
  const ledger = new FinancialEvidence('Запиши кофе 200 RSD и кофе 50 RSD.', 'RSD');
  ledger.recordFailure('add_expense', '{"amount":200,"currency":"RSD","category":"Coffee"}', error);
  ledger.record('add_expense', '{"amount":50,"currency":"RSD","category":"Coffee"}', {
    success: true,
    output: 'Expense added: 50.00 RSD in Coffee on 2026-11-15. ID: 704',
  });
  expect(ledger.hasFailures()).toBe(true);
  expect(ledger.fallback()).toContain('ID: 704');
  expect(ledger.fallback()).toContain('Операция не выполнена');
});

test('the same requested purchase can resolve its earlier preflight refusal', () => {
  const ledger = new FinancialEvidence('Запиши 2 кофе по 100 RSD.', 'RSD');
  const input = '{"amount":200,"currency":"RSD","category":"Coffee"}';
  ledger.recordFailure('add_expense', input, 'Not run: the monetary amount needs calculate.');
  ledger.record('calculate', '{"expression":"2*100","target_currency":"RSD"}', {
    success: true,
    output: '200.00 RSD',
  });
  ledger.record('add_expense', input, {
    success: true,
    output: 'Expense added: 200.00 RSD in Coffee on 2026-11-15. ID: 705',
  });
  expect(ledger.hasFailures()).toBe(false);
});
