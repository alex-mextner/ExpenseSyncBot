/** Digit-free financial assertions still require source evidence before semantic classification. */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { createMockLogger } from '../../test-utils/mocks/logger';
import { FinancialEvidence } from './financial-evidence';

const log = createMockLogger();
const classify = mock<typeof import('./financial-response-classifier').classifyFinancialResponse>(
  async () => ({
    status: 'approve',
    model: 'synthetic-classifier',
    probabilities: {
      manual_calculation: 0,
      unsupported_numeric_claim: 0,
      unsupported_explanation: 0,
    },
  }),
);
mock.module('../../utils/logger.ts', () => ({ createLogger: () => log, logger: log }));
mock.module('./financial-response-classifier', () => ({ classifyFinancialResponse: classify }));
const { guardFinancialAnswer } = await import('./financial-response-guard');

beforeEach(() => {
  classify.mockClear();
  log.error.mockClear();
  log.warn.mockClear();
});
afterEach(() => expect(log.error).not.toHaveBeenCalled());

test.each([
  'Бюджет закончится завтра.',
  'Бюджет на кофе уже превышен.',
  'The coffee budget is exhausted.',
  'Денег больше не осталось.',
  'Бюджет установлен? Бюджет на кофе уже превышен.',
  'Остаток пока неизвестен. Бюджет на кофе уже превышен.',
  'Сотовая связь — категория расходов. Бюджет на кофе уже превышен.',
])('an unsolicited financial state cannot bypass deterministic validation: %s', async (response) => {
  const evidence = new FinancialEvidence('Привет');
  const repair = mock(async () => response);
  expect(await guardFinancialAnswer({ evidence, userMessage: 'Привет', response, repair })).toBe(
    evidence.fallback(),
  );
  expect(classify).not.toHaveBeenCalled();
  expect(repair).toHaveBeenCalledTimes(1);
  expect(log.warn).toHaveBeenCalledTimes(1);
});

test.each([
  'Привет!',
  'Остаток неизвестен.',
  'Остаток пока неизвестен.',
  'Недостаточно данных для ответа о расходах.',
])('a complete greeting or explicit unknown result remains usable: %s', async (response) => {
  const evidence = new FinancialEvidence('Привет');
  const repair = mock(async () => 'unused');
  expect(await guardFinancialAnswer({ evidence, userMessage: 'Привет', response, repair })).toBe(
    response,
  );
  expect(classify).not.toHaveBeenCalled();
  expect(repair).not.toHaveBeenCalled();
  expect(log.warn).not.toHaveBeenCalled();
});
