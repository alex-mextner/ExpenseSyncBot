/** Ordinary user flows exercise the real agent, financial guard and Telegram writer together. */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import type { Bot } from 'gramio';
import {
  database,
  ExpenseBotAgent,
  makeCtx,
  makeMockBot,
  makeTextResult,
  mockAiStreamRound,
  mockExecuteTool,
  mockGetBackoffDelay,
  mockIsRetryableError,
  mockToolCallRound,
  resetAgentMocks,
} from './agent-test-harness';
import type { ToolResult } from './types';

const { formatExchangeRatesForAI } = await import('../currency/converter');
const { executeGetExpenses } = await import('./tool-executor/expenses-report');

beforeEach(() => {
  resetAgentMocks();
  mockAiStreamRound.mockReset();
  setSystemTime(new Date('2026-11-15T12:00:00Z'));
  database.exec('DELETE FROM expenses WHERE group_id = 1');
  database.exec('DELETE FROM categories WHERE group_id = 1');
  database.exec("UPDATE groups SET default_currency = 'RSD' WHERE id = 1");
  database.exec('INSERT OR IGNORE INTO users (id, telegram_id, group_id) VALUES (10, 99010, 1)');
});
afterEach(() => setSystemTime());

function repeatAnswer(answer: string | (() => string)): void {
  mockAiStreamRound.mockImplementation(async (_options, callbacks) => {
    const text = typeof answer === 'string' ? answer : answer();
    callbacks.onTextDelta?.(text);
    return makeTextResult(text);
  });
}

async function ask(userMessage: string) {
  const bot = makeMockBot();
  const answer = await new ExpenseBotAgent('key', makeCtx({ isMention: true })).run(
    userMessage,
    [],
    bot as unknown as Bot,
  );
  const visible = [...bot.api.sendMessage.mock.calls, ...bot.api.editMessageText.mock.calls]
    .map((args) => (args as unknown as [{ text: string }])[0].text)
    .join('\n');
  return { answer, visible };
}

describe('ordinary conversational replies', () => {
  test('numbered help reaches the user without a financial repair round', async () => {
    const help = '1. Открой меню.\n2. Выбери команду /budget.\n3. Выбери категорию.';
    repeatAnswer(help);

    const result = await ask('Как пользоваться меню бота?');

    expect(result.answer).toBe(help);
    expect(result.visible).toContain('Открой меню');
    expect(result.visible).toContain('/budget');
    expect(mockAiStreamRound).toHaveBeenCalledTimes(1);
    expect(mockExecuteTool).not.toHaveBeenCalled();
  });

  test('a clearly marked input example is not presented as a real financial claim', async () => {
    const help = 'Пример сообщения: «100 RSD еда». Затем подтверди категорию.';
    repeatAnswer(help);

    const result = await ask('Покажи пример, как записать расход.');

    expect(result.answer).toBe(help);
    expect(result.visible).toContain('100 RSD еда');
    expect(mockAiStreamRound).toHaveBeenCalledTimes(1);
    expect(mockExecuteTool).not.toHaveBeenCalled();
  });

  test('currency clarification can echo the amount from the current user request without writing', async () => {
    const clarification = 'Уточни: 1900 RSD или EUR?';
    repeatAnswer(clarification);

    const result = await ask('Запиши доставку 1900.');

    expect(result.answer).toBe(clarification);
    expect(result.visible).toContain(clarification);
    expect(mockAiStreamRound).toHaveBeenCalledTimes(1);
    expect(mockExecuteTool).not.toHaveBeenCalled();
  });

  test('a common farewell does not become a calculation failure', async () => {
    repeatAnswer('Всего доброго!');

    const result = await ask('Спасибо, пока!');

    expect(result.answer).toBe('Всего доброго!');
    expect(result.visible).toContain('Всего доброго!');
    expect(mockAiStreamRound).toHaveBeenCalledTimes(1);
    expect(mockExecuteTool).not.toHaveBeenCalled();
  });
});

describe('read results survive the public agent delivery path', () => {
  test('data-only bank transactions retain their records in the delivered source result', async () => {
    // Exact executeGetBankTransactions response shape: data array, no output or summary.
    const bankResult: ToolResult = {
      success: true,
      data: [
        {
          id: 7301,
          date: '2026-11-15',
          amount: -1900,
          currency: 'RSD',
          merchant: 'Delivery Kitchen',
          category_suggestion: null,
          status: 'confirmed',
          sign_type: 'debit',
        },
        {
          id: 7302,
          date: '2026-11-14',
          amount: -500,
          currency: 'RSD',
          merchant: 'City Taxi',
          category_suggestion: null,
          status: 'pending',
          sign_type: 'debit',
        },
      ],
    };
    mockExecuteTool.mockResolvedValue(bankResult);
    mockToolCallRound('get_bank_transactions', '{"period":"current_month","bank_name":"all"}');
    repeatAnswer('Delivery Kitchen: -1900 RSD. City Taxi: -500 RSD.');

    const result = await ask('Покажи банковские операции за месяц с датами и ID.');

    for (const fact of [
      '7301',
      '7302',
      '2026-11-15',
      '2026-11-14',
      'Delivery Kitchen',
      'City Taxi',
      '-1900',
      '-500',
      'RSD',
    ]) {
      expect(result.answer).toContain(fact);
      expect(result.visible).toContain(fact);
    }
  });

  test('the exchange-rate tool is a recognized source for its own rate table', async () => {
    // The actual rate formatter is deterministic here and reads its existing local rate table.
    const output = formatExchangeRatesForAI();
    const rsdLine = output.split('\n').find((line) => line.startsWith('- 1 RSD = €'));
    if (!rsdLine) throw new Error('The real rate tool must include RSD');
    mockExecuteTool.mockResolvedValue({ success: true, output } satisfies ToolResult);
    mockToolCallRound('get_exchange_rates');
    repeatAnswer(output);

    const result = await ask('Покажи курсы валют, включая динары.');

    expect(result.answer).toContain(rsdLine.slice(2));
    expect(result.visible).toContain(rsdLine.slice(2));
    expect(result.answer).not.toContain('Не получилось подтвердить расчёты');
  });

  test('an expense-page fallback keeps the requested rows, their IDs and full-set scope', async () => {
    const delivery = database.expenses.create({
      group_id: 1,
      user_id: 10,
      date: '2026-11-15',
      category: 'Доставка',
      comment: 'Доставка еды',
      amount: 1900,
      currency: 'RSD',
      eur_amount: 16.15,
    });
    const taxi = database.expenses.create({
      group_id: 1,
      user_id: 10,
      date: '2026-11-14',
      category: 'Такси',
      comment: 'Поездка домой',
      amount: 500,
      currency: 'RSD',
      eur_amount: 4.25,
    });
    const groceries = database.expenses.create({
      group_id: 1,
      user_id: 10,
      date: '2026-11-13',
      category: 'Продукты',
      comment: 'Магазин',
      amount: 350,
      currency: 'RSD',
      eur_amount: 2.98,
    });
    const input = { period: 'current_month', page: 1, page_size: 2, currency: 'RSD' };
    const pageResult = await executeGetExpenses(input, makeCtx());
    if (!pageResult.success || !pageResult.output)
      throw new Error('Expense fixture must produce a page');
    mockExecuteTool.mockResolvedValue(pageResult);
    mockToolCallRound('get_expenses', JSON.stringify(input));
    repeatAnswer('Доставка: 1900 RSD. Такси: 500 RSD.');

    const result = await ask('Покажи первую страницу расходов за месяц с ID, датой и суммой.');

    for (const row of [
      `[id:${delivery.id}] 2026-11-15 | Доставка | 1900.00 RSD`,
      `[id:${taxi.id}] 2026-11-14 | Такси | 500.00 RSD`,
    ]) {
      expect(result.answer).toContain(row);
      expect(result.visible).toContain(row);
    }
    expect(result.answer).toMatch(/Showing 1[–-]2 of 3 expenses/);
    expect(result.answer).toContain('Total for all 3 expenses: 2750.00 RSD');
    expect(result.answer).toContain('More pages:');
    expect(result.answer).not.toContain(`[id:${groceries.id}]`);
  });
});

function installRecordedWrites(): string[] {
  const receipts: string[] = [];
  mockExecuteTool.mockImplementation(async (name, input): Promise<ToolResult> => {
    if (input === null || typeof input !== 'object') throw new Error('Expected parsed tool input');
    if (name === 'manage_category') {
      if (
        !('action' in input) ||
        input.action !== 'create' ||
        !('name' in input) ||
        typeof input.name !== 'string'
      ) {
        throw new Error('Expected category creation');
      }
      const category = database.categories.create({ group_id: 1, name: input.name });
      return { success: true, output: `Category "${category.name}" created.` };
    }
    if (
      name !== 'add_expense' ||
      !('amount' in input) ||
      input.amount !== 1900 ||
      !('category' in input) ||
      input.category !== 'Доставка'
    ) {
      throw new Error('Unexpected recorded write');
    }
    if ('currency' in input && input.currency !== 'RSD') throw new Error('Unexpected currency');
    if ('date' in input && input.date !== '2026-11-15') throw new Error('Unexpected date');
    if (!('comment' in input) || input.comment !== 'Доставка еда')
      throw new Error('Unexpected comment');
    const expense = database.expenses.create({
      group_id: 1,
      user_id: 10,
      date: '2026-11-15',
      category: 'Доставка',
      comment: 'Доставка еда',
      amount: 1900,
      currency: 'RSD',
      eur_amount: 16.15,
    });
    const receipt = `Expense added: 1900.00 RSD (EUR 16.15 EUR) in Доставка on 2026-11-15. ID: ${expense.id}`;
    receipts.push(receipt);
    return { success: true, output: receipt };
  });
  mockIsRetryableError.mockReturnValue(true);
  mockGetBackoffDelay.mockReturnValue(0);
  return receipts;
}

function queueProvider503(): void {
  mockAiStreamRound.mockImplementationOnce(async () => {
    throw Object.assign(new Error('Provider temporarily unavailable'), { status: 503 });
  });
}

const explicitExpense = {
  amount: 1900,
  currency: 'RSD',
  category: 'Доставка',
  date: '2026-11-15',
  comment: 'Доставка еда',
};

describe('recovering ordinary multi-step work after a provider failure', () => {
  test('a completed category creation does not block a distinct expense after a 503', async () => {
    const receipts = installRecordedWrites();
    mockToolCallRound('manage_category', '{"action":"create","name":"Доставка"}');
    queueProvider503();
    mockToolCallRound('add_expense', JSON.stringify(explicitExpense));
    repeatAnswer(() => receipts.at(-1) ?? 'Категория готова, запись ещё не сохранена.');

    const result = await ask('Создай категорию Доставка и запиши Доставка еда 1900 RSD.');

    expect(database.categories.findByName(1, 'Доставка')).not.toBeNull();
    const saved = database.expenses.findByGroupId(1);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject(explicitExpense);
    expect(result.answer).toContain(`ID: ${saved[0]?.id}`);
    expect(result.visible).toContain('1900.00 RSD');
  });

  test.each([
    ['identical input', explicitExpense],
    ['omitted currency and date', { amount: 1900, category: 'Доставка', comment: 'Доставка еда' }],
  ])('a completed expense is not inserted again after a 503: %s', async (_label, firstInput) => {
    database.categories.create({ group_id: 1, name: 'Доставка' });
    const receipts = installRecordedWrites();
    mockToolCallRound('add_expense', JSON.stringify(firstInput));
    queueProvider503();
    mockToolCallRound('add_expense', JSON.stringify(explicitExpense));
    repeatAnswer(() => receipts.join('\n'));

    const result = await ask('Запиши Доставка еда 1900.');

    const saved = database.expenses.findByGroupId(1);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject(explicitExpense);
    expect(result.answer).toContain(`ID: ${saved[0]?.id}`);
    expect(result.visible).toContain('1900.00 RSD');
    expect(receipts).toHaveLength(1);
  });
});
