/** Financial regressions: native money stays exact and unsupported claims never reach Telegram. */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import type { Bot } from 'gramio';
import {
  database,
  ExpenseBotAgent,
  logMock,
  makeCtx,
  makeMockBot,
  makeTextResult,
  makeToolCallResult,
  mockAiStreamRound,
  mockExecuteTool,
  mockGetBackoffDelay,
  mockIsRetryableError,
  mockStreamReturn,
  mockToolCallRound,
  mockToolCallsRound,
  resetAgentMocks,
} from './agent-test-harness';

const { checkFinancialResponse } = await import('./financial-evidence');
const { sumExpensesInCurrency, expenseAmountInCurrency } = await import('../currency/totals');
const { computeExpenseStats } = await import('./stats');
const { executeGetBudgets } = await import('./tool-executor/budgets-report');
const { spendingAnalytics } = await import('../analytics/spending-analytics');
const { formatBudgetProgress } = await import('../../bot/commands/budget-view');

const RECEIPT = 'Expense added: 1900.00 RSD (EUR 16.15 EUR) in Доставка on 2026-11-15. ID: 4242';
const BUDGET =
  'Budgets for 2026-11 (day 15/30):\nДоставка: 1900.00 RSD/3000.00 RSD (63%) [OK] | remaining: 1100.00 RSD | burn: 126.67 RSD/day, projected: 1900.00 RSD, runway: 9d';
const NATIVE = {
  amount: 1900,
  currency: 'RSD' as const,
  eur_amount: 16.15,
  category: 'Доставка',
  comment: 'Доставка еда',
  date: '2026-11-15',
};

beforeEach(() => {
  resetAgentMocks();
  logMock.error.mockClear();
  mockAiStreamRound.mockReset();
  mockExecuteTool.mockReset();
  setSystemTime(new Date('2026-11-15T12:00:00Z'));
});
afterEach(() => setSystemTime());

describe('native budget arithmetic', () => {
  beforeEach(() => {
    database.exec('DELETE FROM expenses WHERE group_id = 1');
    database.exec('DELETE FROM budgets WHERE group_id = 1');
    database.exec("UPDATE groups SET default_currency = 'RSD' WHERE id = 1");
    database.exec('INSERT OR IGNORE INTO users (id, telegram_id, group_id) VALUES (10, 99010, 1)');
  });

  test('the original 1900 RSD survives rounded EUR storage in totals and statistics', () => {
    expect(sumExpensesInCurrency([NATIVE], 'RSD')).toBe(1900);
    expect(expenseAmountInCurrency(NATIVE, 'RSD')).toBe(1900);
    const stats = computeExpenseStats([NATIVE], 'RSD');
    expect(stats).toMatchObject({ total: 1900, avg: 1900, median: 1900 });
    expect(stats.min?.amount).toBe(1900);
    expect(stats.max?.amount).toBe(1900);
  });

  test('budget progress and the native limit never round-trip through EUR', async () => {
    database.expenses.create({ ...NATIVE, group_id: 1, user_id: 10 });
    database.exec(
      "INSERT INTO budgets (group_id, category, month, limit_amount, currency) VALUES (1, 'Доставка', '2026-11', 3000, 'RSD')",
    );
    const report = await executeGetBudgets({ category: 'Доставка' }, makeCtx());
    expect(report.success).toBe(true);
    expect(report.output).toContain('1900.00 RSD/3000.00 RSD (63%)');
    expect(report.output).toContain('remaining: 1100.00 RSD');
    expect(report.output).not.toContain('1899.');
    expect(report.output).not.toContain('2999.');
    const view = formatBudgetProgress(1, new Date()).messages.join('\n');
    expect(view).toContain('1900');
    expect(view).not.toContain('1877');
    const burn = spendingAnalytics.getFinancialSnapshot(1).burnRates[0];
    expect(burn).toMatchObject({ spent: 1900, daily_burn_rate: 126.67, projected_total: 1900 });
    expect(logMock.error).not.toHaveBeenCalled();
  });

  test('a budget total includes every record beyond the default detail-page limit', async () => {
    database.exec(
      "INSERT INTO budgets (group_id, category, month, limit_amount, currency) VALUES (1, 'Доставка', '2026-11', 3000, 'RSD')",
    );
    database.transaction(() => {
      for (let i = 0; i < 1001; i++) {
        database.expenses.create({
          ...NATIVE,
          amount: 1,
          eur_amount: 0.01,
          group_id: 1,
          user_id: 10,
        });
      }
    });
    const report = await executeGetBudgets({ month: '2026-11' }, makeCtx());
    expect(report.output).toContain('1001.00 RSD/3000.00 RSD');
    expect(report.output).toContain('remaining: 1999.00 RSD');
  });
});

function visibleMessages(bot: ReturnType<typeof makeMockBot>): string {
  const calls = [...bot.api.sendMessage.mock.calls, ...bot.api.editMessageText.mock.calls];
  return calls.map((args) => (args as unknown as [{ text: string }])[0].text).join('\n');
}

function repeatAnswer(text: string): void {
  mockAiStreamRound.mockImplementation(async (_options, callbacks) => {
    callbacks.onTextDelta?.(text);
    return makeTextResult(text);
  });
}

describe('financial answer evidence before delivery', () => {
  test('rejects the uncalculated 0.36 explanation and keeps a successful expense receipt', async () => {
    mockExecuteTool.mockImplementation(async (name) => ({
      success: true,
      output: name === 'add_expense' ? RECEIPT : name === 'get_budgets' ? BUDGET : '1100.00 RSD',
    }));
    mockToolCallsRound([
      ['add_expense', '{"amount":1900,"currency":"RSD"}'],
      ['get_budgets', '{}'],
    ]);
    mockToolCallRound('calculate', '{"expression":"3000-1900","target_currency":"RSD"}');
    repeatAnswer(
      'Записал 1900 RSD, ID 4242. Осталось 1100 RSD. Из-за EUR бюджет меньше на 0.36 RSD.',
    );
    const bot = makeMockBot();
    const answer = await new ExpenseBotAgent('key', makeCtx({ isMention: true })).run(
      'Доставка еда 1900',
      [],
      bot as unknown as Bot,
    );
    expect(answer).toContain('4242');
    expect(answer).toContain('1900');
    expect(visibleMessages(bot)).not.toContain('на 0.36');
    expect(mockExecuteTool.mock.calls.filter(([name]) => name === 'add_expense')).toHaveLength(1);
  });

  test('does not stream an unsupported intermediate number when a tool forces a flush', async () => {
    mockExecuteTool.mockResolvedValue({ success: true, output: '1100.00 RSD' });
    mockAiStreamRound.mockImplementationOnce(async (_options, callbacks) => {
      callbacks.onTextDelta?.('Осталось 4444 RSD');
      return {
        ...makeToolCallResult('calculate'),
        text: 'Осталось 4444 RSD',
        toolCalls: [
          { id: 'calculation', name: 'calculate', arguments: '{"expression":"3000-1900 RSD"}' },
        ],
      };
    });
    mockStreamReturn(['Осталось 1100 RSD.']);
    const bot = makeMockBot();
    await new ExpenseBotAgent('key', makeCtx()).run(
      'Лимит 3000 RSD, потрачено 1900 RSD. Сколько осталось?',
      [],
      bot as unknown as Bot,
    );
    expect(visibleMessages(bot)).not.toContain('4444');
    expect(logMock.error).not.toHaveBeenCalled();
  });

  test.each([
    ['wrong currency', { success: true, output: '1100.00 RSD' }, 'Осталось 1100 EUR.'],
    [
      'failed calculation',
      { success: false, output: '1100.00 RSD', error: 'failed' },
      'Осталось 1100 RSD.',
    ],
    ['uncomputed percent', { success: true, output: '1100.00 RSD' }, 'Осталось 37%.'],
  ])('rejects %s even when a tool was called', async (_name, result, text) => {
    mockExecuteTool.mockResolvedValue(result);
    mockToolCallRound('calculate', '{"expression":"3000-1900","target_currency":"RSD"}');
    repeatAnswer(text);
    const bot = makeMockBot();
    const answer = await new ExpenseBotAgent('key', makeCtx({ isMention: true })).run(
      'Сколько осталось?',
      [],
      bot as unknown as Bot,
    );
    expect(answer).not.toBe(text);
    expect(visibleMessages(bot)).not.toContain(text);
  });

  test('a record amount, date and ID cannot justify a derived remaining amount', async () => {
    mockExecuteTool.mockResolvedValue({ success: true, output: RECEIPT });
    mockToolCallRound('add_expense', '{"amount":1900,"currency":"RSD"}');
    repeatAnswer('Осталось 4242 RSD, хватит на 15 дней.');
    const bot = makeMockBot();
    const answer = await new ExpenseBotAgent('key', makeCtx({ isMention: true })).run(
      'Доставка еда 1900',
      [],
      bot as unknown as Bot,
    );
    expect(answer).toContain('ID: 4242');
    expect(visibleMessages(bot)).not.toContain('Осталось 4242 RSD');
    expect(visibleMessages(bot)).not.toContain('хватит на 15 дней');
  });

  test('rejects a partial page row presented as the complete total', async () => {
    mockExecuteTool.mockResolvedValue({
      success: true,
      output:
        'Showing 1–1 of 20 expenses (page 1 of 20)\nTotal for all 20 expenses: 3000.00 EUR\nMore pages: 2–20\n[id:100] 2026-11-15 | Food | 100.00 EUR',
    });
    mockToolCallRound('get_expenses', '{}');
    repeatAnswer('Итого за месяц: 100 EUR.');
    const bot = makeMockBot();
    const answer = await new ExpenseBotAgent('key', makeCtx({ isMention: true })).run(
      'Итого за месяц?',
      [],
      bot as unknown as Bot,
    );
    expect(answer).not.toBe('Итого за месяц: 100 EUR.');
    expect(visibleMessages(bot)).not.toContain('Итого за месяц: 100 EUR.');
  });

  test('invalidates old calculation evidence after a write without repeating the write', async () => {
    mockExecuteTool.mockImplementation(async (name) => ({
      success: true,
      output: name === 'add_expense' ? RECEIPT : '100.00 RSD',
    }));
    mockToolCallsRound([
      ['calculate', '{"expression":"100 RSD"}'],
      ['add_expense', '{"amount":1900,"currency":"RSD"}'],
    ]);
    repeatAnswer('Осталось 100 RSD.');
    const bot = makeMockBot();
    const answer = await new ExpenseBotAgent('key', makeCtx({ isMention: true })).run(
      'Запиши доставку 1900 и скажи остаток',
      [],
      bot as unknown as Bot,
    );
    expect(answer).toContain('4242');
    expect(answer).not.toBe('Осталось 100 RSD.');
    expect(mockExecuteTool.mock.calls.filter(([name]) => name === 'add_expense')).toHaveLength(1);
  });

  test('checks the entire candidate instead of only its first 2000 characters', async () => {
    mockExecuteTool.mockResolvedValue({ success: true, output: '1100.00 RSD' });
    mockToolCallRound('calculate', '{"expression":"3000-1900","target_currency":"RSD"}');
    repeatAnswer(`${'Данные проверены. '.repeat(180)}Осталось 4444 RSD.`);
    const bot = makeMockBot();
    await new ExpenseBotAgent('key', makeCtx()).run('Сколько осталось?', [], bot as unknown as Bot);
    expect(visibleMessages(bot)).not.toContain('4444');
  });

  test('keeps copied receipt and calculation when semantic verification is unavailable', async () => {
    const request = 'Запиши Доставка еда 1900 RSD и вычисли разницу с лимитом 3000 RSD.';
    mockExecuteTool.mockImplementation(async (name) => ({
      success: true,
      output: name === 'add_expense' ? RECEIPT : '1100.00 RSD',
    }));
    mockToolCallsRound([
      ['add_expense', '{"amount":1900,"currency":"RSD"}'],
      ['calculate', '{"expression":"3000-1900","target_currency":"RSD"}'],
    ]);
    const expected = 'Записал расход 1900 RSD, дата 2026-11-15, ID 4242. Осталось 1100 RSD.';
    expect(
      checkFinancialResponse(
        expected,
        [
          {
            name: 'add_expense',
            input: '{"amount":1900,"currency":"RSD"}',
            output: RECEIPT,
            success: true,
          },
          {
            name: 'calculate',
            input: '{"expression":"3000-1900","target_currency":"RSD"}',
            output: '1100.00 RSD',
            success: true,
          },
        ],
        request,
      ),
    ).toMatchObject({ approved: true, financial: true, ambiguous: true });
    mockStreamReturn([expected]);
    const bot = makeMockBot();
    const result = await new ExpenseBotAgent('key', makeCtx()).run(
      request,
      [],
      bot as unknown as Bot,
    );
    expect(result).toContain(RECEIPT);
    expect(result).toContain('1100.00 RSD');
    expect(result).not.toContain('Осталось 1100 RSD');
    expect(mockAiStreamRound).toHaveBeenCalledTimes(2);
    expect(logMock.error).not.toHaveBeenCalled();
  });
});

// The non-streaming public entry must obey the same calculator-only boundary.
test('batch answers cannot invent calculations without any tools', async () => {
  mockStreamReturn(['Осталось 4444 RSD.']);
  const answer = await new ExpenseBotAgent('key', makeCtx()).runBatch('Сколько осталось?');
  expect(answer).not.toContain('4444');
});

// Advice uses a separate generation path but must not authorize new arithmetic.
test('advice accepts a source fact and rejects a changed amount without model calls', async () => {
  const { validateAdvice } = await import('./advice-validator');
  const source = 'За текущий месяц, «Доставка»: потрачено 1900.00 RSD; бюджет 3000.00 RSD.';
  const input = {
    tier: 'alert' as const,
    advice: source,
    sourceFacts: [source],
  };
  expect(validateAdvice(input).approved).toBe(true);
  expect(validateAdvice({ ...input, advice: source.replace('1900.00', '4444.00') }).approved).toBe(
    false,
  );
  expect(mockAiStreamRound).not.toHaveBeenCalled();
});

// A completed mutation is durable even when the next provider round cannot finish.
test('a provider error after add_expense returns its successful receipt without replay', async () => {
  mockExecuteTool.mockResolvedValue({ success: true, output: RECEIPT });
  mockToolCallRound('add_expense', '{"amount":1900,"currency":"RSD"}');
  mockAiStreamRound.mockRejectedValue(new Error('provider failed after successful write'));
  const bot = makeMockBot();
  const answer = await new ExpenseBotAgent('key', makeCtx()).run(
    'Доставка еда 1900',
    [],
    bot as unknown as Bot,
  );
  expect(answer).toContain('ID: 4242');
  expect(visibleMessages(bot)).toContain('ID: 4242');
  expect(mockExecuteTool).toHaveBeenCalledTimes(1);
  expect(answer).not.toContain('Попробуйте позже');
});

test('long source-only fallback preserves every saved receipt across Telegram chunks', async () => {
  let id = 0;
  mockExecuteTool.mockImplementation(async () => ({
    success: true,
    output: `Expense added: 1900.00 RSD (EUR 16.15 EUR) in Доставка on 2026-11-15. ID: ${++id}\n${'Контекст записи. '.repeat(14)}`,
  }));
  mockToolCallsRound(
    Array.from(
      { length: 20 },
      (_, index) =>
        ['add_expense', JSON.stringify({ amount: 1900, comment: String(index) })] as const,
    ),
  );
  repeatAnswer('Осталось 4444 RSD.');
  const bot = makeMockBot();
  const answer = await new ExpenseBotAgent('key', makeCtx()).run(
    'Добавь расходы по 1900',
    [],
    bot as unknown as Bot,
  );
  expect(answer).not.toContain('<pre>');
  for (let receipt = 1; receipt <= 20; receipt++) {
    expect(visibleMessages(bot)).toContain(`ID: ${receipt}\n`);
  }
  expect(mockExecuteTool).toHaveBeenCalledTimes(20);
});

test('a failed final edit resends the saved receipt instead of leaving only progress', async () => {
  mockExecuteTool.mockResolvedValue({ success: true, output: RECEIPT });
  mockToolCallRound('add_expense', '{"amount":1900,"currency":"RSD"}');
  repeatAnswer('Записал 1900 RSD, ID 4242.');
  const bot = makeMockBot();
  bot.api.editMessageText.mockRejectedValue(new Error('message cannot be edited'));
  await new ExpenseBotAgent('key', makeCtx()).run('Доставка еда 1900', [], bot as unknown as Bot);
  const sent = bot.api.sendMessage.mock.calls.map(
    (args) => (args as unknown as [{ text: string }])[0].text,
  );
  expect(sent.some((text) => text.includes('ID: 4242'))).toBe(true);
  expect(mockExecuteTool).toHaveBeenCalledTimes(1);
});

test('a repair that admits missing budget data still shows the completed expense receipt', async () => {
  mockExecuteTool.mockResolvedValue({ success: true, output: RECEIPT });
  mockToolCallRound('add_expense', '{"amount":1900,"currency":"RSD"}');
  mockStreamReturn(['Осталось 4444 RSD.']);
  mockStreamReturn(['Остаток пока неизвестен.']);
  const bot = makeMockBot();
  const answer = await new ExpenseBotAgent('key', makeCtx()).run(
    'Доставка еда 1900, сколько осталось?',
    [],
    bot as unknown as Bot,
  );
  expect(answer).toContain('ID: 4242');
  expect(visibleMessages(bot)).toContain('ID: 4242');
  expect(mockExecuteTool).toHaveBeenCalledTimes(1);
});

test('a long category in a real-format receipt never hides its amount, date or ID', async () => {
  mockExecuteTool.mockResolvedValue({
    success: true,
    output: RECEIPT.replace('Доставка', 'Категория'.repeat(300)),
  });
  mockToolCallRound('add_expense', '{"amount":1900,"currency":"RSD"}');
  repeatAnswer('Осталось 4444 RSD.');
  const answer = await new ExpenseBotAgent('key', makeCtx()).run(
    'Добавь расход 1900 RSD',
    [],
    makeMockBot() as unknown as Bot,
  );
  expect(answer).toContain('1900.00 RSD');
  expect(answer).toContain('2026-11-15');
  expect(answer).toContain('ID: 4242');
});

test('computed monetary input must reach calculate before the single successful write', async () => {
  const bot = makeMockBot();
  const receipt = 'Expense added: 200.00 RSD in Coffee on 2026-11-15. ID: 201';
  mockExecuteTool.mockImplementation(async (name) => {
    if (name === 'calculate') {
      expect(visibleMessages(bot)).not.toContain('200');
      return { success: true, output: '200.00 RSD' };
    }
    return { success: true, output: receipt };
  });
  mockToolCallRound('add_expense', '{"amount":200,"currency":"RSD","category":"Coffee"}');
  mockToolCallRound('calculate', '{"expression":"2 * 100 RSD","target_currency":"RSD"}');
  mockToolCallRound('add_expense', '{"amount":200,"currency":"RSD","category":"Coffee"}');
  mockStreamReturn([receipt]);
  const answer = await new ExpenseBotAgent('key', makeCtx()).run(
    '2 кофе по 100 RSD',
    [],
    bot as unknown as Bot,
  );
  expect(mockExecuteTool.mock.calls.map(([name]) => name)).toEqual(['calculate', 'add_expense']);
  expect(answer).toContain('ID: 201');
});

test('an unverified table is blocked before display without erasing the source report', async () => {
  mockExecuteTool.mockResolvedValue({ success: true, output: BUDGET, dataChanged: false });
  mockToolCallRound('get_budgets', '{}');
  mockToolCallRound(
    'render_table',
    '{"title":"Budget","markdown":"| Remaining |\\n|---|\\n| 4444 RSD |"}',
  );
  repeatAnswer('Осталось 4444 RSD.');
  const bot = makeMockBot();
  const answer = await new ExpenseBotAgent('key', makeCtx()).run(
    'Покажи бюджет таблицей',
    [],
    bot as unknown as Bot,
  );
  expect(mockExecuteTool.mock.calls.map(([name]) => name)).not.toContain('render_table');
  expect(answer).toContain('1900.00 RSD');
  expect(visibleMessages(bot)).not.toContain('4444');
});

test('an unknown batch outcome cannot replay one of its items after provider recovery', async () => {
  mockIsRetryableError.mockReturnValue(true);
  mockGetBackoffDelay.mockReturnValue(0);
  mockExecuteTool.mockRejectedValueOnce(
    Object.assign(new Error('connection lost after a batch write'), { status: 503 }),
  );
  mockExecuteTool.mockResolvedValue({
    success: true,
    output: 'Expense added: 100.00 RSD in Coffee on 2026-11-15. ID: 301',
  });
  mockToolCallRound(
    'add_expense',
    JSON.stringify({
      items: [
        { amount: 100, currency: 'RSD', category: 'Coffee' },
        { amount: 200, currency: 'RSD', category: 'Food' },
      ],
    }),
  );
  mockToolCallRound('add_expense', '{"amount":100,"currency":"RSD","category":"Coffee"}');
  repeatAnswer('Готово.');
  const answer = await new ExpenseBotAgent('key', makeCtx({ isMention: true })).run(
    'Запиши кофе 100 RSD и еду 200 RSD.',
    [],
    makeMockBot() as unknown as Bot,
  );
  expect(mockExecuteTool).toHaveBeenCalledTimes(1);
  expect(answer).toContain('unknown');
  expect(answer).not.toContain('ID: 301');
});
