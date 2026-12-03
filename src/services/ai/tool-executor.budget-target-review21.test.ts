/** The real executor preserves its manager's resolved deletion target, including batch children. */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { createMockLogger } from '../../test-utils/mocks/logger';

const logMock = createMockLogger();
mock.module('../../utils/logger.ts', () => ({ createLogger: () => logMock, logger: logMock }));
const { ctx, executeTool, mockBudgetManagerDelete, resetAllMocks } = await import(
  './tool-executor.test-support'
);

beforeEach(() => {
  resetAllMocks();
  logMock.error.mockClear();
  logMock.warn.mockClear();
});
afterEach(() => {
  expect(logMock.error).not.toHaveBeenCalled();
  expect(logMock.warn).not.toHaveBeenCalled();
});

test('a successful fuzzy deletion returns its actual stored category and month', async () => {
  mockBudgetManagerDelete.mockResolvedValueOnce({
    deleted: true,
    sheetsSynced: false,
    resolvedCategory: 'Food',
  });
  const result = await executeTool('delete_budget', { category: 'Foood', month: '2026-11' }, ctx);
  expect(mockBudgetManagerDelete).toHaveBeenCalledWith({
    groupId: 1,
    category: 'Foood',
    month: '2026-11',
  });
  expect(result).toMatchObject({
    success: true,
    deletedBudget: { category: 'Food', month: '2026-11' },
  });
  expect(result.output).toBe('Budget deleted for Food in 2026-11');
});

test('each successful batch child retains its own resolved deletion target', async () => {
  mockBudgetManagerDelete.mockResolvedValueOnce({
    deleted: true,
    sheetsSynced: false,
    resolvedCategory: 'Food',
  });
  mockBudgetManagerDelete.mockResolvedValueOnce({
    deleted: true,
    sheetsSynced: false,
    resolvedCategory: 'Taxi',
  });
  const result = await executeTool(
    'delete_budget',
    { category: ['Foood', 'taxi'], month: '2026-11' },
    ctx,
  );
  expect(mockBudgetManagerDelete).toHaveBeenCalledTimes(2);
  expect(result.items).toMatchObject([
    {
      input: 'Foood',
      result: { success: true, deletedBudget: { category: 'Food', month: '2026-11' } },
    },
    {
      input: 'taxi',
      result: { success: true, deletedBudget: { category: 'Taxi', month: '2026-11' } },
    },
  ]);
});

test('a rejected deletion does not fabricate a durable target', async () => {
  mockBudgetManagerDelete.mockResolvedValueOnce({ deleted: false, sheetsSynced: false });
  const result = await executeTool('delete_budget', { category: 'Missing', month: '2026-11' }, ctx);
  expect(result).toMatchObject({ success: false, operationNotRun: true });
  expect(result).not.toHaveProperty('deletedBudget');
  expect(mockBudgetManagerDelete).toHaveBeenCalledTimes(1);
});
