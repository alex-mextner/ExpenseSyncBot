/** Concrete regressions from the independent review of financial provenance. */
import { describe, expect, mock, test } from 'bun:test';
import {
  checkFinancialResponse,
  checkFinancialTable,
  FinancialEvidence,
  monetaryInputError,
} from './financial-evidence';
import { guardFinancialAnswer } from './financial-response-guard';

const saved = 'Expense added: 100.00 RSD in Food on 2026-11-15. ID: 701';
const budgets =
  'Budgets for 2026-11 (day 15/30):\nFood: 1900.00 RSD/3000.00 RSD (63%) [OK] | remaining: 1100.00 RSD';

describe('resolved attempts and useful source output', () => {
  test('a corrected calculator call does not retain its obsolete error', async () => {
    const userMessage = 'Вычти 1900 RSD из 3000 RSD.';
    const source = new FinancialEvidence(userMessage, 'RSD');
    source.record('calculate', '{"expression":"broken"}', {
      success: false,
      error: 'Cannot evaluate expression.',
    });
    source.record('calculate', '{"expression":"3000 RSD - 1900 RSD"}', {
      success: true,
      output: '1100.00 RSD',
    });
    const repair = mock(async () => 'unneeded');
    expect(
      await guardFinancialAnswer({
        response: '1100.00 RSD',
        userMessage,
        evidence: source,
        repair,
      }),
    ).toBe('1100.00 RSD');
    expect(repair).not.toHaveBeenCalled();
  });

  test('a preflight refusal is superseded by the corrected write, including optional metadata', () => {
    const source = new FinancialEvidence();
    source.recordFailure(
      'add_expense',
      '{"amount":100,"category":"Food","currency":"RSD"}',
      'Not run: calculate first.',
    );
    source.record(
      'add_expense',
      '{"date":"2026-11-15","comment":"Lunch","currency":"RSD","category":"Food","amount":100}',
      { success: true, output: saved },
    );
    expect(source.hasFailures()).toBe(false);
    expect(source.withReceipts(saved)).toBe(saved);
  });

  test('canonical batch keys let a successful retry resolve only its failed item', () => {
    const source = new FinancialEvidence();
    source.record('add_expense', '{}', {
      success: false,
      items: [
        {
          input: { currency: 'RSD', amount: 100, category: 'Food' },
          result: { success: false, error: 'Food not recorded.', dataChanged: false },
        },
        {
          input: { amount: 200, currency: 'RSD', category: 'Coffee' },
          result: { success: false, error: 'Coffee not recorded.', dataChanged: false },
        },
      ],
    });
    source.record('add_expense', '{"amount":100,"category":"Food","currency":"RSD"}', {
      success: true,
      output: saved,
    });
    expect(source.fallback()).toContain('ID: 701');
    expect(source.fallback()).not.toContain('Food not recorded');
    expect(source.fallback()).toContain('Coffee not recorded');
  });

  test('display and settings acknowledgments are not financial receipts', () => {
    const source = new FinancialEvidence();
    source.record('render_table', '{}', { success: true, output: 'Table will be sent.' });
    source.record('set_custom_prompt', '{}', {
      success: true,
      output: 'Custom prompt updated (523 chars total)',
    });
    expect(source.hasReceipts()).toBe(false);
    expect(source.withReceipts('Готово.')).toBe('Готово.');
  });

  test('fallback bounds read details and omits unrelated settings while retaining outcomes', () => {
    const source = new FinancialEvidence();
    source.record('get_group_settings', '{}', {
      success: true,
      output: 'Custom prompt full text: PRIVATE_UNRELATED_RULE',
    });
    for (let i = 0; i < 3; i++) {
      source.record('get_expenses', JSON.stringify({ page: i + 1 }), {
        success: true,
        dataChanged: false,
        output: `Period: 2026-11\nTotal: 3000.00 RSD\n${'Food | 10.00 RSD\n'.repeat(500)}`,
      });
    }
    source.record('add_expense', '{"amount":100}', { success: true, output: saved });
    source.record('get_expenses', '{"page":4}', {
      success: true,
      dataChanged: false,
      output: `Period: 2026-11\nTotal: 3000.00 RSD\n${'Food | 10.00 RSD\n'.repeat(500)}`,
    });
    source.recordFailure('add_expense', '{"amount":200}', 'Not run: no time left.');
    const answer = source.fallback();
    expect(answer.length).toBeLessThan(7200);
    expect(answer).toContain('ID: 701');
    expect(answer).toContain('Not run: no time left');
    expect(answer).not.toContain('PRIVATE_UNRELATED_RULE');
    expect(answer).toContain('подробност');
  });
});

describe('ordinary syntax and receipt claims', () => {
  test.each([
    'Я веду семейный бюджет.',
    'Пятница — удобный день для проверки бюджета.',
    'Сотрудник поможет с настройками.',
    'Сотовая связь — категория расходов.',
  ])('words are not numeral prefixes: %s', (text) => {
    expect(checkFinancialResponse(text, []).approved).toBe(true);
  });

  test('a command usage example follows an explicit command-help request', () => {
    expect(
      checkFinancialResponse('Напиши /budget Еда 500.', [], 'Как поставить бюджет?'),
    ).toMatchObject({ approved: true, ambiguous: false });
  });

  test('month recognition is token based', () => {
    const source = [
      { name: 'get_budgets', input: '{"month":"2026-11"}', output: budgets, success: true },
    ];
    expect(checkFinancialResponse('На смартфон потрачено 1900 RSD.', source).approved).toBe(true);
    expect(checkFinancialResponse('Понимаем: потрачено 1900 RSD.', source).approved).toBe(true);
    expect(checkFinancialResponse('В мае потрачено 1900 RSD.', source).approved).toBe(false);
  });

  test.each([
    'Записал 1900 RSD в Food, ID 701. Верно?',
    'Записал 1900 EUR в Food. Что-то ещё?',
  ])('a question suffix cannot fabricate a saved receipt: %s', (answer) => {
    expect(checkFinancialResponse(answer, [], 'Food 1900').approved).toBe(false);
  });

  test('a genuine currency clarification still passes', () => {
    expect(checkFinancialResponse('Уточни: 1900 RSD или EUR?', [], 'Food 1900')).toMatchObject({
      approved: true,
      ambiguous: false,
    });
  });
});

describe('monetary arguments have a real origin', () => {
  test('digits inside a username are not user monetary input', () => {
    expect(
      monetaryInputError(
        'add_expense',
        { amount: 2000, currency: 'RSD' },
        'sample2000: запиши кофе',
        [],
        'RSD',
      ),
    ).not.toBeNull();
  });

  test('an invented calculator identity is not an origin for a monetary write', () => {
    const source = new FinancialEvidence('2 кофе по 100 RSD', 'RSD');
    source.record('calculate', '{"expression":"4444 RSD"}', {
      success: true,
      output: '4444.00 RSD',
    });
    expect(
      monetaryInputError(
        'add_expense',
        { amount: 4444, currency: 'RSD' },
        '2 кофе по 100 RSD',
        source.current(),
        'RSD',
      ),
    ).not.toBeNull();
  });

  test('a calculator result derived from supplied operands authorizes one monetary amount', () => {
    const source = new FinancialEvidence('2 кофе по 100 RSD', 'RSD');
    source.record('calculate', '{"expression":"2 * 100 RSD"}', {
      success: true,
      output: '200.00 RSD',
    });
    expect(
      monetaryInputError(
        'add_expense',
        { amount: 200, currency: 'RSD' },
        '2 кофе по 100 RSD',
        source.current(),
        'RSD',
      ),
    ).toBeNull();
  });

  test.each([
    [
      'find_missing_expenses',
      {
        tx_id: 801,
        date: '2026-11-15',
        amount: 1900,
        currency: 'RSD',
        merchant: 'Shop',
        status: 'missing',
      },
    ],
    [
      'get_bank_transactions',
      {
        id: 802,
        date: '2026-11-15',
        amount: -1900,
        currency: 'RSD',
        merchant: 'Shop',
        sign_type: 'debit',
      },
    ],
  ])('a structured debit amount from %s can be copied without invented arithmetic', (name, row) => {
    const source = new FinancialEvidence();
    source.record(name, '{}', { success: true, data: [row] });
    expect(
      monetaryInputError(
        'add_expense',
        { amount: 1900, currency: 'RSD' },
        'Запиши отсутствующий расход из банка',
        source.current(),
        'RSD',
      ),
    ).toBeNull();
    expect(
      monetaryInputError(
        'add_expense',
        { amount: 801, currency: 'RSD' },
        'Запиши отсутствующий расход из банка',
        source.current(),
        'RSD',
      ),
    ).not.toBeNull();
  });
});

test('a nonnumeric saved claim still requires a successful write in action context', () => {
  const source = [{ name: 'get_categories', input: '{}', output: 'Food, Coffee', success: true }];
  expect(checkFinancialResponse('Расход сохранён.', source, 'Запиши кофе.').approved).toBe(false);
  expect(checkFinancialResponse('Спасибо!', source, 'Запиши кофе.').approved).toBe(true);
  expect(checkFinancialResponse('Расход не сохранён.', source, 'Запиши кофе.').approved).toBe(true);
});

test('a pronoun-only financial explanation still needs source support', () => {
  const source = [{ name: 'get_budgets', input: '{}', output: budgets, success: true }];
  expect(
    checkFinancialResponse('Это из-за округления.', source, 'Почему остаток отличается?').approved,
  ).toBe(false);
});

test.each([
  [
    'division',
    'Раздели 100 RSD на 2 и запиши долю.',
    { expression: '100 RSD / 2' },
    '50.00 RSD',
    50,
    'RSD',
  ],
  [
    'percentage',
    'Запиши 10% от 1000 RSD.',
    { expression: '1000 RSD * 10 / 100' },
    '100.00 RSD',
    100,
    'RSD',
  ],
  [
    'currency conversion',
    'Переведи 100 EUR в RSD и запиши.',
    { expression: '100 EUR', target_currency: 'RSD' },
    '11762.46 RSD',
    11762.46,
    'RSD',
  ],
])('grounded calculator %s remains valid write provenance', (_label, request, input, output, amount, currency) => {
  const source = new FinancialEvidence(request, 'RSD');
  source.record('calculate', JSON.stringify(input), { success: true, output });
  expect(
    monetaryInputError('add_expense', { amount, currency }, request, source.current(), 'RSD'),
  ).toBeNull();
});

test('a scale constant alone cannot ground an invented amount', () => {
  const source = new FinancialEvidence('Вычисли 10% от покупки.', 'RSD');
  source.record('calculate', '{"expression":"100 RSD"}', { success: true, output: '100.00 RSD' });
  expect(
    monetaryInputError(
      'add_expense',
      { amount: 100, currency: 'RSD' },
      'Вычисли 10% от покупки.',
      source.current(),
      'RSD',
    ),
  ).not.toBeNull();
});

test('a unit-free identity calculator result cannot relabel an explicit source currency', () => {
  const source = new FinancialEvidence('Запиши 10 EUR.', 'RSD');
  source.record('calculate', '{"expression":"10"}', { success: true, output: '10' });
  expect(
    monetaryInputError(
      'add_expense',
      { amount: 10, currency: 'USD' },
      'Запиши 10 EUR.',
      source.current(),
      'RSD',
    ),
  ).not.toBeNull();
});

test.each([
  'Бюджет удалён.',
  'Причина — округление.',
])('an unsupported financial action or cause is still checked: %s', (response) => {
  expect(
    checkFinancialResponse(
      response,
      [{ name: 'get_budgets', input: '{}', output: budgets, success: true }],
      'Что с бюджетом?',
    ).approved,
  ).toBe(false);
});

describe('a rendered expense row retains every source field', () => {
  const source = [
    {
      name: 'get_expenses',
      input: '{}',
      output: 'Period: 2026-11-01 to 2026-11-30\n[id:42] 2026-11-15 | Food | 10.00 EUR | Lunch',
      success: true,
    },
  ];
  const table = (category = 'Food', currency = 'EUR', text = 'Lunch') => ({
    title: 'Расходы за 2026-11',
    markdown: `| ID | Категория | Сумма | Валюта | Описание |\n|---|---|---|---|---|\n| 42 | ${category} | 10.00 EUR | ${currency} | ${text} |`,
  });
  test('the copied complete row can be rendered', () => {
    expect(checkFinancialTable(table(), source)).toBe(true);
  });
  test.each([
    ['Taxi', 'EUR', 'Lunch'],
    ['Food', 'USD', 'Lunch'],
    ['Food', 'EUR', 'Из-за округления'],
  ])('an ID does not authorize changed category, currency or explanation', (category, currency, text) => {
    expect(checkFinancialTable(table(category, currency, text), source)).toBe(false);
  });
});

test('a primitive batch failure resolves through its equivalent single-operation input', () => {
  const source = new FinancialEvidence();
  source.record('delete_expense', '{"expense_id":[701]}', {
    success: false,
    items: [
      {
        input: 701,
        result: { success: false, error: 'Temporary no-change failure.', dataChanged: false },
      },
    ],
  });
  source.record('delete_expense', '{"expense_id":701}', {
    success: true,
    output: 'Expense 701 deleted (2026-11-15 | Food | 100 RSD).',
  });
  expect(source.hasFailures()).toBe(false);
  expect(source.fallback()).not.toContain('Temporary no-change failure');
});
