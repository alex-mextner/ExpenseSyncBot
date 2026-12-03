/** Currency normalization preserves recovery occurrence identity without global deduplication. */
import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import type { Bot } from 'gramio';
import {
  database,
  ExpenseBotAgent,
  makeCtx,
  makeMockBot,
  makeTextResult,
  mockAiStreamRound,
  mockExecuteTool,
  mockToolCallRound,
  resetAgentMocks,
} from './agent-test-harness';
import { executeBatchItems } from './batch';
import type { ToolResult } from './types';

beforeEach(() => {
  resetAgentMocks();
  mockAiStreamRound.mockReset();
  mockExecuteTool.mockReset();
  setSystemTime(new Date(2026, 10, 19, 12));
  database.exec('DELETE FROM expenses WHERE group_id = 1');
  database.exec('INSERT OR IGNORE INTO users (id, telegram_id, group_id) VALUES (10, 99110, 1)');
  database.exec("UPDATE groups SET default_currency = 'USD' WHERE id = 1");
});
afterEach(() => setSystemTime());

type CurrencyRecoveryShape =
  | 'same-partial-batch'
  | 'saved-leaf-after-partial'
  | 'distinct-identical-purchases'
  | 'identical-slots-in-partial-batch';

interface CurrencyExpenseFixture {
  amount: number;
  currency: string;
  category: string;
}

function queueCurrencyRecovery(
  shape: CurrencyRecoveryShape,
  food: CurrencyExpenseFixture,
  taxi: CurrencyExpenseFixture,
): void {
  const canonicalFood = { ...food, currency: 'USD' };
  const canonicalTaxi = { ...taxi, currency: 'USD' };
  const distinct = shape === 'distinct-identical-purchases';
  const duplicateSlots = shape === 'identical-slots-in-partial-batch';
  const savedLeaf = shape === 'saved-leaf-after-partial';
  if (distinct) {
    mockToolCallRound('add_expense', JSON.stringify(food));
    mockToolCallRound('add_expense', JSON.stringify(canonicalFood));
  } else {
    mockToolCallRound(
      'add_expense',
      JSON.stringify({
        items: duplicateSlots ? [food, canonicalFood, taxi] : [food, taxi],
      }),
    );
    mockToolCallRound(
      'add_expense',
      JSON.stringify(
        savedLeaf
          ? canonicalFood
          : {
              items: duplicateSlots
                ? [canonicalFood, canonicalFood, canonicalTaxi]
                : [canonicalFood, canonicalTaxi],
            },
      ),
    );
  }
}

test.each([
  'same-partial-batch',
  'saved-leaf-after-partial',
  'distinct-identical-purchases',
  'identical-slots-in-partial-batch',
] as const)('canonical expense currency retains actual occurrences: %s', async (shape) => {
  const food = { amount: 20, currency: 'usd', category: 'Food' };
  const taxi = { amount: 10, currency: 'usd', category: 'Taxi' };
  const distinct = shape === 'distinct-identical-purchases';
  const duplicateSlots = shape === 'identical-slots-in-partial-batch';
  const savedLeaf = shape === 'saved-leaf-after-partial';
  let taxiAttempts = 0;
  let foodAttempts = 0;
  const receipts: string[] = [];
  const saveOne = async (input: Record<string, unknown>): Promise<ToolResult> => {
    if (input['category'] === 'Taxi' && ++taxiAttempts === 1) {
      return {
        success: false,
        operationNotRun: true,
        dataChanged: false,
        error: 'Synthetic no-change refusal.',
      };
    }
    if (input['category'] === 'Food') foodAttempts++;
    // The real executor/recorder normalization is independently covered in expense-currency.test.
    const currency = String(input['currency'] || 'USD')
      .trim()
      .toUpperCase();
    if (currency !== 'USD') throw new Error('Unexpected fixture currency');
    const amount = Number(input['amount']);
    const row = database.expenses.create({
      group_id: 1,
      user_id: 10,
      date: '2026-11-19',
      category: String(input['category']),
      amount,
      currency,
      eur_amount: Math.round(amount * 0.93 * 100) / 100,
      comment: '',
    });
    const output = `Expense added: ${row.amount.toFixed(2)} USD in ${row.category} on ${row.date}. ID: ${row.id}`;
    receipts.push(output);
    return {
      success: true,
      output,
      financialFacts: [
        {
          value: amount.toFixed(2),
          currency,
          role: 'record',
          categories: [row.category],
          periods: ['2026-11'],
          row: output,
          recordId: row.id,
          recordDate: row.date,
        },
      ],
    };
  };
  mockExecuteTool.mockImplementation(async (name, raw) => {
    if (name !== 'add_expense') throw new Error('Unexpected fixture tool');
    const input = raw as Record<string, unknown>;
    return Array.isArray(input['items'])
      ? executeBatchItems(input['items'] as Record<string, unknown>[], name, saveOne)
      : saveOne(input);
  });
  queueCurrencyRecovery(shape, food, taxi);
  mockAiStreamRound.mockImplementation(async (_options, callbacks) => {
    const text = receipts.join('\n\n');
    callbacks.onTextDelta?.(text);
    return makeTextResult(text);
  });
  const answer = await new ExpenseBotAgent('synthetic-key', makeCtx({ isMention: true })).run(
    distinct
      ? 'Запиши два отдельных расхода Food по 20 USD.'
      : duplicateSlots
        ? 'Запиши два отдельных расхода Food по 20 USD и Taxi 10 USD.'
        : 'Запиши Food 20 USD и Taxi 10 USD.',
    [],
    makeMockBot() as unknown as Bot,
  );
  const rows = database.expenses.findByGroupId(1, -1);
  const expectedFood = distinct || duplicateSlots ? 2 : 1;
  const expectedTaxi = distinct || savedLeaf ? 0 : 1;
  expect(foodAttempts).toBe(expectedFood);
  expect(taxiAttempts).toBe(distinct ? 0 : savedLeaf ? 1 : 2);
  expect(rows.filter((row) => row.category === 'Food')).toHaveLength(expectedFood);
  expect(rows.filter((row) => row.category === 'Taxi')).toHaveLength(expectedTaxi);
  expect(rows.map((row) => row.currency)).toEqual(Array(expectedFood + expectedTaxi).fill('USD'));
  for (const receipt of receipts) expect(answer).toContain(receipt);
  if (savedLeaf) expect(answer).toContain('Synthetic no-change refusal.');
  else expect(answer).not.toContain('Synthetic no-change refusal.');
});
