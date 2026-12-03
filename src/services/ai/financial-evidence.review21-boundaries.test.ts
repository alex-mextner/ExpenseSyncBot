/** Source selection, authored clarification and saved receipts retain their actual authority. */
import { expect, test } from 'bun:test';
import { canonicalJson } from './agent-helpers';
import {
  FinancialEvidence,
  type FinancialToolEvidence,
  monetaryInputError,
  monetaryRequestContext,
} from './financial-evidence';
import type { FinancialSourceFact } from './types';

function recordFact(
  recordId: number,
  value: string,
  category: string,
  recordDate: string,
): FinancialSourceFact {
  return {
    value,
    currency: 'RSD',
    role: 'record',
    categories: [category],
    periods: [recordDate.slice(0, 7)],
    recordId,
    recordDate,
    row: '[id:' + recordId + '] ' + recordDate + ' | ' + category + ' | ' + value + ' RSD',
  };
}

const taxiNovember = recordFact(41, '20.00', 'Taxi', '2026-11-15');
const foodNovember = recordFact(42, '30.00', 'Food', '2026-11-15');
const taxiOctober = recordFact(43, '40.00', 'Taxi', '2026-10-15');
const taxiNextDay = recordFact(44, '50.00', 'Taxi', '2026-11-16');

function report(facts: readonly FinancialSourceFact[]): FinancialToolEvidence {
  return {
    name: 'get_expenses',
    input: '{"period":"last_3_months"}',
    success: true,
    output: facts.map((fact) => fact.row).join('\n'),
    facts,
  };
}

const categoryReport = report([taxiNovember, foodNovember]);
const monthReport = report([taxiNovember, foodNovember, taxiOctober]);
const mixedReport = report([taxiNovember, foodNovember, taxiOctober, taxiNextDay]);

function calculation(expression: string, output: string, currency = 'RSD'): FinancialToolEvidence {
  return {
    name: 'calculate',
    input: canonicalJson({ expression, target_currency: currency }),
    success: true,
    output,
  };
}

function writeError(
  request: string,
  amount: number,
  evidence: readonly FinancialToolEvidence[],
  currency = 'RSD',
): string | null {
  return monetaryInputError(
    'add_expense',
    { amount, currency, category: 'Destination' },
    request,
    evidence,
    currency,
  );
}

test.each([
  ['category match', 'Повтори сумму из записи о такси.', 20, categoryReport, true],
  ['other category', 'Повтори сумму из записи о такси.', 30, categoryReport, false],
  [
    'category and month match',
    'Скопируй сумму из записи категории Taxi за 2026-11.',
    20,
    monthReport,
    true,
  ],
  ['other month', 'Скопируй сумму из записи категории Taxi за 2026-11.', 40, monthReport, false],
  [
    'other named category',
    'Скопируй сумму из записи категории Food за 2026-11.',
    20,
    mixedReport,
    false,
  ],
  [
    'named category match',
    'Скопируй сумму из записи категории Food за 2026-11.',
    30,
    mixedReport,
    true,
  ],
  ['date match', 'Скопируй сумму из записи категории Taxi за 2026-11-15.', 20, mixedReport, true],
  ['other date', 'Скопируй сумму из записи категории Taxi за 2026-11-15.', 50, mixedReport, false],
  ['record match', 'Скопируй сумму из записи ID 41.', 20, mixedReport, true],
  ['other record', 'Скопируй сумму из записи ID 41.', 30, mixedReport, false],
  [
    'unknown explicit category',
    'Скопируй сумму из записи категории Medicine.',
    20,
    mixedReport,
    false,
  ],
  [
    'destination category is separate',
    'Copy the amount from the record in category Taxi for 2026-11 into a new expense in Food.',
    20,
    monthReport,
    true,
  ],
  ['no source instruction', 'Запиши новый расход.', 20, mixedReport, false],
] as const)('direct copying keeps the authored source selector: %s', (_label, request, amount, source, allowed) => {
  const error = writeError(request, amount, [source]);
  if (allowed) expect(error).toBeNull();
  else expect(error).toBeString();
});

test.each([
  'Повтори сумму из записи о такси.',
  'Скопируй сумму из записи категории Taxi за 2026-11.',
])('a singular copy cannot choose between matching record identities: %s', (request) => {
  expect(writeError(request, 20, [mixedReport])).toBeString();
});

test('alternate views of one matching record do not make the singular source ambiguous', () => {
  expect(
    writeError('Скопируй сумму из записи категории Taxi за 2026-11.', 20, [
      report([taxiNovember]),
      { ...report([taxiNovember]), input: '{"period":"2026-11","category":"Taxi"}' },
    ]),
  ).toBeNull();
});

test('plural source aggregation retains two distinct stored operands', () => {
  expect(
    writeError('Скопируй сумму из записей категории Taxi.', 40, [
      report([taxiNovember, recordFact(45, '20.00', 'Taxi', '2026-11-15')]),
      calculation('20 RSD + 20 RSD', '40 RSD'),
    ]),
  ).toBeNull();
});

test('identically printed budget rows from different months keep distinct source origins', () => {
  const row = 'Taxi: 0.00 RSD/20.00 RSD';
  const sources: FinancialToolEvidence[] = ['2026-10', '2026-11'].map((month) => ({
    name: 'get_budgets',
    input: canonicalJson({ month }),
    success: true,
    output: row,
    facts: [
      {
        value: '20.00',
        currency: 'RSD',
        role: 'limit',
        categories: ['Taxi'],
        periods: [month],
        row,
      },
    ],
  }));
  expect(
    writeError('Скопируй сумму из отчёта.', 40, [
      ...sources,
      calculation('20 RSD + 20 RSD', '40 RSD'),
    ]),
  ).toBeNull();
});

test('two opaque views of one metric do not create another source operand', () => {
  const source: FinancialToolEvidence = {
    name: 'get_budgets',
    input: '{"month":"2026-11"}',
    success: true,
    output: 'Taxi: 0.00 RSD/20.00 RSD',
    facts: [
      {
        value: '20.00',
        currency: 'RSD',
        role: 'limit',
        categories: ['Taxi'],
        periods: ['2026-11'],
      },
    ],
  };
  expect(
    writeError('Скопируй сумму из отчёта.', 40, [
      source,
      { ...source, input: '{"month":"2026-11","category":"Taxi"}' },
      calculation('20 RSD + 20 RSD', '40 RSD'),
    ]),
  ).toBeString();
});

test('an unresolved explicit source category does not borrow the only returned record', () => {
  expect(
    writeError('Скопируй сумму из записи категории Medicine.', 20, [report([taxiNovember])]),
  ).toBeString();
});

test.each([
  ['matching source', '20 RSD * 2', '40 RSD', 40, true],
  ['other category', '30 RSD * 2', '60 RSD', 60, false],
  ['other month', '40 RSD * 2', '80 RSD', 80, false],
] as const)('derived copying keeps category and month source scope: %s', (_label, expression, output, amount, allowed) => {
  const error = writeError(
    'Скопируй сумму из записи категории Taxi за 2026-11, умноженную на 2, в новый расход.',
    amount,
    [monthReport, calculation(expression, output)],
  );
  if (allowed) expect(error).toBeNull();
  else expect(error).toBeString();
});

test('one stored source occurrence cannot supply two calculator operands', () => {
  expect(
    writeError('Скопируй сумму из записи ID 41.', 40, [
      report([taxiNovember]),
      calculation('20 RSD + 20 RSD', '40 RSD'),
    ]),
  ).toBeString();
});

test('a stored operand cannot be reused through a derived result in the same expression', () => {
  expect(
    writeError('Скопируй сумму из записи ID 41, умноженную на 2.', 60, [
      report([taxiNovember]),
      calculation('20 RSD * 2', '40 RSD'),
      calculation('40 RSD + 20 RSD', '60 RSD'),
    ]),
  ).toBeString();
});

test('two views of the same stored record do not create a second occurrence', () => {
  expect(
    writeError('Скопируй сумму из записи ID 41.', 40, [
      report([taxiNovember]),
      { ...report([taxiNovember]), input: '{"period":"2026-11","category":"Taxi"}' },
      calculation('20 RSD + 20 RSD', '40 RSD'),
    ]),
  ).toBeString();
});

test('distinct stored records with equal amounts remain distinct calculator operands', () => {
  expect(
    writeError('Скопируй сумму из отчёта.', 40, [
      report([taxiNovember, recordFact(45, '20.00', 'Taxi', '2026-11-15')]),
      calculation('20 RSD + 20 RSD', '40 RSD'),
    ]),
  ).toBeNull();
});

test('an authored multiplier may scale a stored amount once', () => {
  expect(
    writeError('Скопируй сумму из записи ID 41, умноженную на 2.', 40, [
      report([taxiNovember]),
      calculation('20 RSD * 2', '40 RSD'),
    ]),
  ).toBeNull();
});

test('equal amounts authored twice remain separate calculator operands', () => {
  expect(
    writeError('Запиши 20 RSD и 20 RSD вместе.', 40, [calculation('20 RSD + 20 RSD', '40 RSD')]),
  ).toBeNull();
});

const categoryThenAmount = [
  { role: 'user', content: 'Запиши расход в EUR' },
  { role: 'assistant', content: 'В какую категорию?' },
  { role: 'user', content: 'Taxi' },
  { role: 'assistant', content: 'Какую сумму записать?' },
];

function clarifiedWrite(
  reply: string,
  history: readonly { role: string; content: string }[],
  amount: number,
  currency: string,
): string | null {
  const context = monetaryRequestContext(reply, history);
  return monetaryInputError(
    'add_expense',
    { amount, currency, category: 'Taxi' },
    context.text,
    [],
    'RSD',
    context.currency,
    context.currencyRequired ?? false,
  );
}

test.each([
  ['authored currency', 'EUR', true],
  ['group fallback', 'RSD', false],
] as const)('an amount after a category reply retains the original denomination: %s', (_label, currency, allowed) => {
  const error = clarifiedWrite('20', categoryThenAmount, 20, currency);
  if (allowed) expect(error).toBeNull();
  else expect(error).toBeString();
});

test('a period clarification in the same chain does not erase the denomination', () => {
  const history = [
    ...categoryThenAmount.slice(0, -1),
    { role: 'assistant', content: 'Какую дату записать?' },
    { role: 'user', content: '2026-11-15' },
    { role: 'assistant', content: 'Какую сумму записать?' },
  ];
  expect(clarifiedWrite('20', history, 20, 'EUR')).toBeNull();
  expect(clarifiedWrite('20', history, 20, 'RSD')).toBeString();
});

test('an earlier explicit currency answer survives a later category and amount clarification', () => {
  const history = [
    { role: 'user', content: 'Запиши расход' },
    { role: 'assistant', content: 'В какой валюте записать?' },
    { role: 'user', content: 'EUR' },
    { role: 'assistant', content: 'В какую категорию?' },
    { role: 'user', content: 'Taxi' },
    { role: 'assistant', content: 'Какую сумму записать?' },
  ];
  expect(clarifiedWrite('20', history, 20, 'EUR')).toBeNull();
  expect(clarifiedWrite('20', history, 20, 'RSD')).toBeString();
});

test('the current explicit amount currency overrides an earlier denomination', () => {
  expect(clarifiedWrite('20 USD', categoryThenAmount, 20, 'USD')).toBeNull();
  expect(clarifiedWrite('20 USD', categoryThenAmount, 20, 'EUR')).toBeString();
  expect(clarifiedWrite('20 USD', categoryThenAmount, 20, 'RSD')).toBeString();
});

test('ambiguous original currencies cannot silently become the group default', () => {
  const history = [
    { role: 'user', content: 'Запиши расход в EUR или USD' },
    ...categoryThenAmount.slice(1),
  ];
  expect(clarifiedWrite('20', history, 20, 'RSD')).toBeString();
  expect(clarifiedWrite('20', history, 20, 'EUR')).toBeString();
});

test('denomination inheritance never restores the replaced amount', () => {
  const history = [
    { role: 'user', content: 'Запиши расход 100 EUR' },
    ...categoryThenAmount.slice(1),
  ];
  expect(clarifiedWrite('20', history, 20, 'EUR')).toBeNull();
  expect(clarifiedWrite('20', history, 100, 'EUR')).toBeString();
  expect(monetaryRequestContext('20', history).text).toBe('20');
});

test('a new explicit request breaks the earlier clarification chain', () => {
  const history = [
    ...categoryThenAmount.slice(0, 2),
    { role: 'user', content: 'Запиши другое в USD' },
    { role: 'assistant', content: 'Какую сумму записать?' },
  ];
  expect(clarifiedWrite('20', history, 20, 'USD')).toBeNull();
  expect(clarifiedWrite('20', history, 20, 'EUR')).toBeString();
});

test.each([
  ['unrecognized question', 'user', 'Taxi', 'Что ты имеешь в виду?'],
  ['cancellation', 'user', 'Не надо', 'В какую категорию?'],
  ['missing raw content', 'user', '', 'В какую категорию?'],
  ['non-user content', 'assistant', 'Taxi', 'В какую категорию?'],
] as const)('currency inheritance stops at a history barrier: %s', (_label, role, content, question) => {
  const history = [
    { role: 'user', content: 'Запиши расход в EUR' },
    { role: 'assistant', content: question },
    { role, content },
    { role: 'assistant', content: 'Какую сумму записать?' },
  ];
  expect(clarifiedWrite('20', history, 20, 'EUR')).toBeString();
});

function categoryEvidence(request: string, operations: readonly ['create' | 'delete', string][]) {
  const evidence = new FinancialEvidence(request, 'RSD');
  for (const [action, name] of operations) {
    evidence.record('manage_category', canonicalJson({ action, name }), {
      success: true,
      output: 'Category "' + name + '" ' + (action === 'create' ? 'created.' : 'deleted.'),
    });
  }
  return evidence;
}

test.each([
  ['creation', 'Создай категорию Food.', 'create', true],
  ['opposite deletion', 'Создай категорию Food.', 'delete', false],
  ['deletion', 'Удали категорию Food.', 'delete', true],
  ['opposite creation', 'Удали категорию Food.', 'create', false],
] as const)('a category acknowledgment requires the requested action: %s', (_label, request, action, allowed) => {
  expect(categoryEvidence(request, [[action, 'Food']]).checkResponse('Готово.').approved).toBe(
    allowed,
  );
});

test.each([
  ['and', 'Создай категорию Food и Taxi.'],
  ['comma', 'Создай категорию Food, Taxi.'],
] as const)('an omitted category verb inherits its action: %s', (_label, request) => {
  expect(
    categoryEvidence(request, [
      ['create', 'Food'],
      ['delete', 'Taxi'],
    ]).checkResponse('Готово.').approved,
  ).toBe(false);
  expect(
    categoryEvidence(request, [
      ['create', 'Food'],
      ['create', 'Taxi'],
    ]).checkResponse('Готово.').approved,
  ).toBe(true);
});

test('an exact factual report of a different completed category action stays visible', () => {
  const evidence = categoryEvidence('Создай категорию Food.', [['delete', 'Food']]);
  expect(evidence.checkResponse('Category "Food" deleted.').approved).toBe(true);
});

const longCategory =
  'Service contract ID: 999 effective 2025-01-02 ' + 'monthly transport account '.repeat(80);
const longReceipt =
  'Expense added: 20.00 RSD (EUR 0.17 EUR) in ' + longCategory + ' on 2026-11-15. ID: 701';

function savedLongReceipt(structured: boolean): FinancialEvidence {
  const evidence = new FinancialEvidence('Запиши расход 20 RSD.', 'RSD');
  evidence.record(
    'add_expense',
    canonicalJson({ amount: 20, currency: 'RSD', category: longCategory, date: '2026-11-15' }),
    {
      success: true,
      output: longReceipt,
      ...(structured
        ? {
            financialFacts: [
              {
                ...recordFact(701, '20.00', longCategory, '2026-11-15'),
                row: longReceipt,
              },
              {
                ...recordFact(701, '0.17', longCategory, '2026-11-15'),
                currency: 'EUR',
                row: longReceipt,
              },
            ],
          }
        : {}),
    },
  );
  return evidence;
}

test.each([
  'fallback',
  'withReceipts',
] as const)('a compact saved receipt uses structured identity through %s', (mode) => {
  const evidence = savedLongReceipt(true);
  const answer = mode === 'fallback' ? evidence.fallback() : evidence.withReceipts('Готово.');
  expect(answer).toContain('20.00 RSD');
  expect(answer).toContain('2026-11-15');
  expect([...answer.matchAll(/\bID:\s*(\d+)\b/g)].map((match) => match[1])).toEqual(['701']);
  expect(answer).not.toContain('2025-01-02');
});

test('a long legacy receipt without structured identity remains a complete quote', () => {
  expect(savedLongReceipt(false).fallback()).toContain(longReceipt);
});

test('an already visible full receipt is not duplicated by its compact form', () => {
  expect(savedLongReceipt(true).withReceipts(longReceipt)).toBe(longReceipt);
});

const firstCalculation = calculation('20 EUR + 5 EUR', '25 EUR', 'EUR');
const dependentCalculation = calculation('25 EUR + 3 EUR', '28 EUR', 'EUR');

function dependentEvidence(): FinancialEvidence {
  const evidence = new FinancialEvidence('Сложи 20 EUR, 5 EUR, 3 EUR и 2 EUR.', 'EUR');
  for (const source of [firstCalculation, dependentCalculation]) {
    evidence.record(source.name, source.input, {
      success: true,
      output: source.output,
      dataChanged: false,
    });
  }
  return evidence;
}

function currentWriteError(evidence: FinancialEvidence, amount: number): string | null {
  return writeError('Сложи 20 EUR, 5 EUR, 3 EUR и 2 EUR.', amount, evidence.current(), 'EUR');
}

test('repeating a prerequisite calculation preserves its supported dependent result', () => {
  const evidence = dependentEvidence();
  const oldPrerequisite = evidence
    .current()
    .find((entry) => entry.input === firstCalculation.input);
  evidence.record('calculate', firstCalculation.input, {
    success: true,
    output: firstCalculation.output,
    dataChanged: false,
  });
  expect(currentWriteError(evidence, 28)).toBeNull();
  expect(evidence.current()).not.toContain(oldPrerequisite);
});

test('later immutable calculations survive invalidation after a prerequisite was repeated', () => {
  const evidence = dependentEvidence();
  evidence.record('calculate', firstCalculation.input, {
    success: true,
    output: firstCalculation.output,
    dataChanged: false,
  });
  const next = calculation('28 EUR + 2 EUR', '30 EUR', 'EUR');
  evidence.record('calculate', next.input, {
    success: true,
    output: next.output,
    dataChanged: false,
  });
  evidence.invalidateMutableReads();
  expect(currentWriteError(evidence, 30)).toBeNull();
});

test.each([
  ['failed', false, undefined],
  ['incompatible currency', true, '25 USD'],
  ['empty result', true, ''],
] as const)('a replaced prerequisite cannot lend obsolete authority: %s', (_label, success, output) => {
  const evidence = dependentEvidence();
  evidence.record('calculate', firstCalculation.input, {
    success,
    ...(output === undefined ? { error: 'Synthetic calculation failed.' } : { output }),
    dataChanged: false,
  });
  expect(currentWriteError(evidence, 28)).toBeString();
});
