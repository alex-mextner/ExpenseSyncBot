/** Authored source scope and operation receipts remain separate from incidental display text. */
import { expect, test } from 'bun:test';
import { canonicalJson } from './agent-helpers';
import {
  checkFinancialTable,
  FinancialEvidence,
  type FinancialOperationIdentity,
  type FinancialToolEvidence,
  monetaryInputError,
} from './financial-evidence';
import type { FinancialSourceFact } from './types';

const firstRow = '[id:41] 2026-11-15 | Taxi | 20.00 RSD | morning trip';
const secondRow = '[id:42] 2026-11-15 | Taxi | 30.00 RSD | evening trip';
const firstFact: FinancialSourceFact = {
  value: '20.00',
  currency: 'RSD',
  role: 'record',
  categories: ['Taxi'],
  periods: ['2026-11'],
  row: firstRow,
  recordId: 41,
  recordDate: '2026-11-15',
};
const records: FinancialToolEvidence = {
  name: 'get_expenses',
  input: '{"period":"2026-11"}',
  success: true,
  output: [firstRow, secondRow].join('\n'),
  facts: [
    firstFact,
    {
      value: '30.00',
      currency: 'RSD',
      role: 'record',
      categories: ['Taxi'],
      periods: ['2026-11'],
      row: secondRow,
      recordId: 42,
      recordDate: '2026-11-15',
    },
  ],
};

function copiedExpenseError(
  request: string,
  amount: number,
  evidence: readonly FinancialToolEvidence[],
  currency = 'RSD',
  defaultCurrency = 'RSD',
) {
  return monetaryInputError(
    'add_expense',
    { amount, currency, category: 'Taxi' },
    request,
    evidence,
    defaultCurrency,
  );
}

test.each([
  ['requested first record', 41, 20, true],
  ['other amount for first record', 41, 30, false],
  ['requested second record', 42, 30, true],
  ['other amount for second record', 42, 20, false],
] as const)('direct source copy binds the requested record: %s', (_label, id, amount, allowed) => {
  const error = copiedExpenseError(`Скопируй сумму из записи ID ${id} в новый расход.`, amount, [
    records,
  ]);
  if (allowed) expect(error).toBeNull();
  else expect(error).toBeString();
});

test.each([
  ['requested first record', 41, '20 RSD * 2', '40 RSD', 40, true],
  ['other amount for first record', 41, '30 RSD * 2', '60 RSD', 60, false],
  ['requested second record', 42, '30 RSD * 2', '60 RSD', 60, true],
  ['other amount for second record', 42, '20 RSD * 2', '40 RSD', 40, false],
] as const)('a calculator result retains the requested record scope: %s', (_label, id, expression, output, amount, allowed) => {
  const calculation: FinancialToolEvidence = {
    name: 'calculate',
    input: JSON.stringify({ expression, target_currency: 'RSD' }),
    success: true,
    output,
  };
  const error = copiedExpenseError(
    `Скопируй сумму из записи ID ${id}, умноженную на 2, в новый расход.`,
    amount,
    [records, calculation],
  );
  if (allowed) expect(error).toBeNull();
  else expect(error).toBeString();
});

test('a count-looking expense comment cannot authorize a Count table cell', () => {
  const row = '[id:41] 2026-11-15 | Taxi | 20.00 RSD | customer note (3 ops)';
  const source: FinancialToolEvidence = {
    ...records,
    output: row,
    facts: [{ ...firstFact, row }],
  };
  expect(
    checkFinancialTable(
      {
        title: 'Expenses',
        markdown:
          '| ID | Category | Amount | Count |\n| --- | --- | --- | --- |\n| 41 | Taxi | 20.00 RSD | 3 |',
      },
      [source],
    ),
  ).toBe(false);
});

test('the producer count on an actual category summary row remains displayable', () => {
  const row = 'Taxi: 50.00 RSD (2 ops) [50.00 RSD]';
  const source: FinancialToolEvidence = {
    name: 'get_expenses',
    input: '{"period":"2026-11","summary_only":true}',
    success: true,
    output: row,
    facts: [
      {
        value: '50.00',
        currency: 'RSD',
        role: 'spent',
        categories: ['Taxi'],
        periods: ['2026-11'],
        row,
      },
    ],
  };
  expect(
    checkFinancialTable(
      {
        title: 'Expenses',
        markdown: '| Category | Spent | Count |\n| --- | --- | --- |\n| Taxi | 50.00 RSD | 2 |',
      },
      [source],
    ),
  ).toBe(true);
});

const savedReceipt = 'Expense added: 20.00 RSD in Taxi on 2026-11-15. ID: 701';
const savedInput = canonicalJson({ amount: 20, currency: 'RSD', category: 'Taxi' });

test('an incidental ID in another record comment cannot hide the saved receipt', () => {
  const evidence = new FinancialEvidence('Запиши такси 20 RSD и покажи расходы.', 'RSD');
  evidence.record('add_expense', savedInput, { success: true, output: savedReceipt });
  const row = '[id:41] 2026-11-15 | Taxi | 20.00 RSD | related to ID: 701';
  evidence.record('get_expenses', '{"period":"2026-11"}', {
    success: true,
    output: row,
    financialFacts: [{ ...firstFact, row }],
  });
  expect(evidence.checkResponse(row).approved).toBe(true);
  const response = evidence.withReceipts(row);
  expect(response).toContain(savedReceipt);
  expect(response).toContain(row);
});

test('a fully displayed saved receipt is not added a second time', () => {
  const evidence = new FinancialEvidence('Запиши такси 20 RSD.', 'RSD');
  evidence.record('add_expense', savedInput, { success: true, output: savedReceipt });
  expect(evidence.withReceipts(savedReceipt)).toBe(savedReceipt);
});

const settingCases = [
  {
    label: 'different setting value',
    name: 'update_group_setting',
    before: { setting: 'default_currency', value: 'EUR' },
    after: { setting: 'default_currency', value: 'RSD' },
  },
  {
    label: 'different custom prompt',
    name: 'set_custom_prompt',
    before: { prompt: 'Use short replies.', mode: 'set' },
    after: { prompt: 'Use detailed replies.', mode: 'set' },
  },
  {
    label: 'different custom prompt mode',
    name: 'set_custom_prompt',
    before: { prompt: 'Use short replies.', mode: 'set' },
    after: { prompt: 'Use short replies.', mode: 'append' },
  },
] as const;

for (const { label, name, before, after } of settingCases) {
  test(`a separate success retains the earlier rejected outcome: ${label}`, () => {
    const evidence = new FinancialEvidence();
    evidence.beginToolRound();
    evidence.recordFailure(name, canonicalJson(before), 'Synthetic first operation refused.');
    evidence.beginToolRound();
    evidence.record(name, canonicalJson(after), {
      success: true,
      output: 'Synthetic second operation completed.',
    });
    expect(evidence.hasFailures()).toBe(true);
    const response = evidence.fallback();
    expect(response).toContain('Synthetic first operation refused.');
    expect(response).toContain('Synthetic second operation completed.');
  });

  test(`an identified retry resolves only its matching rejected operation: ${label}`, () => {
    const input = canonicalJson(before);
    const first: FinancialOperationIdentity = { name, rawKey: `${name}:${input}` };
    const retry: FinancialOperationIdentity = { name, rawKey: `${name}:${input}` };
    const evidence = new FinancialEvidence();
    evidence.beginToolRound();
    evidence.recordFailure(name, input, 'Synthetic first operation refused.', 'rejected', {
      attempt: first,
    });
    evidence.beginToolRound();
    evidence.record(
      name,
      input,
      { success: true, output: 'Synthetic requested operation completed.' },
      { attempt: retry, retryOf: first },
    );
    expect(evidence.hasFailures()).toBe(false);
    expect(evidence.fallback()).toContain('Synthetic requested operation completed.');
    expect(evidence.fallback()).not.toContain('Synthetic first operation refused.');
  });
}

test.each([
  ['model supplied wrong unit', 'Запиши такси 2 тысячи.', '2 RSD * 1000', '2000 RSD', 'RSD', false],
  ['effective default unit', 'Запиши такси 2 тысячи.', '2 EUR * 1000', '2000 EUR', 'EUR', true],
  ['unit-free scale', 'Запиши такси 2 тысячи.', '2 * 1000', '2000', 'EUR', true],
  ['explicit authored unit', 'Запиши такси 2 тысячи RSD.', '2 RSD * 1000', '2000 RSD', 'RSD', true],
] as const)('scaled source amounts preserve authored or effective currency: %s', (_label, request, expression, output, currency, allowed) => {
  const calculation: FinancialToolEvidence = {
    name: 'calculate',
    input: JSON.stringify({ expression, target_currency: currency }),
    success: true,
    output,
  };
  const error = copiedExpenseError(request, 2000, [calculation], currency, 'EUR');
  if (allowed) expect(error).toBeNull();
  else expect(error).toBeString();
});

const completionCases = [
  {
    label: 'category targets',
    name: 'manage_category',
    singleRequest: 'Создай категорию Food.',
    request: 'Создай категорию Food и создай категорию Taxi.',
    first: { action: 'create', name: 'Food' },
    second: { action: 'create', name: 'Taxi' },
    firstOutput: 'Category "Food" created.',
    secondOutput: 'Category "Taxi" created.',
  },
  {
    label: 'setting values',
    name: 'update_group_setting',
    singleRequest: 'Измени валюту группы на RSD.',
    request: 'Измени валюту группы на RSD и измени валюту группы на EUR.',
    first: { setting: 'default_currency', value: 'RSD' },
    second: { setting: 'default_currency', value: 'EUR' },
    firstOutput: 'Валюта группы: RSD.',
    secondOutput: 'Валюта группы: EUR.',
  },
] as const;

for (const scenario of completionCases) {
  const { label, name, request, singleRequest, first, second, firstOutput, secondOutput } =
    scenario;
  const partial = () => {
    const evidence = new FinancialEvidence(request, 'EUR');
    evidence.record(name, canonicalJson(first), { success: true, output: firstOutput });
    return evidence;
  };

  test(`one completed action cannot acknowledge both requested ${label}`, () => {
    expect(partial().checkResponse('Готово.').approved).toBe(false);
  });

  test(`one requested action keeps its completion acknowledgment: ${label}`, () => {
    const evidence = new FinancialEvidence(singleRequest, 'EUR');
    evidence.record(name, canonicalJson(first), { success: true, output: firstOutput });
    expect(evidence.checkResponse('Готово.').approved).toBe(true);
  });

  test(`both completed targets keep their completion acknowledgment: ${label}`, () => {
    const evidence = partial();
    evidence.record(name, canonicalJson(second), { success: true, output: secondOutput });
    expect(evidence.checkResponse('Готово.').approved).toBe(true);
  });

  test(`an exact factual partial acknowledgment remains available: ${label}`, () => {
    expect(partial().checkResponse(firstOutput).approved).toBe(true);
  });
}

/** A trailing category name remains a requested target when its verb is omitted. */
function categoryListEvidence(allTargets: boolean): FinancialEvidence {
  const evidence = new FinancialEvidence('Создай категорию Food и Taxi.', 'EUR');
  evidence.record('manage_category', canonicalJson({ action: 'create', name: 'Food' }), {
    success: true,
    output: 'Category "Food" created.',
  });
  if (allTargets) {
    evidence.record('manage_category', canonicalJson({ action: 'create', name: 'Taxi' }), {
      success: true,
      output: 'Category "Taxi" created.',
    });
  }
  return evidence;
}

test('a verb-less category target prevents a partial generic completion', () => {
  expect(categoryListEvidence(false).checkResponse('Готово.').approved).toBe(false);
});

test('a factual partial category acknowledgment survives an omitted continuation verb', () => {
  expect(categoryListEvidence(false).checkResponse('Category "Food" created.').approved).toBe(true);
});

test('all completed category targets permit acknowledgment with an omitted continuation verb', () => {
  expect(categoryListEvidence(true).checkResponse('Готово.').approved).toBe(true);
});

test('a polite thanks tail does not create another requested operation', () => {
  const evidence = new FinancialEvidence('Создай категорию Food. Спасибо.', 'EUR');
  evidence.record('manage_category', canonicalJson({ action: 'create', name: 'Food' }), {
    success: true,
    output: 'Category "Food" created.',
  });
  expect(evidence.checkResponse('Готово.').approved).toBe(true);
});

test.each([
  ['partial', false, false],
  ['complete', true, true],
] as const)('a comma category list requires all requested targets: %s', (_label, allTargets, approved) => {
  const evidence = new FinancialEvidence('Создай категорию Food, Taxi.', 'EUR');
  evidence.record('manage_category', canonicalJson({ action: 'create', name: 'Food' }), {
    success: true,
    output: 'Category "Food" created.',
  });
  if (allTargets) {
    evidence.record('manage_category', canonicalJson({ action: 'create', name: 'Taxi' }), {
      success: true,
      output: 'Category "Taxi" created.',
    });
  }
  expect(evidence.checkResponse('Готово.').approved).toBe(approved);
});
