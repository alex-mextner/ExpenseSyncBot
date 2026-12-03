/** Real executor refusals distinguish an unrun requested operation from pre-sync and partial writes. */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { createMockLogger } from '../../test-utils/mocks/logger';

const log = createMockLogger();
mock.module('../../utils/logger.ts', () => ({ createLogger: () => log, logger: log }));
const ensureFreshExpenses = mock((): Promise<boolean | undefined> => Promise.resolve(false));
mock.module('../../bot/commands/sync', () => ({ ensureFreshExpenses }));
const {
  ctx,
  executeTool,
  mockBudgetManagerDelete,
  mockBudgetManagerSet,
  mockCategories,
  mockDeleteFromSheet,
  mockEnsureFreshBudgets,
  mockExpenses,
  mockGroups,
  mockRecord,
  mockRecurringPatterns,
  resetAllMocks,
} = await import('./tool-executor.test-support');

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

function expectNoRequestedWrites(): void {
  for (const write of [
    mockRecord,
    mockDeleteFromSheet,
    mockBudgetManagerSet,
    mockBudgetManagerDelete,
    mockCategories.create,
    mockCategories.delete,
    mockExpenses.delete,
    mockGroups.update,
    mockRecurringPatterns.updateStatus,
    mockRecurringPatterns.delete,
  ]) {
    expect(write).not.toHaveBeenCalled();
  }
}

const rejections: Array<{ label: string; name: string; input: Record<string, unknown> }> = [
  { label: 'unknown tool', name: 'unknown_fixture_tool', input: {} },
  { label: 'budget missing category', name: 'set_budget', input: { amount: 10 } },
  { label: 'budget invalid amount', name: 'set_budget', input: { category: 'Food', amount: -1 } },
  { label: 'empty budget items', name: 'set_budget', input: { items: [] } },
  { label: 'empty expense items', name: 'add_expense', input: { items: [] } },
  { label: 'expense missing category', name: 'add_expense', input: { amount: 10 } },
  { label: 'expense invalid amount', name: 'add_expense', input: { category: 'Food', amount: 0 } },
  { label: 'delete missing expense id', name: 'delete_expense', input: {} },
  { label: 'delete empty expense ids', name: 'delete_expense', input: { expense_id: [] } },
  { label: 'delete absent expense', name: 'delete_expense', input: { expense_id: 8080 } },
  { label: 'delete missing budget category', name: 'delete_budget', input: {} },
  { label: 'delete empty budget categories', name: 'delete_budget', input: { category: [] } },
  { label: 'setting missing key', name: 'update_group_setting', input: {} },
  {
    label: 'setting missing string value',
    name: 'update_group_setting',
    input: { setting: 'custom_prompt' },
  },
  {
    label: 'setting unknown key',
    name: 'update_group_setting',
    input: { setting: 'unsupported', value: 'x' },
  },
  { label: 'prompt missing value', name: 'set_custom_prompt', input: {} },
  { label: 'category missing action', name: 'manage_category', input: { name: 'Food' } },
  { label: 'category missing name', name: 'manage_category', input: { action: 'create' } },
  { label: 'category empty names', name: 'manage_category', input: { action: 'create', name: [] } },
  {
    label: 'category absent delete target',
    name: 'manage_category',
    input: { action: 'delete', name: 'Absent' },
  },
  {
    label: 'category unsupported action',
    name: 'manage_category',
    input: { action: 'unsupported', name: 'Food' },
  },
  { label: 'pattern missing action', name: 'manage_recurring_pattern', input: { pattern_id: 1 } },
  { label: 'pattern missing id', name: 'manage_recurring_pattern', input: { action: 'pause' } },
  {
    label: 'pattern empty ids',
    name: 'manage_recurring_pattern',
    input: { action: 'pause', pattern_id: [] },
  },
  {
    label: 'pattern unsupported action',
    name: 'manage_recurring_pattern',
    input: { action: 'unsupported', pattern_id: 1 },
  },
  { label: 'disconnected budget sync', name: 'sync_budgets', input: {} },
  { label: 'render unavailable', name: 'render_table', input: {} },
  { label: 'feedback missing message', name: 'send_feedback', input: {} },
];

test.each(rejections)('$label is a confirmed pre-write refusal', async ({ name, input }) => {
  const result = await executeTool(name, input, ctx);
  expect(result.success).toBe(false);
  expect(result.operationNotRun).toBe(true);
  expectNoRequestedWrites();
});

test('missing group refuses the expense before category or recorder writes', async () => {
  mockGroups.findById.mockReturnValue(null);
  const result = await executeTool('add_expense', { amount: 10, category: 'Food' }, ctx);
  expect(result.operationNotRun).toBe(true);
  expectNoRequestedWrites();
});

test.each([
  false,
  true,
  undefined,
])('budget refusal preserves pre-sync change=%s separately', async (changed) => {
  mockEnsureFreshBudgets.mockResolvedValue(changed);
  const result = await executeTool('set_budget', { amount: -1, category: 'Food' }, ctx);
  expect(result.operationNotRun).toBe(true);
  expect(result.dataChanged).toBe(changed);
  expectNoRequestedWrites();
});

test('expense refusal still invalidates reads changed by its preceding sync', async () => {
  ensureFreshExpenses.mockResolvedValue(true);
  const result = await executeTool('add_expense', { amount: 10 }, ctx);
  expect(result.operationNotRun).toBe(true);
  expect(result.dataChanged).toBe(true);
  expectNoRequestedWrites();
});

test('a successful write never inherits false from a no-change pre-sync', async () => {
  const result = await executeTool('add_expense', { amount: 10, category: 'Food' }, ctx);
  expect(result.success).toBe(true);
  expect(result.operationNotRun).not.toBe(true);
  expect(result.dataChanged).not.toBe(false);
  expect(mockRecord).toHaveBeenCalledTimes(1);
});

test('a successful write preserves a confirmed preceding sync change', async () => {
  mockEnsureFreshBudgets.mockResolvedValue(true);
  const result = await executeTool('set_budget', { amount: 10, category: 'Food' }, ctx);
  expect(result.success).toBe(true);
  expect(result.operationNotRun).not.toBe(true);
  expect(result.dataChanged).toBe(true);
  expect(mockBudgetManagerSet).toHaveBeenCalledTimes(1);
});

test('recorder failure after category creation remains an unknown write outcome', async () => {
  expectedErrors = 1;
  mockRecord.mockRejectedValue(new Error('recorder result unavailable'));
  const result = await executeTool('add_expense', { amount: 10, category: 'Food' }, ctx);
  expect(result.success).toBe(false);
  expect(result.operationNotRun).not.toBe(true);
  expect(result.dataChanged).not.toBe(false);
  expect(mockCategories.create).toHaveBeenCalledTimes(1);
  expect(mockRecord).toHaveBeenCalledTimes(1);
});

test('a thrown write retains a confirmed pre-sync change without claiming no operation ran', async () => {
  expectedErrors = 1;
  mockEnsureFreshBudgets.mockResolvedValue(true);
  mockBudgetManagerSet.mockRejectedValue(new Error('manager result unavailable'));
  const result = await executeTool('set_budget', { amount: 10, category: 'Food' }, ctx);
  expect(result.success).toBe(false);
  expect(result.operationNotRun).not.toBe(true);
  expect(result.dataChanged).toBe(true);
  expect(mockBudgetManagerSet).toHaveBeenCalledTimes(1);
});

test('unknown pre-sync failure does not become a confirmed no-write outcome', async () => {
  expectedErrors = 1;
  ensureFreshExpenses.mockRejectedValue(new Error('sync response unavailable'));
  const result = await executeTool('add_expense', { amount: 10, category: 'Food' }, ctx);
  expect(result.success).toBe(false);
  expect(result.operationNotRun).not.toBe(true);
  expect(result.dataChanged).not.toBe(false);
  expectNoRequestedWrites();
});

test('oversized expense batch confirms no requested writes while retaining sync changes', async () => {
  ensureFreshExpenses.mockResolvedValue(true);
  const items = Array.from({ length: 21 }, () => ({ amount: 10, category: 'Food' }));
  const result = await executeTool('add_expense', { items }, ctx);
  expect(result.success).toBe(false);
  expect(result.operationNotRun).toBe(true);
  expect(result.dataChanged).toBe(true);
  expectNoRequestedWrites();
});

test('mixed expense batch retains a real receipt and each child refusal without claiming no writes', async () => {
  const result = await executeTool(
    'add_expense',
    { items: [{ amount: 10, category: 'Food' }, { amount: 10 }] },
    ctx,
  );
  expect(result.success).toBe(true);
  expect(result.operationNotRun).not.toBe(true);
  expect(result.dataChanged).not.toBe(false);
  expect(result.items?.[0]?.result.output).toContain('ID: 42');
  expect(result.items?.[0]?.result.operationNotRun).not.toBe(true);
  expect(result.items?.[1]?.result.operationNotRun).toBe(true);
  expect(mockRecord).toHaveBeenCalledTimes(1);
});

test('primitive deletion children retain their proven no-write results', async () => {
  const result = await executeTool('delete_expense', { expense_id: [8080, 8081] }, ctx);
  expect(result.success).toBe(false);
  expect(result.items?.map((child) => child.input)).toEqual([8080, 8081]);
  expect(result.items?.every((child) => child.result.operationNotRun)).toBe(true);
  expectNoRequestedWrites();
});

const invalidAmountTypes: Array<{ label: string; amount: unknown }> = [
  { label: 'numeric string', amount: '12.50' },
  { label: 'boolean', amount: true },
  { label: 'null', amount: null },
  { label: 'present undefined', amount: undefined },
  { label: 'object', amount: {} },
  { label: 'array', amount: [12.5] },
  { label: 'NaN', amount: Number.NaN },
  { label: 'positive infinity', amount: Number.POSITIVE_INFINITY },
  { label: 'negative infinity', amount: Number.NEGATIVE_INFINITY },
];

for (const tool of ['add_expense', 'set_budget']) {
  test.each(invalidAmountTypes)(`${tool} rejects $label before sync or requested writes`, async ({
    amount,
  }) => {
    const result = await executeTool(tool, { amount, category: 'Food' }, ctx);
    expectNoRequestedWrites();
    expect(ensureFreshExpenses).not.toHaveBeenCalled();
    expect(mockEnsureFreshBudgets).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.operationNotRun).toBe(true);
    expect(result.dataChanged).toBe(false);
  });

  test(`${tool} validates every effective batch amount before writing a valid earlier item`, async () => {
    const result = await executeTool(
      tool,
      {
        items: [
          { amount: 10, category: 'Food' },
          { amount: '20', category: 'Travel' },
        ],
      },
      ctx,
    );
    expectNoRequestedWrites();
    expect(ensureFreshExpenses).not.toHaveBeenCalled();
    expect(mockEnsureFreshBudgets).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.operationNotRun).toBe(true);
    expect(result.dataChanged).toBe(false);
  });

  test(`${tool} validates the effective items rather than an unused root amount`, async () => {
    const result = await executeTool(
      tool,
      { amount: 'unused', items: [{ amount: 10, category: 'Food' }] },
      ctx,
    );
    expect(result.success).toBe(true);
    expect(result.operationNotRun).not.toBe(true);
    const requestedWrite = tool === 'add_expense' ? mockRecord : mockBudgetManagerSet;
    expect(requestedWrite).toHaveBeenCalledTimes(1);
  });
}

test('a setting parse rejection is confirmed not run without attempting persistence', async () => {
  const result = await executeTool(
    'update_group_setting',
    { setting: 'default_currency', value: 'unknown_currency' },
    ctx,
  );
  expectNoRequestedWrites();
  expect(result.success).toBe(false);
  expect(result.operationNotRun).toBe(true);
  expect(result.dataChanged).toBe(false);
});

test('a setting persistence failure remains unknown after the update attempt', async () => {
  mockGroups.update.mockReturnValue(null);
  const result = await executeTool(
    'update_group_setting',
    { setting: 'default_currency', value: 'USD' },
    ctx,
  );
  expect(mockGroups.update).toHaveBeenCalledTimes(1);
  expect(result.success).toBe(false);
  expect(result.operationNotRun).not.toBe(true);
  expect(result.dataChanged).not.toBe(false);
});

test.each([
  false,
  true,
  undefined,
])('an absent budget is not run while preserving preceding sync change=%s', async (changed) => {
  mockEnsureFreshBudgets.mockResolvedValue(changed);
  mockBudgetManagerDelete.mockResolvedValue({
    deleted: false,
    sheetsSynced: false,
    resolvedCategory: undefined,
  });
  const result = await executeTool('delete_budget', { category: 'Absent' }, ctx);
  expect(mockBudgetManagerDelete).toHaveBeenCalledTimes(1);
  expect(mockRecord).not.toHaveBeenCalled();
  expect(mockBudgetManagerSet).not.toHaveBeenCalled();
  expect(mockCategories.create).not.toHaveBeenCalled();
  expect(result.success).toBe(false);
  expect(result.operationNotRun).toBe(true);
  expect(result.dataChanged).toBe(changed);
});

test('a failed budget deletion attempt remains unknown', async () => {
  expectedErrors = 1;
  mockEnsureFreshBudgets.mockResolvedValue(true);
  mockBudgetManagerDelete.mockRejectedValue(new Error('delete response unavailable'));
  const result = await executeTool('delete_budget', { category: 'Food' }, ctx);
  expect(mockBudgetManagerDelete).toHaveBeenCalledTimes(1);
  expect(result.success).toBe(false);
  expect(result.operationNotRun).not.toBe(true);
  expect(result.dataChanged).toBe(true);
});
