/** Distinct requested operations retain their own known and unknown outcomes. */
import { expect, test } from 'bun:test';
import { canonicalJson } from './agent-helpers';
import { FinancialEvidence, type FinancialOperationIdentity } from './financial-evidence';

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

function operation(input = item): FinancialOperationIdentity {
  return { name: 'add_expense', rawKey: `add_expense:${canonicalJson(input)}` };
}

test('known retries of one batch slot replace its failure until that slot succeeds', () => {
  const evidence = new FinancialEvidence();
  const first = operation();
  const second = operation();
  const third = operation();
  const batch = { items: [item] };
  evidence.record(
    'add_expense',
    canonicalJson(batch),
    {
      success: false,
      dataChanged: false,
      items: [
        {
          input: item,
          result: { success: false, error: 'First slot failure.', dataChanged: false },
        },
      ],
    },
    {
      attempt: { name: 'add_expense', rawKey: `add_expense:${canonicalJson(batch)}` },
      children: [{ attempt: first }],
    },
  );
  evidence.record(
    'add_expense',
    canonicalJson(item),
    { success: false, error: 'Latest slot failure.', dataChanged: false },
    { attempt: second, retryOf: first },
  );
  expect(evidence.hasFailures()).toBe(true);
  expect(evidence.fallback()).not.toContain('First slot failure.');
  expect(evidence.fallback()).toContain('Latest slot failure.');
  evidence.record(
    'add_expense',
    canonicalJson(item),
    { success: true, output: receipt },
    { attempt: third, retryOf: second },
  );
  expect(evidence.hasFailures()).toBe(false);
  expect(evidence.fallback()).toContain('ID: 801');
});

test('a linked correction consumes only its identified occurrence among identical failures', () => {
  const evidence = new FinancialEvidence();
  const first = operation();
  const second = operation();
  evidence.record(
    'add_expense',
    canonicalJson(item),
    { success: false, error: 'First distinct failure.', dataChanged: false },
    { attempt: first },
  );
  evidence.record(
    'add_expense',
    canonicalJson(item),
    { success: false, error: 'Second distinct failure.', dataChanged: false },
    { attempt: second },
  );
  evidence.record(
    'add_expense',
    canonicalJson(item),
    { success: true, output: receipt },
    { attempt: operation(), retryOf: second },
  );
  expect(evidence.hasFailures()).toBe(true);
  expect(evidence.fallback()).toContain('First distinct failure.');
  expect(evidence.fallback()).not.toContain('Second distinct failure.');
  evidence.record(
    'add_expense',
    canonicalJson(item),
    { success: true, output: receipt.replace('801', '802') },
    { attempt: operation(), retryOf: first },
  );
  expect(evidence.hasFailures()).toBe(false);
});

test('an unresolved unknown reference cannot erase itself or another matching failure', () => {
  const evidence = new FinancialEvidence();
  const unknown = operation();
  evidence.record(
    'add_expense',
    canonicalJson(item),
    { success: false, error: 'Recorder response lost.' },
    { attempt: unknown },
  );
  evidence.record(
    'add_expense',
    canonicalJson(item),
    { success: false, error: 'Separate known failure.', dataChanged: false },
    { attempt: operation() },
  );
  evidence.record(
    'add_expense',
    canonicalJson(item),
    { success: true, output: receipt },
    { attempt: operation(), retryOf: unknown },
  );
  expect(evidence.hasFailures()).toBe(true);
  expect(evidence.fallback()).toContain('Исход операции не подтверждён');
  expect(evidence.fallback()).toContain('Separate known failure.');
  expect(evidence.fallback()).toContain('ID: 801');
});

test('a retry reference cannot reassign a failed occurrence to different input', () => {
  const evidence = new FinancialEvidence();
  const first = operation();
  const changed = { ...item, currency: 'EUR' };
  evidence.record(
    'add_expense',
    canonicalJson(item),
    { success: false, error: 'Original RSD failure.', dataChanged: false },
    { attempt: first },
  );
  evidence.record(
    'add_expense',
    canonicalJson(changed),
    { success: true, output: receipt.replace('RSD', 'EUR') },
    { attempt: operation(changed), retryOf: first },
  );
  expect(evidence.hasFailures()).toBe(true);
  expect(evidence.fallback()).toContain('Original RSD failure.');
});
