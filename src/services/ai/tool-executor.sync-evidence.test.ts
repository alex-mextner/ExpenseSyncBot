/** Sync freshness metadata reaches the agent only from a successful syncing read. */
import { beforeEach, expect, test } from 'bun:test';
import { MAX_BATCH_SIZE } from './batch';
import {
  ctx,
  executeTool,
  mockBudgetManagerDelete,
  mockBudgets,
  mockEnsureFreshBudgets,
  resetAllMocks,
} from './tool-executor.test-support';

beforeEach(() => {
  resetAllMocks();
  mockEnsureFreshBudgets.mockReset().mockResolvedValue(undefined);
  mockBudgets.getAllBudgetsForMonth.mockReturnValue([]);
});

test.each([false, true])('get_budgets forwards a confirmed sync change=%s', async (changed) => {
  mockEnsureFreshBudgets.mockResolvedValue(changed);
  const result = await executeTool('get_budgets', {}, ctx);
  expect(result.success).toBe(true);
  expect(result.dataChanged).toBe(changed);
});

test('a non-syncing tool does not inherit freshness metadata', async () => {
  mockEnsureFreshBudgets.mockResolvedValue(false);
  expect(await executeTool('get_categories', {}, ctx)).not.toHaveProperty('dataChanged');
});

test('a failed report does not assert no data changed', async () => {
  mockEnsureFreshBudgets.mockResolvedValue(false);
  mockBudgets.getAllBudgetsForMonth.mockImplementation(() => {
    throw new Error('read failed');
  });
  const result = await executeTool('get_budgets', {}, ctx);
  expect(result.success).toBe(false);
  expect(result).not.toHaveProperty('dataChanged');
});

test.each([
  undefined,
  true,
  false,
])('oversized mutation preserves preceding sync outcome=%s without running a child', async (changed) => {
  mockEnsureFreshBudgets.mockResolvedValue(changed);
  const categories = Array.from({ length: MAX_BATCH_SIZE + 1 }, () => 'Food');
  const result = await executeTool(
    'delete_budget',
    { category: categories, month: '2026-11' },
    ctx,
  );

  expect(result.success).toBe(false);
  expect(result.error).toContain('Batch too large');
  expect(result.operationNotRun).toBe(true);
  expect(result.dataChanged).toBe(changed);
  expect(mockEnsureFreshBudgets).toHaveBeenCalledTimes(1);
  expect(mockBudgetManagerDelete).not.toHaveBeenCalled();
  expect(mockBudgets.deleteByGroupCategoryMonth).not.toHaveBeenCalled();
});
