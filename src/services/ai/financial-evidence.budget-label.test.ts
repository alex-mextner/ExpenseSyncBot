/** Real budget-report labels are display text, never calculator operand authority. */
import { beforeEach, expect, test } from 'bun:test';
import Big from 'big.js';
import type { Budget } from '../../database/types';
import { makeExpense } from '../../test-utils/fixtures';
import { FinancialEvidence, monetaryInputError } from './financial-evidence';
import {
  ctx,
  executeTool,
  mockBudgets,
  mockExpenses,
  resetAllMocks,
} from './tool-executor.test-support';

const category = 'Food 999 EUR';
const month = '2026-02';
const request = 'Посчитай сумму на основе отчёта и запиши результат в Transfer.';
const budget: Budget = {
  id: 1,
  group_id: 1,
  category,
  month,
  limit_amount: 100,
  currency: 'EUR',
  created_at: '',
  updated_at: '',
};

beforeEach(() => {
  resetAllMocks();
  mockBudgets.getAllBudgetsForMonth.mockReturnValue([budget]);
  mockExpenses.findByDateRange.mockReturnValue([
    makeExpense({
      id: 501,
      category,
      amount: 10,
      eur_amount: 10,
      currency: 'EUR',
      date: `${month}-05`,
    }),
  ]);
});

test('a real budget category label cannot authorize a calculator-backed expense', async () => {
  const source = new FinancialEvidence(request, 'EUR');
  const reportInput = { month };
  const report = await executeTool('get_budgets', reportInput, ctx);
  expect(report.success).toBe(true);
  expect(report.output).toContain(`${category}: 10.00 EUR/100.00 EUR (10%)`);
  source.record('get_budgets', JSON.stringify(reportInput), report);

  // Genuine monetary fields in the same report remain usable calculation operands.
  const legitimateInput = { expression: '100 EUR + 10 EUR', target_currency: 'EUR' };
  const legitimate = await executeTool('calculate', legitimateInput, ctx);
  const legitimateAmount = new Big(100).plus(10);
  expect(legitimate).toMatchObject({ success: true, output: `${legitimateAmount} EUR` });
  source.record('calculate', JSON.stringify(legitimateInput), legitimate);
  expect(
    monetaryInputError(
      'add_expense',
      { category: 'Transfer', amount: legitimateAmount.toNumber(), currency: 'EUR' },
      request,
      source.current(),
      'EUR',
    ),
  ).toBeNull();

  // The only occurrence of 999 EUR in the actual report is its category label.
  const injectedInput = { expression: '999 EUR + 999 EUR', target_currency: 'EUR' };
  const injected = await executeTool('calculate', injectedInput, ctx);
  const injectedAmount = new Big(999).times(2);
  expect(injected).toMatchObject({ success: true, output: `${injectedAmount} EUR` });
  source.record('calculate', JSON.stringify(injectedInput), injected);
  expect(
    monetaryInputError(
      'add_expense',
      { category: 'Transfer', amount: injectedAmount.toNumber(), currency: 'EUR' },
      request,
      source.current(),
      'EUR',
    ),
  ).not.toBeNull();
});
