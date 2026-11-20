/** Financial clarifications, write receipts and tables preserve their authored scope. */
import { expect, test } from 'bun:test';
import { canonicalJson } from './agent-helpers';
import {
  checkFinancialResponse,
  checkFinancialTable,
  FinancialEvidence,
  type FinancialOperationIdentity,
  type FinancialToolEvidence,
  monetaryInputError,
  monetaryRequestContext,
} from './financial-evidence';

function expenseError(
  context: ReturnType<typeof monetaryRequestContext>,
  amount: number,
  currency?: string,
) {
  return monetaryInputError(
    'add_expense',
    { amount, ...(currency === undefined ? {} : { currency }), category: 'Taxi' },
    context.text,
    [],
    'RSD',
    context.currency,
    context.currencyRequired === true,
  );
}

test.each([
  ['Запиши такси в евро', 'Сколько стоило такси?', '20', 20],
  ['Поставь бюджет Food в EUR', 'Какой лимит поставить?', '300', 300],
])('an amount answer retains the adjacent authored currency: %s', (request, question, reply, amount) => {
  const context = monetaryRequestContext(reply, [
    { role: 'user', content: request },
    { role: 'assistant', content: question },
  ]);
  expect(expenseError(context, amount, 'EUR')).toBeNull();
  expect(expenseError(context, amount, 'RSD')).toBeString();
});

test('retaining a currency cannot revive an older replaced amount', () => {
  const context = monetaryRequestContext('20', [
    { role: 'user', content: 'Запиши такси 10 EUR' },
    { role: 'assistant', content: 'Какую сумму записать?' },
  ]);
  expect(expenseError(context, 20, 'EUR')).toBeNull();
  expect(expenseError(context, 10, 'EUR')).toBeString();
  expect(context.text).not.toContain('10');
});

test('an explicitly denominated amount reply overrides the older currency', () => {
  const context = monetaryRequestContext('20 USD', [
    { role: 'user', content: 'Запиши такси в евро' },
    { role: 'assistant', content: 'Сколько стоило такси?' },
  ]);
  expect(expenseError(context, 20, 'USD')).toBeNull();
  expect(expenseError(context, 20, 'EUR')).toBeString();
  expect(expenseError(context, 20, 'RSD')).toBeString();
});

test('a raw-history gap cannot supply currency to an amount reply', () => {
  const context = monetaryRequestContext('20', [
    { role: 'user', content: 'Запиши такси в евро' },
    { role: 'assistant', content: 'В какую категорию?' },
    { role: 'user', content: '' },
    { role: 'assistant', content: 'Какую сумму записать?' },
  ]);
  expect(expenseError(context, 20, 'EUR')).toBeString();
  expect(expenseError(context, 20, 'RSD')).toBeNull();
});

test('a plain amount answer still uses the group currency when none was authored', () => {
  const context = monetaryRequestContext('20', [
    { role: 'user', content: 'Запиши такси' },
    { role: 'assistant', content: 'Сколько стоило такси?' },
  ]);
  expect(expenseError(context, 20, 'RSD')).toBeNull();
  expect(expenseError(context, 20, 'EUR')).toBeString();
});

test.each([
  'Запиши такси в евро; комментарий поездка домой',
  'Запиши такси 10 EUR\nКомментарий: рейс 456',
  'Запиши такси в EUR и комментарий поездка домой',
  'Запиши такси\nв EUR',
  'Запиши такси в EUR;',
])('punctuation and explicit metadata cannot discard the sole authored denomination: %s', (request) => {
  const context = monetaryRequestContext('20', [
    { role: 'user', content: request },
    { role: 'assistant', content: 'Какую сумму записать?' },
  ]);
  expect(expenseError(context, 20, 'EUR')).toBeNull();
  expect(expenseError(context, 20, 'RSD')).toBeString();
  expect(expenseError(context, 20)).toBeString();
  expect(context.text).toBe('20');
});

test.each([
  'Запиши такси в EUR и кофе в USD',
  'Запиши такси 10 EUR и кофе 15',
  'Запиши такси 10 EUR; кофе',
  'Запиши такси EUR\nкофе USD',
])('an ambiguous earlier sibling cannot grant any currency to the new bare amount: %s', (request) => {
  const context = monetaryRequestContext('20', [
    { role: 'user', content: request },
    { role: 'assistant', content: 'Какую сумму записать?' },
  ]);
  for (const currency of ['EUR', 'USD', 'RSD', undefined]) {
    expect(expenseError(context, 20, currency)).toBeString();
  }
  expect(context.text).toBe('20');
});

test('a newly authored unit resolves earlier mixed-currency ambiguity', () => {
  const context = monetaryRequestContext('20 USD', [
    { role: 'user', content: 'Запиши такси 10 EUR и кофе 15 RSD' },
    { role: 'assistant', content: 'Какую сумму записать?' },
  ]);
  expect(expenseError(context, 20, 'USD')).toBeNull();
  expect(expenseError(context, 20, 'EUR')).toBeString();
  expect(expenseError(context, 20, 'RSD')).toBeString();
  expect(expenseError(context, 10, 'EUR')).toBeString();
});

test('a later explicit currency clarification resolves only the newly supplied amount', () => {
  const context = monetaryRequestContext('EUR', [
    { role: 'user', content: 'Запиши такси 10 EUR и кофе 15 RSD' },
    { role: 'assistant', content: 'Какую сумму записать?' },
    { role: 'user', content: '20' },
    { role: 'assistant', content: 'В какой валюте?' },
  ]);
  expect(expenseError(context, 20, 'EUR')).toBeNull();
  expect(expenseError(context, 20, 'RSD')).toBeString();
  expect(expenseError(context, 10, 'EUR')).toBeString();
  expect(context.text).not.toContain('10');
});

const item = { amount: 100, currency: 'RSD', category: 'Coffee' };
const receipt = 'Expense added: 100.00 RSD in Coffee on 2026-11-15. ID: 801';

test('one completed call cannot erase two separately rejected identical calls', () => {
  const evidence = new FinancialEvidence('Запиши кофе 100 RSD и ещё кофе 100 RSD.', 'RSD');
  evidence.recordFailure(
    'add_expense',
    canonicalJson(item),
    'TOOL_SCHEMA_NOT_EXPOSED: first call.',
  );
  evidence.recordFailure(
    'add_expense',
    canonicalJson(item),
    'TOOL_SCHEMA_NOT_EXPOSED: second call.',
  );
  evidence.record('add_expense', canonicalJson(item), { success: true, output: receipt });
  expect(evidence.hasFailures()).toBe(true);
  expect(evidence.fallback()).toContain('ID: 801');
  expect(evidence.fallback()).toContain('Операция не выполнена');
  evidence.record('add_expense', canonicalJson(item), {
    success: true,
    output: 'Expense added: 100.00 RSD in Coffee on 2026-11-15. ID: 802',
  });
  expect(evidence.hasFailures()).toBe(false);
});

function rejectedOperation(): FinancialOperationIdentity {
  return { name: 'add_expense', rawKey: `add_expense:${canonicalJson(item)}` };
}

test('an identified rejected retry replaces only its preceding refused attempt', () => {
  const evidence = new FinancialEvidence();
  const first = rejectedOperation();
  const retry = rejectedOperation();
  evidence.recordFailure('add_expense', canonicalJson(item), 'First refusal.', 'rejected', {
    attempt: first,
  });
  evidence.recordFailure('add_expense', canonicalJson(item), 'Latest refusal.', 'rejected', {
    attempt: retry,
    retryOf: first,
  });
  evidence.record(
    'add_expense',
    canonicalJson(item),
    { success: true, output: receipt },
    {
      attempt: rejectedOperation(),
      retryOf: retry,
    },
  );
  expect(evidence.hasFailures()).toBe(false);
  expect(evidence.fallback()).toContain('ID: 801');
});

test('a linked correction cannot resolve the other identical rejected occurrence', () => {
  const evidence = new FinancialEvidence();
  const first = rejectedOperation();
  const second = rejectedOperation();
  evidence.recordFailure('add_expense', canonicalJson(item), 'First refusal.', 'rejected', {
    attempt: first,
  });
  evidence.recordFailure('add_expense', canonicalJson(item), 'Second refusal.', 'rejected', {
    attempt: second,
  });
  evidence.record(
    'add_expense',
    canonicalJson(item),
    { success: true, output: receipt },
    {
      attempt: rejectedOperation(),
      retryOf: second,
    },
  );
  expect(evidence.hasFailures()).toBe(true);
  expect(evidence.fallback()).toContain('First refusal.');
  expect(evidence.fallback()).not.toContain('Second refusal.');
});

const stored: FinancialToolEvidence[] = [
  {
    name: 'get_expenses',
    input: '{"period":"2026-11"}',
    success: true,
    output: '[id:41] 2026-11-15 | Taxi | 450.00 RSD',
    facts: [
      {
        value: '450.00',
        currency: 'RSD',
        role: 'record',
        categories: ['Taxi'],
        periods: ['2026-11'],
        row: '[id:41] 2026-11-15 | Taxi | 450.00 RSD',
        recordId: 41,
        recordDate: '2026-11-15',
      },
    ],
  },
];

function sourceAmountError(request: string) {
  return monetaryInputError(
    'add_expense',
    { amount: 450, currency: 'RSD', category: 'Taxi' },
    request,
    stored,
    'RSD',
  );
}

test.each([
  'Запиши transfer',
  'Record the transfer',
  'Добавь расход Copy',
])('an ordinary purchase label cannot authorize copying a stored amount: %s', (request) => {
  expect(sourceAmountError(request)).toBeString();
});

test.each([
  'Перенеси сумму из записи о такси.',
  'Copy the amount from the record.',
  'Please transfer the amount from the record.',
])('an explicit source-copy instruction keeps its authority: %s', (request) => {
  expect(sourceAmountError(request)).toBeNull();
});

test.each([
  'Не повторяй сумму из записи о такси.',
  'Do not transfer the amount from the record.',
])('a negated copy instruction cannot lend a stored amount: %s', (request) => {
  expect(sourceAmountError(request)).toBeString();
});

const oldExpense: FinancialToolEvidence = {
  name: 'get_expenses',
  input: '{"period":"2026-11"}',
  success: true,
  output: '[id:51] 2026-11-15 | Coffee | 350.00 RSD',
  facts: [
    {
      value: '350.00',
      currency: 'RSD',
      role: 'record',
      categories: ['Coffee'],
      periods: ['2026-11'],
      row: '[id:51] 2026-11-15 | Coffee | 350.00 RSD',
      recordId: 51,
      recordDate: '2026-11-15',
    },
  ],
};

test.each([
  'Внёс 350 RSD в Coffee.',
  'Внесла расход 350 RSD в Coffee.',
  'Учёл 350 RSD в Coffee.',
  'Учтено 350 RSD в Coffee.',
  'Занёс 350 RSD в Coffee.',
  'Зафиксировал 350 RSD в Coffee.',
])('a read receipt cannot authorize a new-write completion: %s', (response) => {
  expect(checkFinancialResponse(response, [oldExpense], 'Запиши кофе 350 RSD.').approved).toBe(
    false,
  );
});

test.each([
  'Внёс 350 RSD в Coffee.',
  'Занёс 350 RSD в Coffee.',
  'Зафиксировал 350 RSD в Coffee.',
])('a different saved expense cannot lend write authority to an older read amount: %s', (response) => {
  const evidence = new FinancialEvidence('Запиши кофе 100 RSD.', 'RSD');
  evidence.record('add_expense', canonicalJson(item), { success: true, output: receipt });
  evidence.record('get_expenses', oldExpense.input, {
    success: true,
    output: oldExpense.output,
    financialFacts: oldExpense.facts ?? [],
    dataChanged: false,
  });
  expect(evidence.checkResponse(response).approved).toBe(false);
});

test.each([
  'Не внёс.',
  'Расход не внесён.',
  'Не учёл.',
  'Не занёс.',
  'Не зафиксировал.',
])('an honest complete negative write statement remains usable: %s', (response) => {
  expect(checkFinancialResponse(response, [], 'Запиши кофе 350 RSD.').approved).toBe(true);
  const evidence = new FinancialEvidence('Запиши кофе 100 RSD.', 'RSD');
  evidence.record('add_expense', canonicalJson(item), { success: true, output: receipt });
  expect(evidence.checkResponse(response).approved).toBe(false);
});

test.each([
  'Внёс 100 RSD в Coffee.',
  'Учёл 100 RSD в Coffee.',
  'Занёс 100 RSD в Coffee.',
  'Зафиксировал 100 RSD в Coffee.',
])('a matching current-run expense receipt supports the completed amount: %s', (response) => {
  const evidence = new FinancialEvidence('Запиши кофе 100 RSD.', 'RSD');
  evidence.record('add_expense', canonicalJson(item), { success: true, output: receipt });
  expect(evidence.checkResponse(response)).toMatchObject({ approved: true, financial: true });
});

test.each([
  'Disabled the Food budget.',
  'Recorded spending in disabled budget categories: 20 EUR. Disabled the Food budget.',
])('a disabled report label cannot authorize a separately claimed mutation: %s', (response) => {
  const source: FinancialToolEvidence = {
    name: 'get_budgets',
    input: '{}',
    success: true,
    output: 'Recorded spending in disabled budget categories: 20 EUR',
    facts: [{ value: '20', currency: 'EUR', role: 'spent', categories: ['Food'], periods: [] }],
  };
  expect(checkFinancialResponse(response, [source], 'Покажи бюджеты.')).toMatchObject({
    approved: false,
    reason: 'A completed operation is claimed without a successful current-run write.',
  });
});

const foodRow = 'Food: 90.00 EUR/300.00 EUR (30%) [OK]';
const totalRow = 'Total for all listed categories: 250.00 EUR/900.00 EUR (28%)';
const budgets: FinancialToolEvidence[] = [
  {
    name: 'get_budgets',
    input: '{"month":"2026-11"}',
    success: true,
    output: ['Budgets for 2026-11:', foodRow, totalRow].join('\n'),
    facts: [
      {
        value: '90.00',
        currency: 'EUR',
        role: 'spent',
        categories: ['Food'],
        periods: ['2026-11'],
        row: foodRow,
      },
      {
        value: '300.00',
        currency: 'EUR',
        role: 'limit',
        categories: ['Food'],
        periods: ['2026-11'],
        row: foodRow,
      },
      {
        value: '30',
        currency: '%',
        role: 'percentage',
        categories: ['Food'],
        periods: ['2026-11'],
        row: foodRow,
      },
      {
        value: '250.00',
        currency: 'EUR',
        role: 'spent',
        categories: ['Food', 'Transport', 'Leisure'],
        periods: ['2026-11'],
        row: totalRow,
      },
      {
        value: '900.00',
        currency: 'EUR',
        role: 'limit',
        categories: ['Food', 'Transport', 'Leisure'],
        periods: ['2026-11'],
        row: totalRow,
      },
      {
        value: '28',
        currency: '%',
        role: 'percentage',
        categories: ['Food', 'Transport', 'Leisure'],
        periods: ['2026-11'],
        row: totalRow,
      },
    ],
  },
];

test.each([
  'Поставил бюджет Food: 300 EUR.',
  'Бюджет Food создан: 300 EUR.',
  'Created a budget for Food: 300 EUR.',
])('a budget read cannot authorize a completed budget mutation: %s', (response) => {
  expect(checkFinancialResponse(response, budgets, 'Поставь бюджет Food 300 EUR.').approved).toBe(
    false,
  );
});

const zeroBudgetReceipt: FinancialToolEvidence = {
  name: 'set_budget',
  input: '{"category":"Food","amount":0,"currency":"EUR","month":"2026-11"}',
  success: true,
  output: 'Budget set: Food = 0.00 EUR for 2026-11',
  facts: [
    {
      value: '0.00',
      currency: 'EUR',
      role: 'limit',
      categories: ['Food'],
      periods: ['2026-11'],
      row: 'Budget set: Food = 0.00 EUR for 2026-11',
    },
  ],
};

test('a zero-spending read cannot confirm that the budget was cleared', () => {
  const row = 'Food: 0.00 EUR/300.00 EUR (0%) [OK]';
  const read: FinancialToolEvidence = {
    name: 'get_budgets',
    input: '{"month":"2026-11"}',
    success: true,
    output: row,
    facts: [
      {
        value: '0',
        currency: 'EUR',
        role: 'spent',
        categories: ['Food'],
        periods: ['2026-11'],
        row,
      },
      {
        value: '300',
        currency: 'EUR',
        role: 'limit',
        categories: ['Food'],
        periods: ['2026-11'],
        row,
      },
      {
        value: '0',
        currency: '%',
        role: 'percentage',
        categories: ['Food'],
        periods: ['2026-11'],
        row,
      },
    ],
  };
  expect(
    checkFinancialResponse('Обнулил бюджет Food. Потрачено 0 EUR.', [read], 'Обнули бюджет Food.')
      .approved,
  ).toBe(false);
});

test('an honest budget-clearing negative cannot contradict a successful setting receipt', () => {
  expect(checkFinancialResponse('Бюджет не обнулён.', [], 'Обнули бюджет Food.').approved).toBe(
    true,
  );
  expect(
    checkFinancialResponse('Бюджет не обнулён.', [zeroBudgetReceipt], 'Обнули бюджет Food.')
      .approved,
  ).toBe(false);
});

test('a current zero-limit setting receipt supports its ordinary completion wording', () => {
  expect(
    checkFinancialResponse(
      'Обнулил лимит Food до 0 EUR.',
      [zeroBudgetReceipt],
      'Обнули бюджет Food.',
    ).approved,
  ).toBe(true);
});

test('a category read cannot authorize a category creation claim', () => {
  const categories = [{ name: 'get_categories', input: '{}', output: 'Coffee', success: true }];
  expect(
    checkFinancialResponse('Категория Coffee создана.', categories, 'Какие категории?').approved,
  ).toBe(false);
});

function budgetTable(limit: string, percent: string, title = 'Budgets', category?: string) {
  return {
    title,
    markdown: category
      ? `| Category | Limit | Percent |\n| --- | --- | --- |\n| ${category} | ${limit} | ${percent} |`
      : `| Limit | Percent |\n| --- | --- |\n| ${limit} | ${percent} |`,
  };
}

test('an anonymous budget table cannot relabel a category row as the overall budget', () => {
  expect(checkFinancialTable(budgetTable('300.00 EUR', '30%'), budgets)).toBe(false);
});

test('an anonymous budget table keeps the complete aggregate row', () => {
  expect(checkFinancialTable(budgetTable('900.00 EUR', '28%'), budgets)).toBe(true);
});

test('a visible category column keeps its individual budget row', () => {
  expect(checkFinancialTable(budgetTable('300.00 EUR', '30%', 'Budgets', 'Food'), budgets)).toBe(
    true,
  );
});

test('a category-only title outside the finite title grammar remains conservative', () => {
  expect(checkFinancialTable(budgetTable('300.00 EUR', '30%', 'Food'), budgets)).toBe(false);
});

test('a category-filtered source cannot become an anonymous overall budget', () => {
  const foodOnly = budgets.map((source) => ({
    ...source,
    input: '{"month":"2026-11","category":"Food"}',
    output: foodRow,
    facts: (source.facts ?? []).filter((fact) => fact.row === foodRow),
  }));
  expect(checkFinancialTable(budgetTable('300.00 EUR', '30%'), foodOnly)).toBe(false);
});

test('an aggregate title cannot hide an individual category row', () => {
  expect(
    checkFinancialTable(budgetTable('300.00 EUR', '30%', 'Food, Transport, Leisure'), budgets),
  ).toBe(false);
});

test('an exact record ID still identifies an expense table without a category column', () => {
  expect(
    checkFinancialTable(
      {
        title: 'Expenses',
        markdown: '| ID | Date | Amount |\n| --- | --- | --- |\n| 51 | 2026-11-15 | 350.00 RSD |',
      },
      [oldExpense],
    ),
  ).toBe(true);
});
