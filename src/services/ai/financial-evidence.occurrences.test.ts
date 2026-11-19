/** Distinct requested operations retain their own known and unknown outcomes. */
import { expect, test } from 'bun:test';
import { FinancialEvidence } from './financial-evidence';

const item = { amount: 100, currency: 'RSD', category: 'Coffee' };
const receipt = 'Expense added: 100 RSD in Coffee on 2026-11-16. ID: 801';

test('an identical successful batch sibling cannot clear an unknown outcome', () => {
  const evidence = new FinancialEvidence();
  evidence.record('add_expense', JSON.stringify({ items: [item, item] }), {
    success: true,
    items: [
      { input: item, result: { success: false, error: 'Recorder response lost' } },
      { input: item, result: { success: true, output: receipt } },
    ],
  });
  expect(evidence.hasFailures()).toBe(true);
  expect(evidence.fallback()).toContain('Исход операции не подтверждён');
  expect(evidence.fallback()).toContain('ID: 801');
});

test('an identical successful single operation cannot resolve another unknown occurrence', () => {
  const evidence = new FinancialEvidence();
  evidence.record('add_expense', JSON.stringify(item), {
    success: false,
    error: 'Recorder response lost',
  });
  evidence.record('add_expense', JSON.stringify(item), { success: true, output: receipt });
  expect(evidence.hasFailures()).toBe(true);
  expect(evidence.fallback()).toContain('Исход операции не подтверждён');
});

test('one successful correction consumes one rejected batch occurrence', () => {
  const evidence = new FinancialEvidence();
  evidence.recordFailure(
    'add_expense',
    JSON.stringify({ items: [item, item] }),
    'Not run: the monetary amount must be calculated.',
  );
  evidence.record('add_expense', JSON.stringify(item), { success: true, output: receipt });
  expect(evidence.hasFailures()).toBe(true);
  evidence.record('add_expense', JSON.stringify(item), {
    success: true,
    output: receipt.replace('801', '802'),
  });
  expect(evidence.hasFailures()).toBe(false);
});

test('a different valid amount does not erase an earlier refused monetary proposal', () => {
  const evidence = new FinancialEvidence();
  evidence.recordFailure(
    'add_expense',
    JSON.stringify({ ...item, amount: 199 }),
    'Not run: the monetary amount must be copied from the user or a successful current-run source. Call calculate before submitting a derived amount.',
  );
  evidence.record('add_expense', JSON.stringify({ ...item, amount: 200 }), {
    success: true,
    output: receipt.replace('100 RSD', '200 RSD'),
  });
  expect(evidence.hasFailures()).toBe(true);
  expect(evidence.fallback()).toContain('200 RSD');
  expect(evidence.fallback()).toContain('Операция не выполнена');
});

test('an unrelated successful write cannot erase an unidentifiable malformed request', () => {
  const evidence = new FinancialEvidence();
  evidence.recordFailure('add_expense', '{"amount":', 'Not run: malformed tool arguments.');
  evidence.record('add_expense', JSON.stringify(item), { success: true, output: receipt });
  expect(evidence.hasFailures()).toBe(true);
  expect(evidence.fallback()).toContain('ID: 801');
  expect(evidence.fallback()).toContain('Вызов инструмента отклонён; операция не определена');
  expect(evidence.fallback()).not.toContain('Операция не выполнена');
});

test('fallback preserves settings acknowledgments alongside saved financial receipts', () => {
  const evidence = new FinancialEvidence();
  evidence.record('update_group_setting', '{"setting":"default_currency","value":"RSD"}', {
    success: true,
    output: 'Default currency changed to RSD.',
  });
  evidence.record('add_expense', JSON.stringify(item), { success: true, output: receipt });
  expect(evidence.fallback()).toContain('Default currency changed to RSD.');
  expect(evidence.fallback()).toContain('ID: 801');
});

test('two executed no-change failures retain two distinct operation occurrences', () => {
  const evidence = new FinancialEvidence();
  const refused = { success: false, error: 'Temporary no-change failure.', dataChanged: false };
  evidence.record('add_expense', JSON.stringify(item), refused);
  evidence.record('add_expense', JSON.stringify(item), refused);
  evidence.record('add_expense', JSON.stringify(item), { success: true, output: receipt });
  expect(evidence.hasFailures()).toBe(true);
  expect(evidence.fallback()).toContain('Temporary no-change failure.');
  evidence.record('add_expense', JSON.stringify(item), {
    success: true,
    output: receipt.replace('801', '802'),
  });
  expect(evidence.hasFailures()).toBe(false);
});
