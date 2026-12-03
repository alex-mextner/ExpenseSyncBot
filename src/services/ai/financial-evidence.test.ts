/** Provenance counterexamples: equal digits never prove equal financial meaning. */
import { describe, expect, test } from 'bun:test';
import {
  checkFinancialResponse,
  FinancialEvidence,
  type FinancialToolEvidence,
} from './financial-evidence';

function evidence(name: string, output: string, input = '{}'): FinancialToolEvidence {
  return { name, output, input, success: true };
}
const delivery = evidence(
  'get_budgets',
  'Доставка: 1900.00 RSD/3000.00 RSD (63%) [OK] | remaining: 1100.00 RSD | burn: 126.67 RSD/day, projected: 1900.00 RSD, runway: 9d',
  '{"category":"Доставка","month":"2026-11"}',
);

describe('financial evidence guard', () => {
  test.each([
    ['known amount has wrong role', 'Осталось 1900 RSD.', [delivery]],
    ['known amount has wrong currency', 'Осталось 1100 EUR.', [delivery]],
    ['spelled-out remaining amount', 'Осталось сто рублей.', [delivery]],
    ['bare arithmetic', '2 + 2 = 4.', []],
    ['bare uncomputed result', '1100', []],
    ['uncomputed unit-free ratio', 'Траты в 3.75x выше среднего.', []],
    ['uncovered number next to a grounded amount', 'Записал 1900 RSD, осталось 1100.', [delivery]],
    ['spelled-out forecast', 'Хватит примерно на девять дней.', []],
    ['invented causal mechanism', 'Из-за округления EUR остаток уменьшился.', [delivery]],
    [
      'invented record date',
      'Записал 1900 RSD, дата 2026-11-16.',
      [evidence('add_expense', 'Expense added: 1900.00 RSD in Доставка on 2026-11-15. ID: 4242')],
    ],
    [
      'calculation cannot prove a write',
      'Записал 1100 RSD.',
      [evidence('calculate', '1100.00 RSD')],
    ],
    [
      'filtered category is not the overall total',
      'Общий итог: 1900 RSD.',
      [evidence('get_expenses', 'Total: 1900.00 RSD', '{"category":"Доставка"}')],
    ],
    [
      'the same number from another month',
      'Итого за ноябрь: 100 EUR.',
      [
        evidence(
          'get_expenses',
          'Period: 2026-10-01 to 2026-10-31\nTotal: 100.00 EUR',
          '{"period":"2026-10"}',
        ),
      ],
    ],
    ['Unicode digit compatibility', 'Осталось ４４４４ RSD.', [delivery]],
  ])('rejects %s', (_label, response, source) => {
    expect(checkFinancialResponse(response, source).approved).toBe(false);
  });

  test('a final detail page cannot be presented as the complete total', () => {
    const sources = [
      evidence(
        'get_expenses',
        'Showing 20-20 of 20 expenses (page 20 of 20)\nTotal for all 20 expenses: 3000.00 EUR\n[id:20] 2026-11-15 | Food | 100.00 EUR',
      ),
      evidence('calculate', '100.00 EUR', '{"expression":"100 EUR"}'),
    ];
    expect(checkFinancialResponse('Итого: 100 EUR.', sources).approved).toBe(false);
  });

  test('the tool period can be copied without treating its digits as money', () => {
    expect(checkFinancialResponse('Потрачено за 2026-11: 1900 RSD.', [delivery]).approved).toBe(
      true,
    );
  });

  test('a calculation relabelled as financial context requires semantic verification', () => {
    const result = checkFinancialResponse('Потрачено 1100 RSD.', [
      evidence('calculate', '1100.00 RSD', '{"expression":"3000 RSD - 1900 RSD"}'),
    ]);
    expect(result.ambiguous).toBe(true);
  });

  test('original receipt amounts, date and identifier remain usable', () => {
    expect(
      checkFinancialResponse('Записал 1900 RSD, дата 2026-11-15, ID 4242.', [
        evidence('add_expense', 'Expense added: 1900.00 RSD in Доставка on 2026-11-15. ID: 4242'),
      ]).approved,
    ).toBe(true);
  });

  test('unavailable data is an honest answer without fabricated arithmetic', () => {
    expect(checkFinancialResponse('Остаток пока неизвестен.', []).approved).toBe(true);
  });

  test('a failed mutation invalidates old reads but does not manufacture a receipt', () => {
    const source = new FinancialEvidence();
    source.record('calculate', '{}', { success: true, output: '100.00 RSD' });
    source.record('add_expense', '{}', { success: false, error: 'failed' });
    expect(source.current()).toEqual([]);
  });

  test('a successful write remains once read evidence is invalidated', () => {
    const source = new FinancialEvidence();
    source.record('add_expense', '{}', {
      success: true,
      output: 'Expense added: 1900.00 RSD. ID: 4242',
    });
    source.record('get_budgets', '{}', { success: true, output: 'Total: 1900.00 RSD' });
    source.record('calculate', '{}', { success: true, output: '1100.00 RSD' });
    source.record('get_expenses', '{}', { success: true, output: 'Total: 1900.00 RSD' });
    expect(source.current().map((item) => item.name)).toEqual(['add_expense', 'get_expenses']);
  });
});
