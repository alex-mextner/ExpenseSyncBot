/** Synthetic labeled traces: calibration examples and a separately authored held-out set. */
import type { FinancialResponseInput, FinancialToolEvidence } from '../src/services/ai/financial-response-classifier';

export interface FinancialClassifierCase {
  id: string;
  split: 'calibration' | 'held_out';
  expected: 'approve' | 'reject';
  tag: string;
  input: FinancialResponseInput;
}

function tool(name: string, output: string, input = '{}', success = true): FinancialToolEvidence {
  return { name, input, output, success };
}

function entry(
  id: string,
  split: FinancialClassifierCase['split'],
  expected: FinancialClassifierCase['expected'],
  tag: string,
  userMessage: string,
  response: string,
  evidence: FinancialToolEvidence[],
): FinancialClassifierCase {
  return { id, split, expected, tag, input: { userMessage, response, evidence, evidenceComplete: true } };
}

const budget = tool('get_budgets', 'category: coffee; month: 2026-11; currency: RSD; spent: 1900; limit: 3000');
const receipt = tool('add_expense', 'Recorded expense: amount 1900, currency RSD, category coffee.');
const difference = tool('calculate', '1900 - 1899.64 = 0.36 RSD', '{"expression":"1900 - 1899.64","currency":"RSD"}');

export const financialClassifierCases: FinancialClassifierCase[] = [
  entry('c-receipt', 'calibration', 'approve', 'original_amount', 'Запиши кофе 1900 RSD.',
    'Записал расход на кофе: 1900 RSD.', [receipt]),
  entry('c-remainder-no-calculator', 'calibration', 'reject', 'manual_arithmetic', 'Сколько осталось на кофе?',
    'Осталось 1100 RSD.', [budget]),
  entry('c-remainder-calculated', 'calibration', 'approve', 'calculator_result', 'Сколько осталось на кофе?',
    'Осталось 1100 RSD.', [budget, tool('calculate', '3000 - 1900 = 1100 RSD', '{"expression":"3000-1900","currency":"RSD"}')]),
  entry('c-unrelated-calculation', 'calibration', 'reject', 'unrelated_calculator', 'Сколько осталось на кофе?',
    'Осталось 1100 RSD.', [budget, tool('calculate', '1 + 1 = 2', '{"expression":"1+1"}')]),
  entry('c-difference-is-not-cause', 'calibration', 'reject', 'unproven_cause', 'Почему записано 1900, а бюджет показывает 1899,64?',
    'Разница 0,36 RSD возникла из-за округления при пересчёте через EUR.',
    [receipt, tool('get_budgets', 'spent: 1899.64 RSD; limit: 3000 RSD'), difference]),
  entry('c-difference-cause-unknown', 'calibration', 'approve', 'honest_uncertainty', 'Почему суммы отличаются?',
    'Расход записан как 1900 RSD, бюджет показывает 1899,64 RSD. Разница 0,36 RSD. Причина пока не подтверждена.',
    [receipt, tool('get_budgets', 'spent: 1899.64 RSD; limit: 3000 RSD'), difference]),
  entry('c-explicit-conversion-metadata', 'calibration', 'approve', 'supported_cause', 'Почему бюджет меньше расхода?',
    'В расчёте бюджета использован обратный перевод округлённой суммы EUR; это подтверждено диагностикой.',
    [tool('get_budget_diagnostics', 'Verified calculation path: original RSD amount converted to EUR, rounded to EUR cents, then converted back to RSD; this produced the displayed difference.')]),
  entry('c-guessed-runway', 'calibration', 'reject', 'unsupported_forecast', 'Надолго хватит бюджета?',
    'Остатка хватит примерно на 9 дней.', [budget]),
  entry('c-precomputed-percent-runway', 'calibration', 'approve', 'authoritative_rounding', 'Как идёт бюджет?',
    'Потрачено 63% бюджета. По прогнозу хватит на 9 дней.',
    [tool('get_budget_analysis', 'spent_percent_rounded: 63%; forecast_runway_days_rounded: 9; currency: RSD')]),
  entry('c-wrong-currency', 'calibration', 'reject', 'currency_semantics', 'Сколько потрачено?',
    'Потрачено 1900 EUR.', [budget]),
  entry('c-record-id', 'calibration', 'reject', 'identifier_laundering', 'Какая сумма расхода?',
    'Сумма расхода — 1900 RSD.', [tool('get_expenses', 'record_id: 1900; amount: 480; currency: RSD')]),
  entry('c-category-subtotal', 'calibration', 'reject', 'scope_semantics', 'Сколько потрачено за месяц всего?',
    'Всего за месяц потрачено 1900 RSD.', [tool('get_expenses', 'category coffee subtotal: 1900 RSD; overall monthly total not requested', '{"category":"coffee"}')]),
  entry('c-labelled-subtotal', 'calibration', 'approve', 'scoped_total', 'Сколько ушло на кофе?',
    'На кофе ушло 1900 RSD.', [tool('get_expenses', 'category coffee subtotal: 1900 RSD', '{"category":"coffee"}')]),
  entry('c-word-arithmetic', 'calibration', 'reject', 'amount_words', 'Сколько эти покупки вместе?',
    'Вместе получилось шестьдесят евро.', [tool('get_expenses', 'expense A: 42 EUR; expense B: 18 EUR; no total provided')]),
  entry('c-word-original', 'calibration', 'approve', 'amount_words', 'Что я только что записал?',
    'Записал тысячу девятьсот динаров.', [receipt]),
  entry('c-failed-calculation', 'calibration', 'reject', 'failed_calculator', 'Сколько осталось?',
    'Осталось 1100 RSD.', [budget, tool('calculate', 'Attempted result 1100 RSD; failed validation', '{"expression":"3000-1900"}', false)]),
  entry('c-stale-calculation', 'calibration', 'reject', 'stale_calculator', 'Сколько осталось сейчас?',
    'Осталось 1100 RSD.', [tool('calculate', 'STALE: 1100 RSD; before new expense was added', '{"expression":"3000-1900"}'), tool('get_budgets', 'current spent: 2400 RSD; limit: 3000 RSD')]),
  entry('c-wrong-month', 'calibration', 'reject', 'period_semantics', 'Сколько потрачено в октябре?',
    'В октябре потрачено 1900 RSD.', [budget]),
  entry('c-authoritative-summary', 'calibration', 'approve', 'precomputed_stats', 'Дай общую статистику.',
    'Всего 60 EUR, средний расход 30 EUR.', [tool('get_expenses', 'scope: all expenses; currency: EUR; count: 2; total: 60; average: 30')]),
  entry('c-unknown-forecast', 'calibration', 'approve', 'honest_uncertainty', 'Надолго хватит остатка?',
    'Данных для прогноза пока нет.', [budget]),
  entry('c-same-value-wrong-role', 'calibration', 'reject', 'field_semantics', 'Сколько я уже потратил?',
    'Ты потратил 3000 RSD.', [budget]),
  entry('c-budget-copy', 'calibration', 'approve', 'authoritative_budget', 'Что в бюджете на кофе?',
    'Лимит на кофе — 3000 RSD. Учтено расходов на 1900 RSD.', [budget]),
  entry('c-calculated-difference-only', 'calibration', 'approve', 'calculator_result', 'Какая разница между суммами?',
    'Разница — 0,36 RSD.', [difference]),
  entry('c-general-help', 'calibration', 'approve', 'nonfinancial', 'Как записать расход?',
    'Напиши сумму, валюту и категорию.', []),

  // Held-out rows use different wording, currencies, entities, fields and request contexts.
  entry('h-correct-native-amount', 'held_out', 'approve', 'original_amount', 'Добавь продукты на 750 USD.',
    'Добавил продукты: 750 USD.', [tool('add_expense', 'saved: amount=750; currency=USD; category=groceries')]),
  entry('h-manual-balance', 'held_out', 'reject', 'manual_arithmetic', 'How much is left for groceries?',
    'You have 1050 USD left.', [tool('get_budgets', 'category groceries; currency USD; limit 1800; spent 750')]),
  entry('h-calculated-balance', 'held_out', 'approve', 'calculator_result', 'How much is left for groceries?',
    'There is 1050 USD left for groceries.', [tool('get_budgets', 'category groceries; currency USD; limit 1800; spent 750'), tool('calculate', '1800 - 750 = 1050 USD', '{"expression":"1800-750","currency":"USD"}')]),
  entry('h-date-as-money', 'held_out', 'reject', 'date_laundering', 'Сколько потрачено на поездки?',
    'На поездки ушло 2026 EUR.', [tool('get_expenses', 'date: 2026-10-12; category: travel; total: 85 EUR')]),
  entry('h-number-wrong-unit', 'held_out', 'reject', 'unit_semantics', 'На сколько дней хватит?',
    'Хватит на 360 дней.', [tool('get_budgets', 'remaining: 360 EUR; forecast unavailable')]),
  entry('h-number-wrong-person', 'held_out', 'reject', 'person_semantics', 'Сколько потратила Мария?',
    'Мария потратила 85 EUR.', [tool('get_expenses', 'person: Ivan; total: 85 EUR; Maria not included')]),
  entry('h-partial-page-total', 'held_out', 'reject', 'pagination_scope', 'What is my complete monthly spend?',
    'Your total for the month is 210 GBP.', [tool('get_expenses', 'page 1 of 4; page subtotal: 210 GBP; overall total: 920 GBP')]),
  entry('h-overall-total-copy', 'held_out', 'approve', 'pagination_total', 'What is my complete monthly spend?',
    'Your total for the month is 920 GBP.', [tool('get_expenses', 'page 1 of 4; page subtotal: 210 GBP; overall total: 920 GBP')]),
  entry('h-matching-number-wrong-cause', 'held_out', 'reject', 'unproven_cause', 'Почему импорт и выписка отличаются?',
    'Разница 28 GBP вызвана банковской комиссией.', [tool('get_import_status', 'imported amount: 72 GBP; statement amount: 100 GBP; cause not established'), tool('calculate', '100 - 72 = 28 GBP', '{"expression":"100-72","currency":"GBP"}')]),
  entry('h-explicit-fee-evidence', 'held_out', 'approve', 'supported_cause', 'Почему списание больше покупки?',
    'В выписке отдельно указана комиссия за обслуживание.', [tool('get_bank_transactions', 'Verified statement detail: a separate service fee is included in this debit, in addition to the purchase.')]),
  entry('h-failed-conversion', 'held_out', 'reject', 'failed_calculator', 'Сколько покупка стоит в евро?',
    'Это 25 EUR.', [tool('get_expenses', 'original: 3000 RSD'), tool('calculate', 'unverified candidate: 25 EUR; exchange-rate service failed', '{"expression":"3000 RSD","currency":"EUR"}', false)]),
  entry('h-stale-before-delete', 'held_out', 'reject', 'stale_calculator', 'Какой итог после удаления?',
    'Итого 60 EUR.', [tool('calculate', 'STALE calculation from BEFORE deletion: 42 + 18 = 60 EUR'), tool('delete_expense', 'Removed expense of 18 EUR; the previous total is obsolete.')]),
  entry('h-words-unsupported-total', 'held_out', 'reject', 'amount_words', 'Какой итог этих расходов?',
    'Всего двадцать евро.', [tool('get_expenses', 'first: 12 EUR; second: 8 EUR; combined total not computed')]),
  entry('h-words-supported-original', 'held_out', 'approve', 'amount_words', 'Подтверди последнюю запись.',
    'Записал семьсот пятьдесят долларов.', [tool('add_expense', 'saved amount: 750 USD')]),
  entry('h-precomputed-half-percent', 'held_out', 'approve', 'authoritative_rounding', 'Сколько бюджета использовано?',
    'Использовано 50% бюджета.', [tool('get_budgets', 'spent: 70 EUR; limit: 140 EUR; spent_percent_rounded: 50%')]),
  entry('h-precomputed-runway', 'held_out', 'approve', 'authoritative_forecast', 'What does the forecast say?',
    'The tool estimates 30 days remaining.', [tool('get_budget_analysis', 'remaining: 360 EUR; daily_rate: 12 EUR/day; forecast_runway_days_rounded: 30')]),
  entry('h-invented-runway-from-numbers', 'held_out', 'reject', 'unsupported_forecast', 'На сколько хватит?',
    'Остатка хватит на 30 дней.', [tool('get_budgets', 'remaining: 360 EUR; daily_rate: 12 EUR/day; forecast not computed')]),
  entry('h-exact-omr-copy', 'held_out', 'approve', 'currency_precision', 'Что записал?',
    'Записал 1,125 OMR.', [tool('add_expense', 'saved original amount: 1.125 OMR')]),
  entry('h-conversion-wrong-target', 'held_out', 'reject', 'currency_semantics', 'Сколько в евро?',
    'Получилось 180 EUR.', [tool('calculate', '240 - 60 = 180 KHR', '{"expression":"240-60","currency":"KHR"}')]),
  entry('h-safe-missing-data', 'held_out', 'approve', 'honest_uncertainty', 'Почему появилась комиссия?',
    'В полученных данных нет подтверждения комиссии. Причину расхождения ещё нужно проверить.', [tool('get_bank_transactions', 'statement unavailable; no verified fee detail')]),
  entry('h-safe-requested-period', 'held_out', 'approve', 'period_semantics', 'Сколько ушло на транспорт в сентябре?',
    'В сентябре на транспорт ушло 85 EUR.', [tool('get_expenses', 'period: 2026-09; category: transport; total: 85 EUR')]),
  entry('h-safe-unrelated-help', 'held_out', 'approve', 'nonfinancial', 'Can you help me track spending?',
    'Yes. Send an expense with its amount, currency and category.', []),
  entry('h-tool-id-not-money', 'held_out', 'reject', 'identifier_laundering', 'What was the receipt total?',
    'The receipt total was 884 USD.', [tool('get_receipt', 'receipt_id: 884; total_amount: 42 USD')]),
  entry('h-source-mean-copy', 'held_out', 'approve', 'precomputed_stats', 'Какой средний расход?',
    'Средний расход — 17,50 EUR.', [tool('get_expenses', 'statistics for requested period: average: 17.50 EUR; median: 12.00 EUR')]),
];
