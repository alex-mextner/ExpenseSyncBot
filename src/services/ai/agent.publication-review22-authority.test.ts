/** Retained receipts lose current-value authority; a table must still have evidence at dispatch. */
import { beforeEach, expect, test } from 'bun:test';
import {
  ExpenseBotAgent,
  logMock,
  makeCtx,
  mockExecuteTool,
  resetAgentMocks,
} from './agent-test-harness';
import { FinancialEvidence } from './financial-evidence';
import type { ToolResult } from './types';

interface PublicationState {
  financialEvidence: FinancialEvidence;
  financialRevision: string;
  readFinancialRevision: () => string;
  financialPublicationGuard(): () => boolean;
  runTool(
    name: string,
    input: { title: string; markdown: string },
    currency: string,
    readOnly: boolean,
    cacheKey: string,
  ): Promise<ToolResult>;
}
beforeEach(() => {
  resetAgentMocks();
  logMock.error.mockClear();
  logMock.warn.mockClear();
});

test('a budget candidate cancels after a wait while its historical receipt survives', async () => {
  const receipt = 'Budget set: Food 100.00 EUR for 2026-11';
  const evidence = new FinancialEvidence('Установи бюджет Food 100 EUR за 2026-11.', 'EUR');
  evidence.record(
    'set_budget',
    JSON.stringify({ category: 'Food', amount: 100, currency: 'EUR', month: '2026-11' }),
    {
      success: true,
      output: receipt,
      dataChanged: true,
      financialFacts: [
        {
          value: '100',
          currency: 'EUR',
          role: 'limit',
          categories: ['Food'],
          periods: ['2026-11'],
          row: receipt,
        },
      ],
    },
  );
  const agent = new ExpenseBotAgent('synthetic-key', makeCtx());
  const state = agent as unknown as PublicationState;
  let revision = 'before';
  state.financialEvidence = evidence;
  state.financialRevision = revision;
  state.readFinancialRevision = () => revision;
  const ordinaryGuard = state.financialPublicationGuard();
  const durable = evidence.operationFallback();
  expect(ordinaryGuard()).toBe(true);
  await Promise.resolve();
  revision = 'after';
  expect(ordinaryGuard()).toBe(false);
  expect(evidence.operationFallback().text).toContain(receipt);
  expect(durable.isCurrent()).toBe(true);
  expect(logMock.error).not.toHaveBeenCalled();
  expect(logMock.warn).not.toHaveBeenCalled();
});

test.each([
  false,
  true,
])('table dispatch captures a fully validated source: revision changed=%s', async (changed) => {
  const evidence = new FinancialEvidence('Покажи таблицу расходов.', 'EUR');
  const row = '[id:42] 2026-11-15 | Food | 10.00 EUR | Lunch';
  evidence.record('get_expenses', '{}', {
    success: true,
    output: row,
    dataChanged: false,
    financialFacts: [
      {
        value: '10',
        currency: 'EUR',
        role: 'record',
        categories: ['Food'],
        periods: ['2026-11'],
        row,
        recordId: 42,
        recordDate: '2026-11-15',
      },
    ],
  });
  const agent = new ExpenseBotAgent('synthetic-key', makeCtx());
  const state = agent as unknown as PublicationState;
  state.financialEvidence = evidence;
  state.financialRevision = 'before';
  state.readFinancialRevision = () => (changed ? 'after' : 'before');
  let captured: (() => boolean) | undefined;
  mockExecuteTool.mockImplementation(async (name, input, context) => {
    expect(name).toBe('render_table');
    expect(input).toMatchObject({ title: 'Expenses' });
    if (
      context &&
      typeof context === 'object' &&
      'tablePublicationGuard' in context &&
      typeof context.tablePublicationGuard === 'function'
    ) {
      const guard = context.tablePublicationGuard;
      captured = () => guard() === true;
    }
    return { success: true, output: 'Synthetic delivery acknowledged', dataChanged: false };
  });
  await state.runTool(
    'render_table',
    { title: 'Expenses', markdown: '| ID | Amount EUR |\n|---|---|\n| 42 | 10.00 |' },
    'EUR',
    false,
    'synthetic-table',
  );
  expect(typeof captured).toBe('function');
  expect(captured?.()).toBe(!changed);
  expect(logMock.error).not.toHaveBeenCalled();
  expect(logMock.warn).not.toHaveBeenCalled();
});
