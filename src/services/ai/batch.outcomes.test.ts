/** Batch rejections preserve confirmed reads; failed batches expose their real child errors. */
import { expect, test } from 'bun:test';
import { toolResultContent } from './agent-helpers';
import { executeBatchItems, MAX_BATCH_SIZE } from './batch';
import { FinancialEvidence, monetaryInputError } from './financial-evidence';
import type { ToolResult } from './types';

const request = 'Copy the amount from the saved Food expense.';
const sourceResult: ToolResult = {
  success: true,
  dataChanged: false,
  output: '[id:801] 2026-11-15 | Food | 100.00 EUR',
  financialFacts: [
    {
      value: '100.00',
      currency: 'EUR',
      role: 'record',
      categories: ['Food'],
      periods: ['2026-11'],
      recordId: 801,
      recordDate: '2026-11-15',
      row: '[id:801] 2026-11-15 | Food | 100.00 EUR',
    },
  ],
};

function copyError(evidence: FinancialEvidence) {
  return monetaryInputError(
    'add_expense',
    { amount: 100, currency: 'EUR', category: 'Food' },
    request,
    evidence.current(),
    'EUR',
  );
}

test('oversized batch preserves confirmed read authority without running an item', async () => {
  const evidence = new FinancialEvidence(request);
  evidence.record('get_expenses', '{"period":"2026-11"}', sourceResult);
  expect(copyError(evidence)).toBeNull();
  const items = Array.from({ length: MAX_BATCH_SIZE + 1 }, () => ({
    amount: 100,
    currency: 'EUR',
    category: 'Food',
  }));
  let executions = 0;
  const result = await executeBatchItems(items, 'add_expense', async () => {
    executions++;
    return { success: true, output: 'Unexpected execution' };
  });

  expect(executions).toBe(0);
  expect(result.success).toBe(false);
  expect(result.operationNotRun).toBe(true);
  evidence.record('add_expense', JSON.stringify({ items }), result);
  expect(copyError(evidence)).toBeNull();
  expect(evidence.fallback()).toContain('[id:801]');
  expect(evidence.hasReceipts()).toBe(false);
  expect(evidence.hasFailures()).toBe(true);
  expect(result.dataChanged).toBe(false);
});

test('all-failed batch exposes child errors while retaining uncertain execution outcomes', async () => {
  const items = ['Food', 'Taxi'];
  const result = await executeBatchItems(items, 'delete_budget', async (item) => {
    if (item === 'Food') {
      return {
        success: false,
        error: 'No matching budget.',
        operationNotRun: true,
        dataChanged: false,
      };
    }
    throw new Error('Storage connection interrupted.');
  });

  expect(result.success).toBe(false);
  expect(result.items).toHaveLength(2);
  expect(result.output).toContain('0/2 succeeded');
  const content = toolResultContent(result);
  expect(content).toContain('No matching budget.');
  expect(content).toContain('Storage connection interrupted.');
  expect(content).not.toContain('Error: undefined');
  expect(result.operationNotRun).not.toBe(true);
  expect(result.dataChanged).not.toBe(false);

  const evidence = new FinancialEvidence(request);
  evidence.record('get_expenses', '{"period":"2026-11"}', sourceResult);
  expect(copyError(evidence)).toBeNull();
  evidence.record('delete_budget', JSON.stringify({ category: items, month: '2026-11' }), result);
  expect(copyError(evidence)).not.toBeNull();
  expect(evidence.hasReceipts()).toBe(false);
  expect(evidence.fallback()).toContain('No matching budget.');
  expect(evidence.fallback()).toContain('Исход операции не подтверждён');
  expect(evidence.fallback()).toContain('Storage connection interrupted.');
});
