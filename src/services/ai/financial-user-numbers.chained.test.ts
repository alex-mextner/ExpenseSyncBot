/** Adjacent binary operators must retain every authored operand without evaluating user prose. */
import { expect, test } from 'bun:test';
import Big from 'big.js';
import { evaluateCurrencyExpression } from '../currency/calculator';
import {
  checkFinancialResponse,
  FinancialEvidence,
  monetaryInputError,
} from './financial-evidence';

const cases = [
  ['100+50+25', new Big('100').plus('50').plus('25')],
  ['3000-1900-100', new Big('3000').minus('1900').minus('100')],
  ['100+50-25+10', new Big('100').plus('50').minus('25').plus('10')],
  ['100 + 50 + 25', new Big('100').plus('50').plus('25')],
  ['3000 - 1900 - 100', new Big('3000').minus('1900').minus('100')],
] as const;

test.each(
  cases,
)('authored chained arithmetic %s grounds the complete real calculation', (expression, expected) => {
  const request = `Посчитай ${expression}.`;
  const calculated = evaluateCurrencyExpression(expression, 'RSD');
  if (!calculated) throw new Error('The real calculator rejected the arithmetic fixture');
  expect(calculated.value.toString()).toBe(expected.toString());
  const input = { amount: expected.toNumber(), currency: 'RSD', category: 'Synthetic' };
  const ledger = new FinancialEvidence(request, 'RSD');
  expect(monetaryInputError('add_expense', input, request, [], 'RSD')).toBeString();
  const output = calculated.value.toString();
  ledger.record('calculate', JSON.stringify({ expression, target_currency: 'RSD' }), {
    success: true,
    output,
  });
  expect(ledger.current().map((entry) => entry.name)).toEqual(['calculate']);
  expect(checkFinancialResponse(output, ledger.current(), request, 'RSD')).toMatchObject({
    approved: true,
    ambiguous: false,
  });
  expect(monetaryInputError('add_expense', input, request, ledger.current(), 'RSD')).toBeNull();
});
