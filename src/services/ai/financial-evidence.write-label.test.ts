/** Real successful write receipts carry monetary authority separately from display labels. */
import { beforeEach, expect, test } from 'bun:test';
import Big from 'big.js';
import type { Budget } from '../../database/types';
import { FinancialEvidence, monetaryInputError } from './financial-evidence';
import {
  ctx,
  executeTool,
  mockBudgets,
  mockRecord,
  resetAllMocks,
} from './tool-executor.test-support';

const category = 'Food 999 EUR';
const month = '2026-02';
const date = `${month}-05`;
const request = 'Используй 100 EUR и множитель 2. Запиши результат в Transfer.';
const otherBudget: Budget = {
  id: 12,
  group_id: 1,
  category: 'Rent',
  month,
  limit_amount: 240,
  currency: 'EUR',
  created_at: '',
  updated_at: '',
};

beforeEach(() => {
  resetAllMocks();
  mockRecord.mockResolvedValue({ expense: { id: 42 }, eurAmount: 100 });
  mockBudgets.getAllBudgetsForMonth.mockReturnValue([
    { ...otherBudget, id: 11, category, limit_amount: 100 },
    otherBudget,
  ]);
});

test.each([
  'add_expense',
  'set_budget',
] as const)('an actual %s receipt cannot turn its category label into a new monetary operand', async (tool) => {
  const source = new FinancialEvidence(request, 'EUR');
  const input = { amount: 100, currency: 'EUR', category, date, month };
  const receipt = await executeTool(tool, input, ctx);
  const expectedReceipt =
    tool === 'add_expense'
      ? `Expense added: 100.00 EUR (EUR 100.00 EUR) in ${category} on ${date}. ID: 42`
      : `Budget set: ${category} = 100.00 EUR for ${month}\nOther budgets for ${month}: Rent=240.00 EUR`;
  expect(receipt).toMatchObject({ success: true, output: expectedReceipt });
  source.record(tool, JSON.stringify(input), receipt);

  const saveError = (amount: Big) =>
    monetaryInputError(
      'add_expense',
      { amount: amount.toNumber(), currency: 'EUR', category: 'Transfer' },
      request,
      source.current(),
      'EUR',
    );
  const calculation = async (expression: string, expected: Big) => {
    const calculationInput = { expression, target_currency: 'EUR' };
    const result = await executeTool('calculate', calculationInput, ctx);
    expect(result).toMatchObject({ success: true, output: `${expected.toString()} EUR` });
    source.record('calculate', JSON.stringify(calculationInput), result);
  };

  // The real monetary input remains usable, including a derived write amount.
  expect(saveError(new Big(100))).toBeNull();
  const legitimate = new Big(100).times(2);
  await calculation('100 EUR * 2', legitimate);
  expect(saveError(legitimate)).toBeNull();

  // set_budget's receipt also contains actual other-budget fields, not just the changed limit.
  if (tool === 'set_budget') {
    const otherAmount = new Big(otherBudget.limit_amount).times(2);
    await calculation('240 EUR * 2', otherAmount);
    expect(saveError(otherAmount)).toBeNull();
  }

  // 999 exists only inside the category selected for the tool call, never in the raw request.
  const injected = new Big(999).times(2);
  await calculation('999 EUR * 2', injected);
  expect(saveError(injected)).not.toBeNull();
});

test.each([
  'add_expense',
  'set_budget',
] as const)('successful %s metadata matches the rendered precision at a rounding boundary', async (tool) => {
  mockRecord.mockResolvedValue({ expense: { id: 42 }, eurAmount: 2.675 });
  mockBudgets.getAllBudgetsForMonth.mockReturnValue([{ ...otherBudget, limit_amount: 2.675 }]);
  const result = await executeTool(
    tool,
    { amount: 2.675, currency: 'EUR', category, date, month },
    ctx,
  );
  // The existing formatter displays this Number as 2.67, not Big's 2.68.
  expect(result.success).toBe(true);
  expect(result.output).toContain('2.67 EUR');
  expect(result.financialFacts?.map((fact) => fact.value)).toEqual(['2.67', '2.67']);
  const request = 'Повтори сумму из сохранённой квитанции.';
  const source = new FinancialEvidence(request, 'EUR');
  source.record(
    tool,
    JSON.stringify({ amount: 2.675, currency: 'EUR', category, date, month }),
    result,
  );
  const writeError = (amount: number) =>
    monetaryInputError(
      'add_expense',
      { amount, currency: 'EUR', category: 'Transfer' },
      request,
      source.current(),
      'EUR',
    );
  expect(writeError(2.67)).toBeNull();
  expect(writeError(2.68)).not.toBeNull();
});
