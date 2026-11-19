/** Budget aggregate wording must not authorize a new write as if it were an expense receipt. */
import { beforeEach, expect, test } from 'bun:test';
import Big from 'big.js';
import type { Budget } from '../../database/types';
import { makeExpense } from '../../test-utils/fixtures';
import { evaluateCurrencyExpression } from '../currency/calculator';
import {
  checkFinancialResponse,
  type FinancialToolEvidence,
  monetaryInputError,
} from './financial-evidence';
import {
  ctx,
  executeTool,
  mockBudgets,
  mockExpenses,
  resetAllMocks,
} from './tool-executor.test-support';

const month = '2026-02';
const input = { month };
const userMessage = 'Запиши сумму расходов из отчёта по бюджетам.';
const categoryAmount = 1000;
const activeAmount = 100;
const totalAmount = new Big(categoryAmount).plus(activeAmount).toNumber();

function budget(category: string, amount: number): Budget {
  return {
    id: 1,
    group_id: 1,
    category,
    month,
    limit_amount: amount,
    currency: 'EUR',
    created_at: '',
    updated_at: '',
  };
}

beforeEach(() => {
  resetAllMocks();
  mockBudgets.getAllBudgetsForMonth.mockReturnValue([budget('Food', 300), budget('Rent', 0)]);
  mockExpenses.findByDateRange.mockReturnValue([
    makeExpense({
      category: 'Food',
      amount: activeAmount,
      eur_amount: activeAmount,
      currency: 'EUR',
      date: `${month}-05`,
    }),
    makeExpense({
      category: 'Rent',
      amount: categoryAmount,
      eur_amount: categoryAmount,
      currency: 'EUR',
      date: `${month}-05`,
    }),
  ]);
});

async function budgetEvidence(): Promise<FinancialToolEvidence> {
  const result = await executeTool('get_budgets', input, ctx);
  expect(result.success).toBe(true);
  expect(result.output).toContain('Rent: recorded spending: 1000.00 EUR [DISABLED]');
  expect(result.output).toContain('Total recorded spending for all listed categories: 1100.00 EUR');
  return {
    name: 'get_budgets',
    input: JSON.stringify(input),
    output: result.output ?? '',
    success: result.success,
  };
}

test.each([
  ['add_expense', categoryAmount],
  ['set_budget', totalAmount],
] as const)('a real budget aggregate cannot be copied into %s without calculate', async (name, amount) => {
  const source = await budgetEvidence();
  expect(
    monetaryInputError(
      name,
      { category: 'Transfer', amount, currency: 'EUR' },
      userMessage,
      [source],
      'EUR',
    ),
  ).not.toBeNull();
});

test('the complete budget report remains an authoritative display source', async () => {
  const source = await budgetEvidence();
  expect(
    checkFinancialResponse(source.output, [source], 'Покажи бюджеты за февраль.'),
  ).toMatchObject({ approved: true, ambiguous: false });
});

test('a successful calculation grounded in budget aggregates may authorize the derived amount', async () => {
  const source = await budgetEvidence();
  const expression = `${categoryAmount} EUR + ${activeAmount} EUR`;
  const calculated = evaluateCurrencyExpression(expression, 'EUR');
  expect(calculated?.value.eq(totalAmount)).toBe(true);
  const result: FinancialToolEvidence = {
    name: 'calculate',
    input: JSON.stringify({ expression, target_currency: 'EUR' }),
    output: `${calculated?.value.toString()} EUR`,
    success: true,
  };
  expect(
    monetaryInputError(
      'add_expense',
      { category: 'Transfer', amount: totalAmount, currency: 'EUR' },
      userMessage,
      [source, result],
      'EUR',
    ),
  ).toBeNull();
});

test('an actual expense receipt and an individual budget limit retain copied-value authority', async () => {
  const source = await budgetEvidence();
  const receipt: FinancialToolEvidence = {
    name: 'add_expense',
    input: JSON.stringify({ category: 'Rent', amount: categoryAmount, currency: 'EUR' }),
    output: `Expense added: ${categoryAmount}.00 EUR in Rent on ${month}-05. ID: 701`,
    success: true,
  };
  expect(
    monetaryInputError(
      'add_expense',
      { category: 'Transfer', amount: categoryAmount, currency: 'EUR' },
      'Скопируй сумму сохранённой записи.',
      [receipt],
      'EUR',
    ),
  ).toBeNull();
  expect(
    monetaryInputError(
      'set_budget',
      { category: 'Transfer', amount: 300, currency: 'EUR' },
      'Скопируй лимит бюджета Food.',
      [source],
      'EUR',
    ),
  ).toBeNull();
});
