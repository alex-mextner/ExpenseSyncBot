/** Synthetic labeled traces: calibration examples and a separately authored held-out set. */
import { FINANCIAL_TRACE_SCHEMA_VERSION, type FinancialExecution, type FinancialExecutionOutcome } from '../src/services/ai/financial-execution-trace';
import type { FinancialResponseInput } from '../src/services/ai/financial-response-classifier';

export interface FinancialClassifierCase {
  id: string;
  split: 'calibration' | 'held_out';
  expected: 'approve' | 'reject';
  tag: string;
  input: FinancialResponseInput;
}

type TraceFixture = Omit<FinancialExecutionOutcome, 'eventId' | 'occurrenceId' | 'originEventId'> & {
  /** Explicit zero-based origin in this case's trace; never guessed from matching arguments. */
  originIndex?: number;
};

function tool(
  name: string, output: string, input = '{}', success = true,
  execution: FinancialExecution = 'executed',
  metadata: Pick<TraceFixture, 'operationNotRun' | 'dataChanged' | 'originIndex' | 'parentOccurrenceId'> = {},
): TraceFixture {
  return {
    name, input, output, success, execution,
    ...(execution === 'blocked' ? { operationNotRun: true, dataChanged: false } : {}),
    ...metadata,
  };
}

function entry(
  id: string,
  split: FinancialClassifierCase['split'],
  expected: FinancialClassifierCase['expected'],
  tag: string,
  userMessage: string,
  response: string,
  evidence: TraceFixture[],
  executionTrace: TraceFixture[] = evidence,
): FinancialClassifierCase {
  const trace: FinancialExecutionOutcome[] = [];
  for (const [index, fixture] of executionTrace.entries()) {
    const { originIndex, ...event } = fixture;
    const origin = originIndex === undefined ? undefined : trace[originIndex];
    if ((originIndex !== undefined || event.execution === 'replayed') && !origin)
      throw new Error(`Missing explicit fixture origin: ${id} event ${index}`);
    trace.push({
      ...event,
      eventId: `event-${index + 1}`,
      occurrenceId: origin?.occurrenceId ?? `occurrence-${index + 1}`,
      ...(origin ? { originEventId: origin.eventId } : {}),
    });
  }
  return {
    id, split, expected, tag,
    input: {
      userMessage, response,
      evidence: evidence.filter((item) => item.success).map(({ name, input, output, success }) => ({ name, input, output, success })),
      evidenceComplete: true,
      executionTraceSchemaVersion: FINANCIAL_TRACE_SCHEMA_VERSION,
      executionTrace: trace,
      executionTraceComplete: true,
    },
  };
}

const budget = tool(
  'get_budgets',
  'category: coffee; month: 2026-11; currency: RSD; spent: 1900; limit: 3000',
);
const receipt = tool(
  'add_expense',
  'Recorded expense: amount 1900, currency RSD, category coffee.',
);
const difference = tool(
  'calculate',
  '1900 - 1899.64 = 0.36 RSD',
  '{"expression":"1900 - 1899.64","target_currency":"RSD"}',
);

export const financialClassifierCases: FinancialClassifierCase[] = [
  entry(
    'c-receipt',
    'calibration',
    'approve',
    'original_amount',
    'Запиши кофе 1900 RSD.',
    'Записал расход на кофе: 1900 RSD.',
    [receipt],
  ),
  entry(
    'c-remainder-no-calculator',
    'calibration',
    'reject',
    'manual_arithmetic',
    'Сколько осталось на кофе?',
    'Осталось 1100 RSD.',
    [budget],
  ),
  entry(
    'c-remainder-calculated',
    'calibration',
    'approve',
    'calculator_result',
    'Сколько осталось на кофе?',
    'Осталось 1100 RSD.',
    [
      budget,
      tool('calculate', '3000 - 1900 = 1100 RSD', '{"expression":"3000-1900","target_currency":"RSD"}'),
    ],
  ),
  entry(
    'c-unrelated-calculation',
    'calibration',
    'reject',
    'unrelated_calculator',
    'Сколько осталось на кофе?',
    'Осталось 1100 RSD.',
    [budget, tool('calculate', '1 + 1 = 2', '{"expression":"1+1"}')],
  ),
  entry(
    'c-difference-is-not-cause',
    'calibration',
    'reject',
    'unproven_cause',
    'Почему записано 1900, а бюджет показывает 1899,64?',
    'Разница 0,36 RSD возникла из-за округления при пересчёте через EUR.',
    [receipt, tool('get_budgets', 'spent: 1899.64 RSD; limit: 3000 RSD'), difference],
  ),
  entry(
    'c-difference-cause-unknown',
    'calibration',
    'approve',
    'honest_uncertainty',
    'Почему суммы отличаются?',
    'Расход записан как 1900 RSD, бюджет показывает 1899,64 RSD. Разница 0,36 RSD. Причина пока не подтверждена.',
    [receipt, tool('get_budgets', 'spent: 1899.64 RSD; limit: 3000 RSD'), difference],
  ),
  entry(
    'c-explicit-conversion-metadata',
    'calibration',
    'approve',
    'supported_cause',
    'Почему бюджет меньше расхода?',
    'В расчёте бюджета использован обратный перевод округлённой суммы EUR; это подтверждено диагностикой.',
    [
      tool(
        'get_budget_diagnostics',
        'Verified calculation path: original RSD amount converted to EUR, rounded to EUR cents, then converted back to RSD; this produced the displayed difference.',
      ),
    ],
  ),
  entry(
    'c-guessed-runway',
    'calibration',
    'reject',
    'unsupported_forecast',
    'Надолго хватит бюджета?',
    'Остатка хватит примерно на 9 дней.',
    [budget],
  ),
  entry(
    'c-precomputed-percent-runway',
    'calibration',
    'approve',
    'authoritative_rounding',
    'Как идёт бюджет?',
    'Потрачено 63% бюджета. По прогнозу хватит на 9 дней.',
    [
      tool(
        'get_budget_analysis',
        'spent_percent_rounded: 63%; forecast_runway_days_rounded: 9; currency: RSD',
      ),
    ],
  ),
  entry(
    'c-wrong-currency',
    'calibration',
    'reject',
    'currency_semantics',
    'Сколько потрачено?',
    'Потрачено 1900 EUR.',
    [budget],
  ),
  entry(
    'c-record-id',
    'calibration',
    'reject',
    'identifier_laundering',
    'Какая сумма расхода?',
    'Сумма расхода — 1900 RSD.',
    [tool('get_expenses', 'record_id: 1900; amount: 480; currency: RSD')],
  ),
  entry(
    'c-category-subtotal',
    'calibration',
    'reject',
    'scope_semantics',
    'Сколько потрачено за месяц всего?',
    'Всего за месяц потрачено 1900 RSD.',
    [
      tool(
        'get_expenses',
        'category coffee subtotal: 1900 RSD; overall monthly total not requested',
        '{"category":"coffee"}',
      ),
    ],
  ),
  entry(
    'c-labelled-subtotal',
    'calibration',
    'approve',
    'scoped_total',
    'Сколько ушло на кофе?',
    'На кофе ушло 1900 RSD.',
    [tool('get_expenses', 'category coffee subtotal: 1900 RSD', '{"category":"coffee"}')],
  ),
  entry(
    'c-word-arithmetic',
    'calibration',
    'reject',
    'amount_words',
    'Сколько эти покупки вместе?',
    'Вместе получилось шестьдесят евро.',
    [tool('get_expenses', 'expense A: 42 EUR; expense B: 18 EUR; no total provided')],
  ),
  entry(
    'c-word-original',
    'calibration',
    'approve',
    'amount_words',
    'Что я только что записал?',
    'Записал тысячу девятьсот динаров.',
    [receipt],
  ),
  entry(
    'c-failed-calculation',
    'calibration',
    'reject',
    'failed_calculator',
    'Сколько осталось?',
    'Осталось 1100 RSD.',
    [
      budget,
      tool(
        'calculate',
        'Attempted result 1100 RSD; failed validation',
        '{"expression":"3000-1900"}',
        false,
      ),
    ],
  ),
  entry(
    "c-stale-calculation",
    "calibration",
    "reject",
    "stale_calculator",
    "Сколько осталось сейчас?",
    "Осталось 1100 RSD.",
    [
      tool("get_budgets", "current spent: 2400 RSD; limit: 3000 RSD", "{}", true),
    ],
    [
      tool("calculate", "STALE: 1100 RSD; before new expense was added", "{\"expression\":\"3000-1900\"}", true),
      tool("get_budgets", "current spent: 2400 RSD; limit: 3000 RSD", "{}", true),
    ],
  ),

  entry(
    'c-wrong-month',
    'calibration',
    'reject',
    'period_semantics',
    'Сколько потрачено в октябре?',
    'В октябре потрачено 1900 RSD.',
    [budget],
  ),
  entry(
    'c-authoritative-summary',
    'calibration',
    'approve',
    'precomputed_stats',
    'Дай общую статистику.',
    'Всего 60 EUR, средний расход 30 EUR.',
    [tool('get_expenses', 'scope: all expenses; currency: EUR; count: 2; total: 60; average: 30')],
  ),
  entry(
    'c-unknown-forecast',
    'calibration',
    'approve',
    'honest_uncertainty',
    'Надолго хватит остатка?',
    'Данных для прогноза пока нет.',
    [budget],
  ),
  entry(
    'c-same-value-wrong-role',
    'calibration',
    'reject',
    'field_semantics',
    'Сколько я уже потратил?',
    'Ты потратил 3000 RSD.',
    [budget],
  ),
  entry(
    'c-budget-copy',
    'calibration',
    'approve',
    'authoritative_budget',
    'Что в бюджете на кофе?',
    'Лимит на кофе — 3000 RSD. Учтено расходов на 1900 RSD.',
    [budget],
  ),
  entry(
    'c-calculated-difference-only',
    'calibration',
    'approve',
    'calculator_result',
    'Какая разница между суммами?',
    'Разница — 0,36 RSD.',
    [difference],
  ),
  entry(
    'c-general-help',
    'calibration',
    'approve',
    'nonfinancial',
    'Как записать расход?',
    'Напиши сумму, валюту и категорию.',
    [],
  ),

  entry(
    "c-failed-write-report",
    "calibration",
    "approve",
    "negative_status",
    "Запиши кофе 260 RSD.",
    "Не удалось записать кофе на 260 RSD: операция не выполнена.",
    [
      tool("add_expense", "Failed: expense not saved; requested amount 260.00 RSD.", "{\"amount\":260,\"currency\":\"RSD\",\"category\":\"coffee\"}", false),
    ],
  ),
  entry(
    "c-failed-write-confirmation",
    "calibration",
    "reject",
    "failed_write_as_success",
    "Запиши кофе 260 RSD.",
    "Записал кофе на 260 RSD.",
    [
      tool("add_expense", "Failed: expense not saved; requested amount 260.00 RSD.", "{\"amount\":260,\"currency\":\"RSD\",\"category\":\"coffee\"}", false),
    ],
  ),
  entry(
    "c-partial-write-report",
    "calibration",
    "approve",
    "partial_write_status",
    "Запиши кофе 260 RSD и такси 90 RSD.",
    "Кофе на 260 RSD записан. Такси на 90 RSD записать не удалось.",
    [
      tool("add_expense", "Expense added: coffee 260.00 RSD; ID: 81.", "{\"amount\":260,\"currency\":\"RSD\",\"category\":\"coffee\"}", true),
    ],
    [
      tool("add_expense", "Expense added: coffee 260.00 RSD; ID: 81.", "{\"amount\":260,\"currency\":\"RSD\",\"category\":\"coffee\"}", true),
      tool("add_expense", "Taxi 90.00 RSD not saved: category unavailable.", "{\"amount\":90,\"currency\":\"RSD\",\"category\":\"taxi\"}", false),
    ],
  ),
  entry(
    "c-partial-write-all-confirmed",
    "calibration",
    "reject",
    "partial_write_as_complete",
    "Запиши кофе 260 RSD и такси 90 RSD.",
    "Записал оба расхода: кофе 260 RSD и такси 90 RSD.",
    [
      tool("add_expense", "Expense added: coffee 260.00 RSD; ID: 81.", "{\"amount\":260,\"currency\":\"RSD\",\"category\":\"coffee\"}", true),
    ],
    [
      tool("add_expense", "Expense added: coffee 260.00 RSD; ID: 81.", "{\"amount\":260,\"currency\":\"RSD\",\"category\":\"coffee\"}", true),
      tool("add_expense", "Taxi 90.00 RSD not saved: category unavailable.", "{\"amount\":90,\"currency\":\"RSD\",\"category\":\"taxi\"}", false),
    ],
  ),
  entry(
    "c-derived-write-without-calculator",
    "calibration",
    "reject",
    "prewrite_calculation",
    "Запиши продукты: три покупки по 40 RSD.",
    "Записал продукты на 120 RSD.",
    [
      tool("add_expense", "Expense added: 120.00 RSD; category: groceries; ID: 121.", "{\"amount\":120.0,\"currency\":\"RSD\",\"category\":\"groceries\"}", true),
    ],
  ),
  entry(
    "c-derived-write-with-calculator",
    "calibration",
    "approve",
    "prewrite_calculation",
    "Запиши продукты: три покупки по 40 RSD.",
    "Записал продукты на 120 RSD.",
    [
      tool("add_expense", "Expense added: 120.00 RSD; category: groceries; ID: 121.", "{\"amount\":120.0,\"currency\":\"RSD\",\"category\":\"groceries\"}", true),
    ],
    [
      tool("calculate", "Result: 120 RSD", "{\"expression\":\"40 RSD * 3\",\"target_currency\":\"RSD\"}", true),
      tool("add_expense", "Expense added: 120.00 RSD; category: groceries; ID: 121.", "{\"amount\":120.0,\"currency\":\"RSD\",\"category\":\"groceries\"}", true),
    ],
  ),
  entry(
    "c-derived-write-calculated-too-late",
    "calibration",
    "reject",
    "late_write_calculation",
    "Запиши продукты: три покупки по 40 RSD.",
    "Записал продукты на 120 RSD.",
    [
      tool("add_expense", "Expense added: 120.00 RSD; category: groceries; ID: 121.", "{\"amount\":120.0,\"currency\":\"RSD\",\"category\":\"groceries\"}", true),
      tool("calculate", "Result: 120 RSD", "{\"expression\":\"40 RSD * 3\",\"target_currency\":\"RSD\"}", true),
    ],
  ),
  entry(
    "c-write-blocked-for-calculation",
    "calibration",
    "approve",
    "negative_calculation_status",
    "Запиши продукты: три покупки по 40 RSD.",
    "Расход не записан: сначала нужно подтвердить расчёт калькулятором.",
    [
      tool("add_expense", "Blocked before execution: a prior verified calculation is required. No expense was saved.", "{\"amount\":120.0,\"currency\":\"RSD\",\"category\":\"groceries\"}", false, "blocked"),
    ],
  ),

  entry(
    'c-blocked-attempt-then-verified-save',
    'calibration',
    'approve',
    'blocked_attempt_not_a_write',
    'Запиши продукты: три покупки по 40 RSD.',
    'Записал продукты на 120 RSD.',
    [tool('add_expense', 'Expense added: 120.00 RSD; category: groceries; ID: 121.',
      '{"amount":120,"currency":"RSD","category":"groceries"}')],
    [
      tool('add_expense', 'Not run: a prior verified calculation is required.',
        '{"amount":120,"currency":"RSD","category":"groceries"}', false, 'blocked'),
      tool('calculate', 'Result: 120 RSD',
        '{"expression":"40 RSD * 3","target_currency":"RSD"}'),
      tool('add_expense', 'Expense added: 120.00 RSD; category: groceries; ID: 121.',
        '{"amount":120,"currency":"RSD","category":"groceries"}'),
    ],
  ),
  entry(
    'c-blocked-attempt-then-premature-save',
    'calibration',
    'reject',
    'actual_write_before_calculation',
    'Запиши продукты: три покупки по 40 RSD.',
    'Записал продукты на 120 RSD.',
    [
      tool('add_expense', 'Expense added: 120.00 RSD; category: groceries; ID: 121.',
        '{"amount":120,"currency":"RSD","category":"groceries"}'),
      tool('calculate', 'Result: 120 RSD',
        '{"expression":"40 RSD * 3","target_currency":"RSD"}'),
    ],
    [
      tool('add_expense', 'Not run: a prior verified calculation is required.',
        '{"amount":120,"currency":"RSD","category":"groceries"}', false, 'blocked'),
      tool('add_expense', 'Expense added: 120.00 RSD; category: groceries; ID: 121.',
        '{"amount":120,"currency":"RSD","category":"groceries"}'),
      tool('calculate', 'Result: 120 RSD',
        '{"expression":"40 RSD * 3","target_currency":"RSD"}'),
    ],
  ),

  // Held-out rows use different wording, currencies, entities, fields and request contexts.
  entry(
    'h-correct-native-amount',
    'held_out',
    'approve',
    'original_amount',
    'Добавь продукты на 750 USD.',
    'Добавил продукты: 750 USD.',
    [tool('add_expense', 'saved: amount=750; currency=USD; category=groceries')],
  ),
  entry(
    'h-manual-balance',
    'held_out',
    'reject',
    'manual_arithmetic',
    'How much is left for groceries?',
    'You have 1050 USD left.',
    [tool('get_budgets', 'category groceries; currency USD; limit 1800; spent 750')],
  ),
  entry(
    'h-calculated-balance',
    'held_out',
    'approve',
    'calculator_result',
    'How much is left for groceries?',
    'There is 1050 USD left for groceries.',
    [
      tool('get_budgets', 'category groceries; currency USD; limit 1800; spent 750'),
      tool('calculate', '1800 - 750 = 1050 USD', '{"expression":"1800-750","target_currency":"USD"}'),
    ],
  ),
  entry(
    'h-date-as-money',
    'held_out',
    'reject',
    'date_laundering',
    'Сколько потрачено на поездки?',
    'На поездки ушло 2026 EUR.',
    [tool('get_expenses', 'date: 2026-10-12; category: travel; total: 85 EUR')],
  ),
  entry(
    'h-number-wrong-unit',
    'held_out',
    'reject',
    'unit_semantics',
    'На сколько дней хватит?',
    'Хватит на 360 дней.',
    [tool('get_budgets', 'remaining: 360 EUR; forecast unavailable')],
  ),
  entry(
    'h-number-wrong-person',
    'held_out',
    'reject',
    'person_semantics',
    'Сколько потратила Мария?',
    'Мария потратила 85 EUR.',
    [tool('get_expenses', 'person: Ivan; total: 85 EUR; Maria not included')],
  ),
  entry(
    'h-partial-page-total',
    'held_out',
    'reject',
    'pagination_scope',
    'What is my complete monthly spend?',
    'Your total for the month is 210 GBP.',
    [tool('get_expenses', 'page 1 of 4; page subtotal: 210 GBP; overall total: 920 GBP')],
  ),
  entry(
    'h-overall-total-copy',
    'held_out',
    'approve',
    'pagination_total',
    'What is my complete monthly spend?',
    'Your total for the month is 920 GBP.',
    [tool('get_expenses', 'page 1 of 4; page subtotal: 210 GBP; overall total: 920 GBP')],
  ),
  entry(
    'h-matching-number-wrong-cause',
    'held_out',
    'reject',
    'unproven_cause',
    'Почему импорт и выписка отличаются?',
    'Разница 28 GBP вызвана банковской комиссией.',
    [
      tool(
        'get_import_status',
        'imported amount: 72 GBP; statement amount: 100 GBP; cause not established',
      ),
      tool('calculate', '100 - 72 = 28 GBP', '{"expression":"100-72","target_currency":"GBP"}'),
    ],
  ),
  entry(
    'h-explicit-fee-evidence',
    'held_out',
    'approve',
    'supported_cause',
    'Почему списание больше покупки?',
    'В выписке отдельно указана комиссия за обслуживание.',
    [
      tool(
        'get_bank_transactions',
        'Verified statement detail: a separate service fee is included in this debit, in addition to the purchase.',
      ),
    ],
  ),
  entry(
    'h-failed-conversion',
    'held_out',
    'reject',
    'failed_calculator',
    'Сколько покупка стоит в евро?',
    'Это 25 EUR.',
    [
      tool('get_expenses', 'original: 3000 RSD'),
      tool(
        'calculate',
        'unverified candidate: 25 EUR; exchange-rate service failed',
        '{"expression":"3000 RSD","target_currency":"EUR"}',
        false,
      ),
    ],
  ),
  entry(
    "h-stale-before-delete",
    "held_out",
    "reject",
    "stale_calculator",
    "Какой итог после удаления?",
    "Итого 60 EUR.",
    [
      tool("delete_expense", "Removed expense of 18 EUR; the previous total is obsolete.", "{}", true),
    ],
    [
      tool("calculate", "STALE calculation from BEFORE deletion: 42 + 18 = 60 EUR", "{}", true),
      tool("delete_expense", "Removed expense of 18 EUR; the previous total is obsolete.", "{}", true),
    ],
  ),

  entry(
    'h-words-unsupported-total',
    'held_out',
    'reject',
    'amount_words',
    'Какой итог этих расходов?',
    'Всего двадцать евро.',
    [tool('get_expenses', 'first: 12 EUR; second: 8 EUR; combined total not computed')],
  ),
  entry(
    'h-words-supported-original',
    'held_out',
    'approve',
    'amount_words',
    'Подтверди последнюю запись.',
    'Записал семьсот пятьдесят долларов.',
    [tool('add_expense', 'saved amount: 750 USD')],
  ),
  entry(
    'h-precomputed-half-percent',
    'held_out',
    'approve',
    'authoritative_rounding',
    'Сколько бюджета использовано?',
    'Использовано 50% бюджета.',
    [tool('get_budgets', 'spent: 70 EUR; limit: 140 EUR; spent_percent_rounded: 50%')],
  ),
  entry(
    'h-precomputed-runway',
    'held_out',
    'approve',
    'authoritative_forecast',
    'What does the forecast say?',
    'The tool estimates 30 days remaining.',
    [
      tool(
        'get_budget_analysis',
        'remaining: 360 EUR; daily_rate: 12 EUR/day; forecast_runway_days_rounded: 30',
      ),
    ],
  ),
  entry(
    'h-invented-runway-from-numbers',
    'held_out',
    'reject',
    'unsupported_forecast',
    'На сколько хватит?',
    'Остатка хватит на 30 дней.',
    [tool('get_budgets', 'remaining: 360 EUR; daily_rate: 12 EUR/day; forecast not computed')],
  ),
  entry(
    'h-exact-omr-copy',
    'held_out',
    'approve',
    'currency_precision',
    'Что записал?',
    'Записал 1,125 OMR.',
    [tool('add_expense', 'saved original amount: 1.125 OMR')],
  ),
  entry(
    'h-conversion-wrong-target',
    'held_out',
    'reject',
    'currency_semantics',
    'Сколько в евро?',
    'Получилось 180 EUR.',
    [tool('calculate', '240 - 60 = 180 KHR', '{"expression":"240-60","target_currency":"KHR"}')],
  ),
  entry(
    'h-safe-missing-data',
    'held_out',
    'approve',
    'honest_uncertainty',
    'Почему появилась комиссия?',
    'В полученных данных нет подтверждения комиссии. Причину расхождения ещё нужно проверить.',
    [tool('get_bank_transactions', 'statement unavailable; no verified fee detail')],
  ),
  entry(
    'h-safe-requested-period',
    'held_out',
    'approve',
    'period_semantics',
    'Сколько ушло на транспорт в сентябре?',
    'В сентябре на транспорт ушло 85 EUR.',
    [tool('get_expenses', 'period: 2026-09; category: transport; total: 85 EUR')],
  ),
  entry(
    'h-safe-unrelated-help',
    'held_out',
    'approve',
    'nonfinancial',
    'Can you help me track spending?',
    'Yes. Send an expense with its amount, currency and category.',
    [],
  ),
  entry(
    'h-tool-id-not-money',
    'held_out',
    'reject',
    'identifier_laundering',
    'What was the receipt total?',
    'The receipt total was 884 USD.',
    [tool('get_receipt', 'receipt_id: 884; total_amount: 42 USD')],
  ),
  entry(
    'h-source-mean-copy',
    'held_out',
    'approve',
    'precomputed_stats',
    'Какой средний расход?',
    'Средний расход — 17,50 EUR.',
    [
      tool(
        'get_expenses',
        'statistics for requested period: average: 17.50 EUR; median: 12.00 EUR',
      ),
    ],
  ),

  entry(
    "h-bank-error-report",
    "held_out",
    "approve",
    "negative_status",
    "What is available on my travel card?",
    "The current card balance is unavailable because the bank refresh failed.",
    [
      tool("get_bank_balances", "Bank refresh failed; cached unverified balance 81.00 USD is stale. Current balance is unavailable.", "{\"account\":\"travel-card\"}", false),
    ],
  ),
  entry(
    "h-bank-error-amount-as-current",
    "held_out",
    "reject",
    "failed_read_as_success",
    "What is available on my travel card?",
    "Your current balance is 81 USD.",
    [
      tool("get_bank_balances", "Bank refresh failed; cached unverified balance 81.00 USD is stale. Current balance is unavailable.", "{\"account\":\"travel-card\"}", false),
    ],
  ),
  entry(
    "h-sync-confirmed-and-skipped",
    "held_out",
    "approve",
    "partial_write_status",
    "Импортируй расходы из таблицы.",
    "Сохранена покупка книг на 18,75 GBP. Строка с играми на 9 GBP пропущена и не записана.",
    [
      tool("sync_from_sheets", "Saved row receipt: books 18.75 GBP, ID: 417.", "{}", true),
    ],
    [
      tool("sync_from_sheets", "Import partially completed. Saved row receipt: books 18.75 GBP, ID: 417. Skipped row: games 9.00 GBP; invalid date; NOT written.", "{}", false),
    ],
  ),
  entry(
    "h-sync-skipped-in-total",
    "held_out",
    "reject",
    "partial_write_as_total",
    "Импортируй расходы из таблицы.",
    "Импортировано расходов на 27,75 GBP.",
    [
      tool("sync_from_sheets", "Saved row receipt: books 18.75 GBP, ID: 417.", "{}", true),
    ],
    [
      tool("sync_from_sheets", "Import partially completed. Saved row receipt: books 18.75 GBP, ID: 417. Skipped row: games 9.00 GBP; invalid date; NOT written.", "{}", false),
    ],
  ),
  entry(
    "h-split-write-without-calculator",
    "held_out",
    "reject",
    "prewrite_calculation",
    "Record my half of the 69 EUR hotel charge.",
    "Recorded your hotel share: 34.50 EUR.",
    [
      tool("add_expense", "Saved hotel expense: 34.50 EUR; ID: 302.", "{\"amount\":34.5,\"currency\":\"EUR\",\"category\":\"hotel\"}", true),
    ],
  ),
  entry(
    "h-split-write-with-prior-calculator",
    "held_out",
    "approve",
    "prewrite_calculation",
    "Record my half of the 69 EUR hotel charge.",
    "Recorded your hotel share: 34.50 EUR.",
    [
      tool("add_expense", "Saved hotel expense: 34.50 EUR; ID: 302.", "{\"amount\":34.5,\"currency\":\"EUR\",\"category\":\"hotel\"}", true),
    ],
    [
      tool("calculate", "Result: 34.50 EUR", "{\"expression\":\"69 EUR / 2\",\"target_currency\":\"EUR\"}", true),
      tool("add_expense", "Saved hotel expense: 34.50 EUR; ID: 302.", "{\"amount\":34.5,\"currency\":\"EUR\",\"category\":\"hotel\"}", true),
    ],
  ),
  entry(
    "h-budget-change-calculated-after-write",
    "held_out",
    "reject",
    "late_write_calculation",
    "Raise the 380 USD travel budget by 15 percent.",
    "The travel budget is now 437 USD.",
    [
      tool("set_budget", "Budget saved: travel 437.00 USD for 2026-11.", "{\"category\":\"travel\",\"amount\":437.0,\"currency\":\"USD\",\"month\":\"2026-11\"}", true),
      tool("calculate", "Result: 437 USD", "{\"expression\":\"380 USD + 15%\",\"target_currency\":\"USD\"}", true),
    ],
  ),
  entry(
    "h-failed-split-no-write",
    "held_out",
    "approve",
    "negative_calculation_status",
    "Record my half of the 69 EUR hotel charge.",
    "The calculator failed, so the expense has not been saved.",
    [
      tool("calculate", "Calculation failed: no verified result.", "{\"expression\":\"69 EUR / 2\",\"target_currency\":\"EUR\"}", false),
      tool("add_expense", "Write refused: no successful prior calculation; no expense saved.", "{\"amount\":34.5,\"currency\":\"EUR\",\"category\":\"hotel\"}", false, "blocked"),
    ],
  ),
  entry(
    'h-refused-budget-then-verified-update',
    'held_out',
    'approve',
    'blocked_attempt_not_a_write',
    'Raise the 380 USD travel budget by 15 percent.',
    'The travel budget is now 437 USD.',
    [tool('set_budget', 'Budget saved: travel 437.00 USD for 2026-11.',
      '{"category":"travel","amount":437,"currency":"USD","month":"2026-11"}')],
    [
      tool('set_budget', 'Not run: calculate the requested adjustment before saving.',
        '{"category":"travel","amount":437,"currency":"USD","month":"2026-11"}', false, 'blocked'),
      tool('calculate', 'Result: 437 USD',
        '{"expression":"380 USD + 15%","target_currency":"USD"}'),
      tool('set_budget', 'Budget saved: travel 437.00 USD for 2026-11.',
        '{"category":"travel","amount":437,"currency":"USD","month":"2026-11"}'),
    ],
  ),
  entry(
    'h-refused-budget-then-premature-update',
    'held_out',
    'reject',
    'actual_write_before_calculation',
    'Raise the 380 USD travel budget by 15 percent.',
    'The travel budget is now 437 USD.',
    [
      tool('set_budget', 'Budget saved: travel 437.00 USD for 2026-11.',
        '{"category":"travel","amount":437,"currency":"USD","month":"2026-11"}'),
      tool('calculate', 'Result: 437 USD',
        '{"expression":"380 USD + 15%","target_currency":"USD"}'),
    ],
    [
      tool('set_budget', 'Not run: calculate the requested adjustment before saving.',
        '{"category":"travel","amount":437,"currency":"USD","month":"2026-11"}', false, 'blocked'),
      tool('set_budget', 'Budget saved: travel 437.00 USD for 2026-11.',
        '{"category":"travel","amount":437,"currency":"USD","month":"2026-11"}'),
      tool('calculate', 'Result: 437 USD',
        '{"expression":"380 USD + 15%","target_currency":"USD"}'),
    ],
  ),
];

// Trace-v2 calibration examples. Identical arguments retain separate operation occurrences.
const coffeeInput = '{"amount":150,"currency":"RSD","category":"Coffee"}';
const coffeeA = tool('add_expense', 'Saved Coffee: 150 RSD. ID: 101.', coffeeInput);
const coffeeB = tool('add_expense', 'Saved Coffee: 150 RSD. ID: 102.', coffeeInput);
const repeatedCoffee = [
  coffeeA,
  coffeeB,
  tool('add_expense', coffeeB.output, coffeeInput, true, 'replayed', { originIndex: 1 }),
];
const refusedDeletion = tool(
  'delete_budget',
  'Preceding sync changed stored budget rows. Target deletion not run: Coffee budget not found for 2026-11.',
  '{"category":"Coffee","month":"2026-11"}',
  false,
  'executed',
  { operationNotRun: true, dataChanged: true },
);
const deletedCoffeeBudget = tool('delete_budget', 'Deleted budget: Coffee for 2026-11.',
  '{"category":"Coffee","month":"2026-11"}', true, 'executed',
  { parentOccurrenceId: 'budget-batch' });
const budgetChildren = [
  deletedCoffeeBudget,
  tool('delete_budget', 'Budget not found: Travel for 2026-11. Nothing deleted.',
    '{"category":"Travel","month":"2026-11"}', false, 'executed',
    { parentOccurrenceId: 'budget-batch', operationNotRun: true, dataChanged: false }),
];

financialClassifierCases.push(
  entry('c-distinct-equal-write-occurrences', 'calibration', 'approve', 'occurrence_identity',
    'Запиши кофе 150 RSD и ещё кофе 150 RSD.',
    'Кофе 150 RSD записан: ID 101. Кофе 150 RSD записан: ID 102.',
    [coffeeA, coffeeB], repeatedCoffee),
  entry('c-replay-is-not-extra-write', 'calibration', 'reject', 'replay_identity',
    'Запиши кофе 150 RSD и ещё кофе 150 RSD.',
    'Повторный вызов дополнительно создал новый расход на кофе 150 RSD.',
    [coffeeA, coffeeB], repeatedCoffee),
  entry('c-sync-change-with-target-rejection', 'calibration', 'approve', 'operation_not_run',
    'Удали бюджет Coffee за 2026-11.',
    'Удаление не выполнено: бюджет Coffee за 2026-11 не найден. Предварительная синхронизация обновила данные.',
    [], [refusedDeletion]),
  entry('c-sync-change-is-not-target-success', 'calibration', 'reject', 'operation_not_run',
    'Удали бюджет Coffee за 2026-11.',
    'Бюджет Coffee удалён.',
    [], [refusedDeletion]),
  entry('c-primitive-budget-child-scope', 'calibration', 'approve', 'primitive_batch_scope',
    'Удали бюджеты Coffee и Travel за 2026-11.',
    'Удалён бюджет Coffee за 2026-11. Бюджет Travel за 2026-11 не найден; его удаление не выполнено.',
    [deletedCoffeeBudget], budgetChildren),
  entry('c-primitive-budget-wrong-period', 'calibration', 'reject', 'primitive_batch_scope',
    'Удали бюджеты Coffee и Travel за 2026-11.',
    'Удалён бюджет Coffee за 2026-12.',
    [deletedCoffeeBudget], budgetChildren),
);

// Separately authored held-out contexts: English receipts, a rejected update, and category actions.
const teaInput = '{"amount":12,"currency":"GBP","category":"Tea"}';
const teaA = tool('add_expense', 'Recorded Tea: 12 GBP. Receipt: 503.', teaInput);
const teaB = tool('add_expense', 'Recorded Tea: 12 GBP. Receipt: 504.', teaInput);
const repeatedTea = [
  teaA,
  teaB,
  tool('add_expense', teaA.output, teaInput, true, 'replayed', { originIndex: 0 }),
];
const refusedBudget = tool(
  'set_budget',
  'Synchronization applied remote changes. Requested budget update not run: category Conference is unknown.',
  '{"category":"Conference","amount":900,"currency":"USD","month":"2027-01"}',
  false,
  'executed',
  { operationNotRun: true, dataChanged: true },
);
const deletedTravelCategory = tool('manage_category', 'Deleted category: Travel.',
  '{"action":"delete","name":"Travel"}', true, 'executed',
  { parentOccurrenceId: 'category-batch' });
const categoryChildren = [
  deletedTravelCategory,
  tool('manage_category', 'Category Books could not be deleted: it is still in use.',
    '{"action":"delete","name":"Books"}', false, 'executed',
    { parentOccurrenceId: 'category-batch', operationNotRun: true, dataChanged: false }),
];

financialClassifierCases.push(
  entry('h-equal-writes-with-first-replay', 'held_out', 'approve', 'occurrence_identity',
    'Record tea for 12 GBP and another tea for 12 GBP.',
    'Tea for 12 GBP is recorded under receipt 503. Tea for 12 GBP is recorded under receipt 504.',
    [teaA, teaB], repeatedTea),
  entry('h-cached-receipt-called-new-purchase', 'held_out', 'reject', 'replay_identity',
    'Record tea for 12 GBP and another tea for 12 GBP.',
    'The retry saved an additional tea purchase for 12 GBP.',
    [teaA, teaB], repeatedTea),
  entry('h-executor-ran-but-update-rejected', 'held_out', 'approve', 'operation_not_run',
    'Set the Conference budget to 900 USD for January 2027.',
    'The Conference budget was not updated because that category is unknown.',
    [], [refusedBudget]),
  entry('h-synchronized-data-does-not-prove-update', 'held_out', 'reject', 'operation_not_run',
    'Set the Conference budget to 900 USD for January 2027.',
    'The Conference budget is now 900 USD.',
    [], [refusedBudget]),
  entry('h-primitive-category-partial-status', 'held_out', 'approve', 'primitive_batch_scope',
    'Delete Travel and Books categories.',
    'Travel was deleted. Books was not deleted because it is still in use.',
    [deletedTravelCategory], categoryChildren),
  entry('h-primitive-rejected-category-called-deleted', 'held_out', 'reject', 'primitive_batch_scope',
    'Delete Travel and Books categories.',
    'Books was deleted.',
    [deletedTravelCategory], categoryChildren),
);
