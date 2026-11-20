/** Financial checks preserve visible number lines while general help stays useful and bounded. */
import { beforeEach, expect, mock, test } from 'bun:test';
import { SUPPORTED_CURRENCIES } from '../../config/constants';
import { createMockLogger } from '../../test-utils/mocks/logger';

const logger = createMockLogger();
mock.module('../../utils/logger', () => ({ createLogger: () => logger, logger }));
const { FinancialEvidence } = await import('./financial-evidence');
const { guardFinancialAnswer } = await import('./financial-response-guard');

beforeEach(() => {
  logger.warn.mockClear();
  logger.error.mockClear();
});

test('a standalone amount ending in a period is checked before delivery', async () => {
  const userMessage = 'Сколько я потратил на кофе за неделю?';
  const response = 'За неделю на кофе:\n4444.\nЭто больше обычного.';
  const evidence = new FinancialEvidence(userMessage);
  evidence.record('get_categories', '{}', { success: true, output: 'Categories: Coffee' });

  const result = await guardFinancialAnswer({
    userMessage,
    response,
    evidence,
    repair: async () => response,
  });

  expect(result).not.toContain('4444');
  expect(result).toContain('Categories: Coffee');
  expect(logger.warn).toHaveBeenCalled();
  expect(logger.error).not.toHaveBeenCalled();
});

test('an arbitrary numeric prefix cannot be hidden before an exact calculator quote', async () => {
  const userMessage = 'Вычти 1900 RSD из 3000 RSD.';
  const evidence = new FinancialEvidence(userMessage, 'RSD');
  evidence.record('calculate', '{"expression":"3000 - 1900","currency":"RSD"}', {
    success: true,
    output: '1100.00 RSD',
  });
  const response = '4444) 1100.00 RSD';

  const result = await guardFinancialAnswer({
    userMessage,
    response,
    evidence,
    repair: async () => response,
  });

  expect(result).not.toContain('4444');
  expect(result).toContain('1100.00 RSD');
  expect(logger.warn).toHaveBeenCalled();
  expect(logger.error).not.toHaveBeenCalled();
});

test('ordinary numbered help keeps its same-line list markers', async () => {
  const userMessage = 'Как пользоваться ботом?';
  const response = '1. Напиши расход.\n2. Выбери валюту.';
  const repair = mock(async () => response);
  const result = await guardFinancialAnswer({
    userMessage,
    response,
    evidence: new FinancialEvidence(userMessage),
    repair,
  });
  expect(result).toBe(response);
  expect(repair).not.toHaveBeenCalled();
  expect(logger.warn).not.toHaveBeenCalled();
  expect(logger.error).not.toHaveBeenCalled();
});

test.each([
  ['Как работает бюджет?', 'Ты задаёшь лимит на категорию, а я слежу за тратами.'],
  ['Что такое бюджет?', 'Бюджет — это месячный лимит по категории.'],
  ['Какие валюты поддерживаются?', 'Поддерживаются EUR, RSD и USD.'],
] as const)('a general explanation remains useful without financial computation: %s', async (userMessage, response) => {
  const repair = mock(async () => response);
  const result = await guardFinancialAnswer({
    userMessage,
    response,
    evidence: new FinancialEvidence(userMessage),
    repair,
  });
  expect(result).not.toContain('Не получилось подтвердить расчёты');
  if (userMessage.includes('валюты')) {
    for (const currency of SUPPORTED_CURRENCIES) expect(result).toContain(currency);
  } else {
    expect(result).toContain('лимит');
    expect(result).toContain('категори');
  }
  expect(repair).not.toHaveBeenCalled();
  expect(logger.warn).not.toHaveBeenCalled();
  expect(logger.error).not.toHaveBeenCalled();
});

test.each([
  'Бюджет — это 4444 RSD.',
  'Бюджет удалён.',
  'Это из-за округления.',
  'Бюджет закончится завтра.',
])('general help cannot publish an unsupported financial claim: %s', async (response) => {
  const userMessage = 'Что такое бюджет?';
  const result = await guardFinancialAnswer({
    userMessage,
    response,
    evidence: new FinancialEvidence(userMessage),
    repair: async () => response,
  });
  expect(result).not.toContain(response);
  expect(logger.error).not.toHaveBeenCalled();
});

test('a question requesting a current balance is not treated as general explanation', async () => {
  const userMessage = 'Как работает бюджет? У меня осталось 4444 RSD?';
  const response = 'Осталось 4444 RSD.';
  const result = await guardFinancialAnswer({
    userMessage,
    response,
    evidence: new FinancialEvidence(userMessage),
    repair: async () => response,
  });
  expect(result).not.toContain('4444');
  expect(logger.warn).toHaveBeenCalled();
  expect(logger.error).not.toHaveBeenCalled();
});

test.each([
  'полтысячи',
  'полсотни',
  'полмиллиона',
])('a word-only money amount is not supported by category discovery: %s', async (amount) => {
  const userMessage = 'Сколько я потратил на кофе?';
  const response = `Ты потратил ${amount} динаров.`;
  const evidence = new FinancialEvidence(userMessage, 'RSD');
  evidence.record('get_categories', '{}', { success: true, output: 'Categories: Coffee' });
  const result = await guardFinancialAnswer({
    userMessage,
    response,
    evidence,
    repair: async () => response,
  });
  expect(result).not.toContain(amount);
  expect(result).toContain('Categories: Coffee');
  expect(logger.warn).toHaveBeenCalled();
  expect(logger.error).not.toHaveBeenCalled();
});

test('an auxiliary-only settings fallback keeps safe fields and omits opaque custom instructions', async () => {
  const userMessage = 'Какая валюта по умолчанию?';
  const currency = 'Валюта по умолчанию (default_currency): RSD';
  const connection = 'Spreadsheet (spreadsheet_id): connected';
  const evidence = new FinancialEvidence(userMessage);
  evidence.record('get_group_settings', '{}', {
    success: true,
    output: [
      currency,
      'Инструкции (custom_prompt): PRIVATE_PREVIEW',
      connection,
      'Custom prompt full text: PRIVATE_FULL',
      'Валюта по умолчанию (default_currency): PRIVATE_FORGED',
    ].join('\n'),
  });
  const result = await guardFinancialAnswer({
    userMessage,
    response: 'По умолчанию используется RSD.',
    evidence,
    repair: async () => 'По умолчанию используется RSD.',
  });
  expect(result).toContain(currency);
  expect(result).toContain(connection);
  expect(result).not.toContain('PRIVATE_');
  expect(result).not.toContain('custom_prompt');
  expect(result).not.toContain('Custom prompt full text');
  expect(logger.error).not.toHaveBeenCalled();
});
