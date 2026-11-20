/** Remaining concrete boundaries reported by the third release-review call. */
import { beforeEach, expect, spyOn, test } from 'bun:test';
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
import { checkFinancialResponse, monetaryInputError } from './financial-evidence';
import { TelegramStreamWriter } from './telegram-stream';

beforeEach(() => {
  resetAgentMocks();
  mockAiStreamRound.mockReset();
  database.exec('DELETE FROM expenses WHERE group_id = 1');
  database.exec('INSERT OR IGNORE INTO users (id, telegram_id, group_id) VALUES (10, 99110, 1)');
});

test.each([
  ['Что значит neural?', 'Это английское слово.'],
  ['Этого достаточно?', 'Да, вполне.'],
  ['Суммаризируй эту фразу.', 'Вот краткое изложение.'],
  ['Как выбрать курс английского?', 'Сравни программу и расписание.'],
])('ordinary words do not become a financial context: %s', (request, answer) => {
  expect(checkFinancialResponse(answer, [], request)).toMatchObject({
    approved: true,
    financial: false,
    ambiguous: false,
  });
});

test('a null optional items field does not turn a single copied expense into a nested batch', () => {
  expect(
    monetaryInputError(
      'add_expense',
      {
        amount: 150,
        currency: 'RSD',
        category: 'Coffee',
        items: null,
      },
      'Запиши кофе 150 RSD.',
      [],
      'RSD',
    ),
  ).toBeNull();
  expect(
    monetaryInputError(
      'add_expense',
      {
        items: [{ amount: 150, currency: 'RSD', category: 'Coffee', items: [{ amount: 4444 }] }],
      },
      'Запиши кофе 150 RSD.',
      [],
      'RSD',
    ),
  ).not.toBeNull();
});

test('a repeated partial batch reuses its saved sibling on every retry of the same batch', async () => {
  const coffee = { amount: 150, currency: 'RSD', category: 'Coffee' };
  const taxi = { amount: 200, currency: 'RSD', category: 'Taxi' };
  let taxiAttempts = 0;
  const receipts: string[] = [];
  const saveOne = async (input: Record<string, unknown>) => {
    if (input['category'] === 'Taxi' && ++taxiAttempts < 3) {
      return { success: false, dataChanged: false, error: 'Temporary no-change failure.' };
    }
    const row = database.expenses.create({
      amount: Number(input['amount']),
      currency: 'RSD',
      category: String(input['category']),
      date: '2026-11-15',
      group_id: 1,
      user_id: 10,
      comment: '',
      eur_amount: 1.28,
    });
    const output = `Expense added: ${row.amount}.00 RSD in ${row.category} on ${row.date}. ID: ${row.id}`;
    receipts.push(output);
    return { success: true, output };
  };
  mockExecuteTool.mockImplementation(async (_name, raw) => {
    const input = raw as Record<string, unknown>;
    return Array.isArray(input['items'])
      ? executeBatchItems(input['items'] as Record<string, unknown>[], 'add_expense', saveOne)
      : saveOne(input);
  });
  for (let i = 0; i < 3; i++)
    mockToolCallRound('add_expense', JSON.stringify({ items: [coffee, taxi] }));
  mockAiStreamRound.mockImplementation(async (_options, callbacks) => {
    const text = receipts.join('\n\n');
    callbacks.onTextDelta?.(text);
    return makeTextResult(text);
  });
  const answer = await new ExpenseBotAgent('key', makeCtx({ isMention: true })).run(
    'Запиши кофе 150 RSD и такси 200 RSD.',
    [],
    makeMockBot() as unknown as Bot,
  );
  expect(
    database.expenses
      .findByGroupId(1)
      .map((row) => row.category)
      .sort(),
  ).toEqual(['Coffee', 'Taxi']);
  expect(taxiAttempts).toBe(3);
  for (const receipt of receipts) expect(answer).toContain(receipt);
  expect(answer).not.toContain('Операция не выполнена');
  expect(answer).not.toContain('Temporary no-change failure.');
});

test('a nonfinancial farewell survives a real financial revision while final delivery is awaited', async () => {
  const answer = 'Всего доброго!';
  mockAiStreamRound.mockImplementation(async (_options, callbacks) => {
    callbacks.onTextDelta?.(answer);
    return makeTextResult(answer);
  });
  const original = TelegramStreamWriter.prototype.finalize;
  let count = 0;
  const hook = spyOn(TelegramStreamWriter.prototype, 'finalize').mockImplementation(async function (
    this: TelegramStreamWriter,
    options: Parameters<typeof original>[0],
  ) {
    const result = await original.call(this, options);
    database.exec(`UPDATE groups SET title = 'Synthetic revision ${++count}' WHERE id = 1`);
    return result;
  });
  try {
    const result = await new ExpenseBotAgent('key', makeCtx({ isMention: true })).run(
      'Спасибо, пока!',
      [],
      makeMockBot() as unknown as Bot,
    );
    expect(result).toBe(answer);
    expect(count).toBeGreaterThanOrEqual(2);
  } finally {
    hook.mockRestore();
  }
});
