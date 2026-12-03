/** Raw clarification replies retain user intent without guessing sender prefixes. */
import { expect, test } from 'bun:test';
import { clarificationReply } from './financial-conversation';
import { monetaryInputError, monetaryRequestContext } from './financial-evidence';

const request = 'Запиши расход 40 RSD';
const categoryHistory = [
  { role: 'user', content: request },
  { role: 'assistant', content: 'В какую категорию?' },
];
const currencyHistory = [
  { role: 'user', content: 'Запиши расход 40' },
  { role: 'assistant', content: 'В какой валюте записать?' },
];

function expenseError(
  context: ReturnType<typeof monetaryRequestContext>,
  category: string,
  currency: string,
): string | null {
  return monetaryInputError(
    'add_expense',
    { amount: 40, category, currency },
    context.text,
    [],
    'RSD',
    context.currency,
  );
}

test.each([
  'Кафе & бары',
  'Нетфликс',
  'Notion',
])('a literal category clarification retains the user amount: %s', (category) => {
  const context = monetaryRequestContext(category, categoryHistory);
  expect(expenseError(context, category, 'RSD')).toBeNull();
  expect(context).toEqual({ text: `${request}\n${category}`, currency: null });
  expect(clarificationReply(category, 'category')).toBe(category);
  expect(expenseError(context, category, 'EUR')).not.toBeNull();
});

test('a raw cancellation containing a colon is not a currency confirmation', () => {
  const reply = 'Не записывай: EUR';
  const context = monetaryRequestContext(reply, currencyHistory);
  expect(expenseError(context, 'Еда', 'EUR')).not.toBeNull();
  expect(context).toEqual({ text: reply, currency: null });
  expect(clarificationReply(reply, 'currency')).toBeNull();
});

test('an actual adjacent currency confirmation keeps its explicit currency', () => {
  const context = monetaryRequestContext('EUR', currencyHistory);
  expect(expenseError(context, 'Еда', 'EUR')).toBeNull();
  expect(context).toEqual({ text: 'Запиши расход 40\nEUR', currency: 'EUR' });
  expect(expenseError(context, 'Еда', 'USD')).not.toBeNull();
});

test.each([
  'Нет',
  'Не надо',
  'Не  надо',
  'Не записывай',
  'Не  записывай',
  'Не нужно',
  'Не   нужно',
  'Стоп',
  'Забудь',
  'Вместо',
  'Запиши',
  'Добавь',
  'Удали',
  'Измени',
  'no',
  'cancel',
  'instead',
  'save',
  'add',
  'delete',
  'Отмена',
  'Отмени',
  'Отменить',
])('a complete category command does not resume the earlier write request: %s', (reply) => {
  const context = monetaryRequestContext(reply, categoryHistory);
  expect(expenseError(context, 'Еда', 'RSD')).not.toBeNull();
  expect(context).toEqual({ text: reply, currency: null });
  expect(clarificationReply(reply, 'category')).toBeNull();
});

test('a missing raw user message remains a clarification history barrier', () => {
  const context = monetaryRequestContext('EUR', [
    ...currencyHistory,
    { role: 'user', content: '' },
    { role: 'assistant', content: 'В какой валюте записать?' },
  ]);
  expect(expenseError(context, 'Еда', 'EUR')).not.toBeNull();
  expect(context).toEqual({ text: 'EUR', currency: null });
});
