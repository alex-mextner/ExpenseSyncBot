/** Source-integrity and compatibility regressions. */
import { describe, expect, mock, test } from 'bun:test';
import { sanitizeHtmlForTelegram } from '../../utils/html';
import { executeBatchItems } from './batch';
import { checkFinancialResponse, FinancialEvidence } from './financial-evidence';
import { guardFinancialAnswer } from './financial-response-guard';

describe('financial evidence compatibility', () => {
  test.each([
    'Всего доброго!',
    'Если нужно больше деталей, спроси.',
    'Я умею вести бюджет.',
    '1. Открой настройки.\n2. Выбери валюту.',
    'Например, напиши «100 еда».',
  ])('ordinary help is not arithmetic: %s', (response) => {
    expect(
      checkFinancialResponse(response, [], 'Покажи пример, как записать расход.'),
    ).toMatchObject({
      approved: true,
      ambiguous: false,
    });
  });

  test.each([
    'Пример: «2 + 2 = 4».',
    'Пример: «Осталось 4444 RSD».',
  ])('a requested input example cannot hide arithmetic or a balance claim: %s', (response) => {
    expect(checkFinancialResponse(response, [], 'Покажи пример записи расхода.').approved).toBe(
      false,
    );
  });

  test('questions can repeat a user amount without deriving another value', () => {
    expect(checkFinancialResponse('1900 RSD или EUR?', [], 'Доставка еда 1900')).toMatchObject({
      approved: true,
      ambiguous: false,
    });
    expect(checkFinancialResponse('Осталось 1100 RSD?', [], 'Доставка еда 1900').approved).toBe(
      false,
    );
  });

  test.each([
    'Ты тратишь на кофе около пятисот динаров в неделю.',
    'Такси подорожало в полтора раза.',
  ])('inflected financial numbers still need evidence: %s', (response) => {
    expect(checkFinancialResponse(response, []).approved).toBe(false);
  });

  test('data-only bank tools remain usable', () => {
    const source = new FinancialEvidence();
    source.record('get_bank_balances', '{}', {
      success: true,
      data: [{ bank_name: 'Example', account_title: 'Main', balance: 125, currency: 'RSD' }],
    });
    expect(source.current()[0]?.output).toContain('125');
    expect(source.fallback()).toContain('Main');
    expect(source.fallback()).toContain('125');
    expect(source.fallback()).toContain('RSD');
  });

  test('exchange rates and complete operation summaries remain usable', () => {
    const source = new FinancialEvidence();
    source.record('sync_from_sheets', '{}', {
      success: true,
      output: 'Sync complete. Added: 5.\nSkipped: 3 sheet rows NOT written.',
    });
    source.record('get_exchange_rates', '{}', {
      success: true,
      output: 'Rates per EUR:\nRSD: 117.624561',
    });
    expect(source.fallback()).toContain('Added: 5');
    expect(source.fallback()).toContain('3 sheet rows NOT written');
    expect(source.fallback()).toContain('117.624561');
  });

  test('expense fallback keeps requested rows and breakdowns', () => {
    const source = new FinancialEvidence();
    source.record('get_expenses', '{"period":"2026-11"}', {
      success: true,
      dataChanged: false,
      output:
        'Period: 2026-11-01 to 2026-11-30\nShowing 1-2 of 2 expenses (page 1 of 1)\nTotal for all 2 expenses: 30.00 RSD\n[id:101] 2026-11-15 | Food | 10.00 RSD\n[id:102] 2026-11-15 | Coffee | 20.00 RSD\nFood: 10.00 RSD\nCoffee: 20.00 RSD',
    });
    for (const part of [
      '[id:101]',
      '[id:102]',
      'Food: 10.00 RSD',
      'Coffee: 20.00 RSD',
      'Total for all 2 expenses: 30.00 RSD',
    ]) {
      expect(source.fallback()).toContain(part);
    }
  });

  test('unchanged syncs and display operations retain earlier evidence', () => {
    const source = new FinancialEvidence();
    source.record('get_budgets', '{}', {
      success: true,
      output: 'Remaining: 1100.00 RSD',
      dataChanged: false,
    });
    source.record('calculate', '{"expression":"1100 RSD","target_currency":"RSD"}', {
      success: true,
      output: '1100.00 RSD',
    });
    source.record('get_expenses', '{}', {
      success: true,
      output: 'Total: 1900.00 RSD',
      dataChanged: false,
    });
    source.record('render_table', '{}', { success: true, output: 'Table sent.' });
    expect(source.current().map((entry) => entry.name)).toEqual(
      expect.arrayContaining(['get_budgets', 'calculate', 'get_expenses']),
    );
    expect(source.fallback()).toContain('Remaining: 1100.00 RSD');
    expect(source.fallback()).toContain('Total: 1900.00 RSD');
  });

  test('an actual sync change still invalidates earlier calculations', () => {
    const source = new FinancialEvidence();
    source.record('calculate', '{}', { success: true, output: '1100.00 RSD' });
    source.record('get_expenses', '{}', {
      success: true,
      output: 'Total: 1900.00 RSD',
      dataChanged: true,
    });
    expect(source.current().map((entry) => entry.name)).toEqual(['get_expenses']);
  });

  test('failed operations stay visible without becoming arithmetic evidence', () => {
    const source = new FinancialEvidence();
    source.record('add_expense', '{"amount":100,"currency":"RSD","category":"Food"}', {
      success: true,
      output: 'Expense added: 100.00 RSD in Food on 2026-11-15. ID: 101',
    });
    source.record('add_expense', '{"amount":200,"currency":"RSD","category":"Coffee"}', {
      success: false,
      error: 'Unknown category Coffee; expense was not recorded.',
    });
    expect(source.fallback()).toContain('ID: 101');
    expect(source.fallback()).toContain('Unknown category Coffee');
    expect(source.current()).toHaveLength(1);
    expect(checkFinancialResponse('Осталось 200 RSD.', source.current()).approved).toBe(false);
  });

  test('every batch receipt and failed item survives the summary cap', async () => {
    const source = new FinancialEvidence();
    const result = await executeBatchItems(
      Array.from({ length: 20 }, (_, index) => index + 1),
      'add_expense',
      async (id) =>
        id === 20
          ? { success: false, error: 'Coffee was not recorded.' }
          : {
              success: true,
              output: `Expense added: 1900.00 RSD (EUR 16.15 EUR) in Delivery on 2026-11-15. ID: ${id}`,
            },
    );
    source.record('add_expense', '{}', result);
    const answer = source.fallback();
    for (let id = 1; id < 20; id++) expect(answer).toContain(`ID: ${id}\n`);
    expect(answer).toContain('Coffee was not recorded.');
  });

  test('source receipts stay literal through outgoing HTML sanitization', () => {
    const source = new FinancialEvidence();
    source.record('add_expense', '{}', {
      success: true,
      output:
        'Expense added: 10.00 RSD in &lt;a href="https://example.invalid/"&gt;Category&lt;/a&gt; on 2026-11-15. ID: 101',
    });
    expect(sanitizeHtmlForTelegram(source.fallback())).not.toContain('<a ');
    expect(sanitizeHtmlForTelegram(source.withReceipts('Готово.'))).not.toContain('<a ');
  });

  test('supported ambiguous prose uses source text without another model loop', async () => {
    const userMessage = 'Вычти 1900 RSD из 3000 RSD.';
    const source = new FinancialEvidence(userMessage, 'RSD');
    source.record('calculate', '{"expression":"3000 RSD - 1900 RSD"}', {
      success: true,
      output: '1100.00 RSD',
    });
    const repair = mock(async () => 'Остаток неизвестен.');
    const answer = await guardFinancialAnswer({
      response: 'Осталось 1100 RSD.',
      userMessage,
      evidence: source,
      repair,
    });
    expect(answer).toContain('1100.00 RSD');
    expect(answer).not.toContain('Осталось 1100 RSD');
    expect(repair).not.toHaveBeenCalled();
  });
});
