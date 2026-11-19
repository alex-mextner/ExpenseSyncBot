/** Independent-review regressions for useful responses and monetary provenance. */
import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { sanitizeHtmlForTelegram, stripAllHtml } from '../../utils/html';
import {
  checkFinancialResponse,
  FinancialEvidence,
  monetaryInputError,
  monetaryRequestContext,
  monetaryRequestText,
} from './financial-evidence';

afterEach(() => setSystemTime());

test.each([
  ['Поставь бюджет на еду', 'Какой лимит поставить?'],
  ['Запиши такси', 'Сколько стоило такси?'],
  ['Удали бюджет', 'Какой бюджет удалить?'],
  ['Запиши кофе 350 RSD', 'В какую категорию?'],
  ['Доставка 1900', 'Уточни валюту: 1900 RSD или EUR?'],
])('a finite clarification can continue the financial request: %s', (request, question) => {
  expect(checkFinancialResponse(question, [], request)).toMatchObject({
    approved: true,
    ambiguous: false,
  });
});

test('a plain calendar answer copies the current date without monetary evidence', () => {
  setSystemTime(new Date('2026-11-16T12:00:00Z'));
  expect(
    checkFinancialResponse('Сегодня 16 ноября 2026 года.', [], 'Какое сегодня число?'),
  ).toMatchObject({ approved: true, ambiguous: false });
  expect(
    checkFinancialResponse('Сегодня 17 ноября 2026 года.', [], 'Какое сегодня число?').approved,
  ).toBe(false);
});

test.each([
  ['Что ты умеешь?', 'Я умею записывать расходы и строить прогнозы.'],
  ['Как работает бюджет?', 'Например, поставь лимит 300 EUR.'],
])('a bounded capability or syntax explanation is not a real financial claim: %s', (request, response) => {
  expect(checkFinancialResponse(response, [], request)).toMatchObject({
    approved: true,
    ambiguous: false,
  });
});

test('category and currency clarifications retain only prior user monetary facts', () => {
  const request = monetaryRequestContext('евро', [
    { role: 'user', content: 'Запиши кофе 350' },
    { role: 'assistant', content: 'В какую категорию?' },
    { role: 'user', content: 'Еда' },
    { role: 'assistant', content: 'Уточни валюту: 350 RSD или EUR?' },
  ]);
  expect(
    monetaryInputError(
      'add_expense',
      { amount: 350, currency: 'EUR', category: 'Еда' },
      request.text,
      [],
      'RSD',
      request.currency,
    ),
  ).toBeNull();
  expect(
    monetaryInputError(
      'add_expense',
      { amount: 350, currency: 'USD', category: 'Еда' },
      request.text,
      [],
      'RSD',
      request.currency,
    ),
  ).not.toBeNull();
  const unrelated = monetaryRequestText('Вместо этого запиши такси 20 RSD', [
    { role: 'user', content: 'Кофе 350' },
    { role: 'assistant', content: 'В какую категорию?' },
  ]);
  expect(
    monetaryInputError(
      'add_expense',
      { amount: 350, currency: 'EUR', category: 'Еда' },
      unrelated,
      [],
      'RSD',
    ),
  ).not.toBeNull();
});

test.each([
  '4444',
  Number.NaN,
  Number.POSITIVE_INFINITY,
])('a nonnumeric or nonfinite monetary argument is refused: %s', (amount) => {
  expect(
    monetaryInputError(
      'add_expense',
      { amount, currency: 'RSD', category: 'Food' },
      'Запиши 10 RSD',
      [],
      'RSD',
    ),
  ).not.toBeNull();
  expect(
    monetaryInputError(
      'set_budget',
      { amount, currency: 'RSD', category: 'Food' },
      'Поставь 10 RSD',
      [],
      'RSD',
    ),
  ).not.toBeNull();
});

test('an explicit named budget disable request permits its supported zero value only', () => {
  expect(
    monetaryInputError(
      'set_budget',
      { amount: 0, category: 'Такси' },
      'Отключи бюджет на Такси',
      [],
      'RSD',
    ),
  ).toBeNull();
  expect(
    monetaryInputError(
      'set_budget',
      { amount: 0, category: 'Еда' },
      'Отключи бюджет на Такси',
      [],
      'RSD',
    ),
  ).not.toBeNull();
  expect(
    monetaryInputError(
      'set_budget',
      { amount: 0, category: 'Такси' },
      'Покажи бюджет на Такси',
      [],
      'RSD',
    ),
  ).not.toBeNull();
});

test('a write preserves user-grounded calculations for another requested purchase', () => {
  const request = 'Запиши 2 кофе по 750 RSD и 3 обеда по 400 RSD';
  const source = new FinancialEvidence(request, 'RSD');
  source.record('calculate', '{"expression":"2*750 RSD"}', { success: true, output: '1500 RSD' });
  source.record('calculate', '{"expression":"3*400 RSD"}', { success: true, output: '1200 RSD' });
  source.record('add_expense', '{"amount":1500,"currency":"RSD","category":"Coffee"}', {
    success: true,
    output: 'Expense added: 1500.00 RSD in Coffee on 2026-11-16. ID: 701',
  });
  expect(
    monetaryInputError(
      'add_expense',
      { amount: 1200, currency: 'RSD', category: 'Lunch' },
      request,
      source.current(),
      'RSD',
    ),
  ).toBeNull();
});

test('a write still removes a calculation rooted in mutable budget data', () => {
  const source = new FinancialEvidence('Сколько осталось?', 'RSD');
  source.record('get_budgets', '{"category":"Food","month":"2026-11"}', {
    success: true,
    dataChanged: false,
    output: 'Budgets for 2026-11:\nFood: 1900.00 RSD/3000.00 RSD (63%) | remaining: 1100.00 RSD',
  });
  source.record('calculate', '{"expression":"3000 RSD - 1900 RSD"}', {
    success: true,
    output: '1100 RSD',
  });
  source.record('add_expense', '{"amount":100,"currency":"RSD","category":"Food"}', {
    success: true,
    output: 'Expense added: 100 RSD in Food on 2026-11-16. ID: 702',
  });
  expect(source.current().some((entry) => entry.name === 'calculate')).toBe(false);
});

test('one corrected batch item cannot erase an unexecuted sibling', () => {
  const source = new FinancialEvidence();
  source.recordFailure(
    'add_expense',
    '{"items":[{"amount":100,"category":"Coffee","currency":"RSD"},{"amount":200,"category":"Taxi","currency":"RSD"}]}',
    'Not run: calculate first.',
  );
  source.record('add_expense', '{"amount":100,"category":"Coffee","currency":"RSD"}', {
    success: true,
    output: 'Expense added: 100 RSD in Coffee on 2026-11-16. ID: 703',
  });
  expect(source.hasFailures()).toBe(true);
  expect(source.fallback()).toContain('ID: 703');
  expect(source.fallback()).toContain('Taxi');
});

test('a corrected discovered tool does not retain its obsolete schema-protocol error', () => {
  const source = new FinancialEvidence();
  source.recordFailure(
    'add_expense',
    '{"amount":100,"category":"Coffee"}',
    'TOOL_SCHEMA_NOT_EXPOSED: load the schema and call it again.',
  );
  source.record('add_expense', '{"amount":100,"category":"Coffee","currency":"RSD"}', {
    success: true,
    output: 'Expense added: 100 RSD in Coffee on 2026-11-16. ID: 704',
  });
  expect(source.hasFailures()).toBe(false);
});

test('visible unknown-angle text cannot vanish before financial validation', () => {
  const candidate = '1100 RSD<remaining: 4444 RSD>';
  expect(stripAllHtml(sanitizeHtmlForTelegram(candidate))).toContain('4444 RSD');
  expect(
    checkFinancialResponse(
      candidate,
      [
        {
          name: 'calculate',
          input: '{"expression":"3000 RSD - 1900 RSD"}',
          success: true,
          output: '1100 RSD',
        },
      ],
      'Сколько осталось?',
    ).approved,
  ).toBe(false);
});

test('a completion acknowledgment requires a successful operation, including display operations', () => {
  expect(checkFinancialResponse('Готово.', [], 'Поставь бюджет на Еду 300 EUR').approved).toBe(
    false,
  );
  const source = new FinancialEvidence();
  source.record('render_table', '{}', { success: true, output: 'Table will be sent.' });
  expect(checkFinancialResponse('Готово.', source.current(), 'Покажи таблицу.').approved).toBe(
    true,
  );
  expect(source.hasReceipts()).toBe(false);
  expect(checkFinancialResponse('Спасибо!', [], 'Поставь бюджет на Еду 300 EUR').approved).toBe(
    true,
  );
});
