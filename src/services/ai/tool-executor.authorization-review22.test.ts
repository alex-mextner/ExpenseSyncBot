/** The real dispatcher revalidates after its awaited sync and before monetary handlers. */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { createMockLogger } from '../../test-utils/mocks/logger';

const log = createMockLogger();
mock.module('../../utils/logger.ts', () => ({ createLogger: () => log, logger: log }));
const ensureFreshExpenses = mock((): Promise<boolean | undefined> => Promise.resolve(false));
mock.module('../../bot/commands/sync', () => ({ ensureFreshExpenses }));
const {
  ctx,
  mockBudgetManagerSet,
  mockCategories,
  mockEnsureFreshBudgets,
  mockRecord,
  resetAllMocks,
} = await import('./tool-executor.test-support');
// Deliberately call the raw dispatcher, not the trusted unit fixture adapter.
const { executeTool } = await import('./tool-executor');

let expectedErrors = 0;
beforeEach(() => {
  resetAllMocks();
  ensureFreshExpenses.mockReset().mockResolvedValue(false);
  mockEnsureFreshBudgets.mockReset().mockResolvedValue(false);
  log.error.mockClear();
  log.warn.mockClear();
  expectedErrors = 0;
});
afterEach(() => {
  expect(log.error).toHaveBeenCalledTimes(expectedErrors);
  expect(log.warn).not.toHaveBeenCalled();
});
function expectNoWrites(): void {
  expect(mockRecord).not.toHaveBeenCalled();
  expect(mockBudgetManagerSet).not.toHaveBeenCalled();
  expect(mockCategories.create).not.toHaveBeenCalled();
}
function input(batch: boolean) {
  const item = { category: 'Food', amount: 100, currency: 'EUR' };
  return batch ? { items: [item, { ...item, category: 'Taxi', amount: 200 }] } : item;
}
for (const name of ['add_expense', 'set_budget'] as const) {
  test.each([false, true, undefined])(
    name + ' refuses all batch children when authorization fails after sync (%s)',
    async (changed) => {
      let release: (value: boolean | undefined) => void = () => {
        throw new Error('Sync release used before setup');
      };
      let entered = () => {};
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const pending = new Promise<boolean | undefined>((resolve) => {
        release = resolve;
      });
      const sync = name === 'add_expense' ? ensureFreshExpenses : mockEnsureFreshBudgets;
      sync.mockImplementationOnce(() => {
        entered();
        return pending;
      });
      let current = true;
      const authorize = mock((actualChanged: boolean | undefined) => {
        expect(actualChanged).toBe(changed);
        return current ? null : 'Not run: the source changed during synchronization.';
      });
      const resultPromise = executeTool(name, input(true), ctx, authorize);
      await started;
      expect(authorize).not.toHaveBeenCalled();
      expectNoWrites();
      current = false;
      release(changed);
      const result = await resultPromise;
      expect(result.success).toBe(false);
      expect(result.operationNotRun).toBe(true);
      expect(result.error).toBe('Not run: the source changed during synchronization.');
      expect(authorize).toHaveBeenCalledTimes(1);
      expectNoWrites();
      if (changed === undefined) expect(result).not.toHaveProperty('dataChanged');
      else expect(result.dataChanged).toBe(changed);
    },
  );
  test.each([false, true])(
    name + ' permits explicitly authorized fixtures (batch=%s)',
    async (batch) => {
      const authorize = mock(() => null);
      const result = await executeTool(name, input(batch), ctx, authorize);
      expect(result.success).toBe(true);
      expect(name === 'add_expense' ? mockRecord : mockBudgetManagerSet).toHaveBeenCalledTimes(
        batch ? 2 : 1,
      );
    },
  );
  test(name + ' refuses missing authority', async () => {
    const result = await executeTool(name, input(false), ctx);
    expect(result.success).toBe(false);
    expect(result.operationNotRun).toBe(true);
    expect(result.dataChanged).toBe(false);
    expect(result.error).toContain('authorization is unavailable');
    expectNoWrites();
  });
}
test('an unavailable authorization reader remains a known pre-write refusal', async () => {
  expectedErrors = 1;
  const error = new Error('Synthetic authorization reader unavailable');
  const result = await executeTool('set_budget', input(true), ctx, () => {
    throw error;
  });
  expect(result.success).toBe(false);
  expect(result.operationNotRun).toBe(true);
  expect(result.dataChanged).toBe(false);
  expect(result.error).toContain('authorization is unavailable');
  expectNoWrites();
  expect(log.error).toHaveBeenCalledWith(
    { err: error },
    '[TOOL] Monetary authorization unavailable for set_budget',
  );
});
