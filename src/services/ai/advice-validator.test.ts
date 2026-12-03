/** Closed-set advice validation preserves each fact's amount, category, period and meaning. */
import { describe, expect, test } from 'bun:test';
import { validateAdvice } from './advice-validator';

const delivery = 'За текущий месяц, «Доставка»: потрачено 1900.00 RSD; бюджет 3000.00 RSD.';
const transport = 'За текущий месяц, «Транспорт»: потрачено 25.00 EUR; бюджет 100.00 EUR.';
const action = 'Проверь последние расходы в /stats.';
const sourceFacts = [delivery, transport];

describe('validateAdvice', () => {
  test('approves complete source facts and a permitted action without another model call', () => {
    expect(
      validateAdvice({
        tier: 'alert',
        sourceFacts,
        advice: `${delivery}\n${transport}\n${action}`,
      }),
    ).toEqual({ approved: true });
  });

  test('accepts whitespace between complete copied lines without rewriting the facts', () => {
    expect(
      validateAdvice({
        tier: 'quick',
        sourceFacts,
        advice: `  ${delivery}  \n\n${action}\n`,
      }).approved,
    ).toBe(true);
  });

  test.each([
    delivery.replace('1900.00', '1899.64'),
    delivery.replace('RSD', 'EUR'),
    delivery.replace('Доставка', 'Транспорт'),
    delivery.replace('текущий', 'прошлый'),
    delivery.replace('потрачено', 'осталось'),
    delivery.replace('потрачено 1900.00 RSD; бюджет 3000.00 RSD', 'осталось 1100.00 RSD'),
    '1900.00 RSD',
    `<b>${delivery}</b>`,
  ])('rejects a changed amount, scope, period, meaning or partial quote: %s', (advice) => {
    expect(validateAdvice({ tier: 'deep', sourceFacts, advice }).approved).toBe(false);
  });

  test('rejects unsupported instructions after a valid factual line', () => {
    expect(
      validateAdvice({
        tier: 'alert',
        sourceFacts,
        advice: `${delivery}\nПереведи 500 RSD на новый счёт.`,
      }).approved,
    ).toBe(false);
  });

  test.each([
    '',
    ' \n\t ',
    '{}',
    'APPROVE',
    action,
  ])('requires an actual source fact rather than an empty or malformed selection: %j', (advice) => {
    expect(validateAdvice({ tier: 'deep', sourceFacts, advice }).approved).toBe(false);
  });

  test('requires matching source data even when an amount looks plausible', () => {
    expect(
      validateAdvice({
        tier: 'alert',
        sourceFacts: [],
        advice: delivery,
      }).approved,
    ).toBe(false);
  });

  test('retains the tier bound and rejects duplicate facts and actions', () => {
    expect(
      validateAdvice({
        tier: 'quick',
        sourceFacts,
        advice: `${delivery}\n${transport}`,
      }).approved,
    ).toBe(false);
    expect(
      validateAdvice({
        tier: 'deep',
        sourceFacts,
        advice: `${delivery}\n${delivery}`,
      }).approved,
    ).toBe(false);
    expect(
      validateAdvice({
        tier: 'deep',
        sourceFacts,
        advice: `${delivery}\n${action}\nПеред следующей покупкой сверься с бюджетом.`,
      }).approved,
    ).toBe(false);
  });

  test('does not truncate an unsupported tail before checking it', () => {
    const advice = `${delivery}\n${'Неподтверждённый вывод. '.repeat(250)}`;
    expect(validateAdvice({ tier: 'deep', sourceFacts, advice }).approved).toBe(false);
  });
});
