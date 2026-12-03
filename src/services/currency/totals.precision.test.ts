/** Equal foreign spending and limits must use one exact decimal rounding boundary. */
import { afterAll, expect, mock, spyOn, test } from 'bun:test';
import Big from 'big.js';
import { createMockLogger } from '../../test-utils/mocks/logger';

const logger = createMockLogger();
mock.module('../../utils/logger', () => ({ createLogger: () => logger }));
const { buildBudgetTotals } = await import('./budget-totals');
const { convertCurrencyBig, updateExchangeRates } = await import('./converter');
const { expenseAmountInCurrency } = await import('./totals');

let usdQuote = 1.005;
const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
  Object.assign(
    async () =>
      new Response(JSON.stringify({ result: 'success', rates: { USD: usdQuote } }), {
        status: 200,
      }),
    { preconnect: () => {} },
  ),
);
afterAll(() => fetchSpy.mockRestore());

test.each([
  1.005, 1.015, 1.025,
])('equal foreign spend and limit remain equal at the %s conversion boundary', async (quote) => {
  usdQuote = quote;
  await updateExchangeRates();
  const expected = convertCurrencyBig(new Big(1), 'EUR', 'USD').round(2).toNumber();
  const totals = buildBudgetTotals(
    [{ category: 'Food', amount: 1, currency: 'EUR', eur_amount: 1 }],
    [{ category: 'Food', limit_amount: 1, currency: 'EUR' }],
    'USD',
  );
  expect(totals.totalBudgetDisplay).toBe(expected);
  expect(expenseAmountInCurrency({ amount: 1, currency: 'EUR', eur_amount: 1 }, 'USD')).toBe(
    expected,
  );
  expect(totals.totalSpentDisplay).toBe(expected);
  expect(totals.totalSpentDisplay).toBe(totals.totalBudgetDisplay);
  expect(logger.error).not.toHaveBeenCalled();
  expect(logger.warn).not.toHaveBeenCalled();
});
