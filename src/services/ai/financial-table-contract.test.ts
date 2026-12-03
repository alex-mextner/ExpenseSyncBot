/** Benign table contracts bind source-backed cells to the native and preformatted delivery paths. */

import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type { TelegramParams } from '@gramio/types';
import type { SendRichMessageParams } from '../../bot/telegram-rich-message';
import { createMockLogger } from '../../test-utils/mocks/logger';
import type { TableMessageInput } from '../render/table-message';
import type { FinancialToolEvidence } from './financial-evidence';

const logMock = createMockLogger();
mock.module('../../utils/logger', () => ({ createLogger: () => logMock, logger: logMock }));

// Only the external Telegram boundary is replaced; preparation, rendering, fallback and
// chat-context lookup use their production implementations.
const sentMessage = {
  message_id: 1,
  date: 0,
  chat: { id: 456, type: 'supergroup' as const, title: 'Synthetic table contract' },
};
const richApi = mock((_params: SendRichMessageParams) => Promise.resolve(sentMessage));
const textApi = mock((_params: TelegramParams.SendMessageParams) =>
  Promise.resolve({ ...sentMessage, message_id: 2 }),
);

const { ctx, executeTool, resetAllMocks } = await import('./tool-executor.test-support');
const { checkFinancialTable } = await import('./financial-evidence');
const { initSender, withChatContext } = await import('../bank/telegram-sender');
const { sendTableMessage } = await import('../render/table-message');
const deliveries: Promise<boolean>[] = [];
let expectedWarnings = 0;

const sourceRow = '[id:42] 2026-11-10 | Food | 10.00 EUR | Lunch';
const evidence: FinancialToolEvidence[] = [
  {
    name: 'get_expenses',
    input: JSON.stringify({ start_date: '2026-11-01', end_date: '2026-11-30' }),
    success: true,
    output: sourceRow,
    facts: [
      {
        value: '10.00',
        currency: 'EUR',
        role: 'record',
        categories: ['Food'],
        periods: ['2026-11'],
        row: sourceRow,
        recordId: 42,
        recordDate: '2026-11-10',
      },
    ],
  },
];

function table(headers: string[], row: string[]): TableMessageInput {
  return {
    title: 'Expenses',
    markdown:
      '| ' +
      headers.join(' | ') +
      ' |\n| ' +
      headers.map(() => '---').join(' | ') +
      ' |\n| ' +
      row.join(' | ') +
      ' |',
  };
}

type DeliveryMode = 'rich' | 'pre';
function deliveryMode(mode: DeliveryMode): void {
  if (mode === 'pre') {
    richApi.mockImplementation(() => Promise.reject(new Error('Synthetic rich-message rejection')));
    expectedWarnings = 2; // The real sender records the refusal; the renderer records fallback.
  }
}

async function deliver(input: TableMessageInput) {
  const result = await executeTool(
    'render_table',
    { ...input },
    {
      ...ctx,
      tablePublicationGuard: () => true,
      sendTable: (prepared, isCurrent) => {
        const delivery = withChatContext(ctx.chatId, null, () =>
          sendTableMessage(prepared, isCurrent),
        );
        deliveries.push(delivery);
        return delivery;
      },
    },
  );
  await Promise.all(deliveries);
  return result;
}

function richTableCells() {
  const block = richApi.mock.calls[0]?.[0].rich_message.blocks.find(
    (candidate) => candidate.type === 'table',
  );
  if (block?.type !== 'table') throw new Error('Expected a native table at the Telegram boundary');
  return block.cells;
}

function preText(): string {
  return textApi.mock.calls.map(([request]) => request.text).join('\n');
}

beforeEach(() => {
  resetAllMocks();
  deliveries.length = 0;
  expectedWarnings = 0;
  richApi.mockReset().mockImplementation(() => Promise.resolve(sentMessage));
  textApi.mockReset().mockImplementation(() => Promise.resolve({ ...sentMessage, message_id: 2 }));
  initSender({
    preRequest: () => {},
    api: { sendRichMessage: richApi, sendMessage: textApi },
  } as never);
  logMock.error.mockClear();
  logMock.warn.mockClear();
});
afterEach(() => {
  expect(logMock.error).not.toHaveBeenCalled();
  expect(logMock.warn).toHaveBeenCalledTimes(expectedWarnings);
});

test.each([
  'rich',
  'pre',
] as const)('a source-backed table preserves category, ID, currency and amount through %s delivery', async (mode) => {
  deliveryMode(mode);
  const input = table(['ID', 'Category', 'Currency', 'Amount'], ['42', 'Food', 'EUR', '10.00']);
  expect(checkFinancialTable({ ...input }, evidence)).toBe(true);
  const result = await deliver(input);
  expect(result.success).toBe(true);
  expect(richApi).toHaveBeenCalledTimes(1);
  expect(richApi.mock.calls[0]?.[0].chat_id).toBe(456);
  if (mode === 'rich') {
    expect(richTableCells()[1]?.map((cell) => cell.text)).toEqual(['42', 'Food', 'EUR', '10.00']);
    expect(textApi).not.toHaveBeenCalled();
  } else {
    expect(textApi).toHaveBeenCalledTimes(1);
    expect(textApi.mock.calls[0]?.[0].chat_id).toBe(456);
    expect(preText()).toMatch(/42\s+\|\s+Food\s+\|\s+EUR\s+\|\s+10\.00(?:\n|<\/pre>)/);
  }
});

test('category aliases cannot create a second unchecked structural column', () => {
  const input = table(
    ['ID', 'Category', 'Категория', 'Amount EUR'],
    ['42', 'Food', 'Transport', '10.00'],
  );
  expect(checkFinancialTable({ ...input }, evidence)).toBe(false);
});

test('ID aliases cannot create an ambiguous duplicate structural column', () => {
  const input = table(
    ['ID', 'Идентификатор', 'Category', 'Amount EUR'],
    ['42', '42', 'Food', '10.00'],
  );
  expect(checkFinancialTable({ ...input }, evidence)).toBe(false);
});

test('currency aliases cannot create an ambiguous duplicate structural column', () => {
  const input = table(
    ['ID', 'Category', 'Currency', 'Валюта', 'Amount'],
    ['42', 'Food', 'EUR', 'EUR', '10.00'],
  );
  expect(checkFinancialTable({ ...input }, evidence)).toBe(false);
});

test('the same numeric value in another currency has no source authority', () => {
  const input = table(['ID', 'Category', 'Currency', 'Amount'], ['42', 'Food', 'USD', '10.00']);
  expect(checkFinancialTable({ ...input }, evidence)).toBe(false);
});

test('separate amount columns in independently sourced currencies remain supported', () => {
  const row = 'Food: 10.00 EUR, 11.00 USD (2 ops)';
  const source: FinancialToolEvidence = {
    name: 'get_expenses',
    input: JSON.stringify({ start_date: '2026-11-01', end_date: '2026-11-30' }),
    success: true,
    output: row,
    facts: [
      {
        value: '10.00',
        currency: 'EUR',
        role: 'spent',
        categories: ['Food'],
        periods: ['2026-11'],
        row,
      },
      {
        value: '11.00',
        currency: 'USD',
        role: 'spent',
        categories: ['Food'],
        periods: ['2026-11'],
        row,
      },
    ],
  };
  expect(
    checkFinancialTable(
      { ...table(['Category', 'Amount EUR', 'Amount USD'], ['Food', '10.00', '11.00']) },
      [source],
    ),
  ).toBe(true);
});

test.each([
  'rich',
  'pre',
] as const)('harmless compatibility normalization reaches the actual %s delivery', async (mode) => {
  deliveryMode(mode);
  const input = {
    ...table(
      ['ID', 'Category', 'Currency', 'Amount'],
      ['４２', 'Ｆｏｏｄ', 'ＥＵＲ', '１０．００'],
    ),
    title: 'Ｅｘｐｅｎｓｅｓ',
    caption: '\u00a0',
  };
  expect(checkFinancialTable(input, evidence)).toBe(true);
  const result = await deliver(input);
  expect(result.success).toBe(true);
  if (mode === 'rich') {
    const message = richApi.mock.calls[0]?.[0].rich_message;
    expect(message?.blocks[0]).toEqual({ type: 'heading', text: 'Expenses', size: 3 });
    expect(message?.blocks.at(-1)).toEqual({
      type: 'paragraph',
      text: { type: 'italic', text: ' ' },
    });
    expect(richTableCells()[1]?.map((cell) => cell.text)).toEqual(['42', 'Food', 'EUR', '10.00']);
    expect(textApi).not.toHaveBeenCalled();
  } else {
    expect(preText()).toContain('<b>Expenses</b>');
    expect(preText()).toContain('<i> </i>');
    expect(preText()).toMatch(/42\s+\|\s+Food\s+\|\s+EUR\s+\|\s+10\.00(?:\n|<\/pre>)/);
  }
});

test.each([
  'rich',
  'pre',
] as const)('ordinary Markdown retains the same source-backed cells through %s delivery', async (mode) => {
  deliveryMode(mode);
  const input = table(
    ['**ID**', '**Category**', 'Currency', 'Amount', 'Comment'],
    ['\x6042\x60', '**Food**', '*EUR*', '**10.00**', '~~Lunch~~'],
  );
  expect(checkFinancialTable({ ...input }, evidence)).toBe(true);
  const result = await deliver(input);
  expect(result.success).toBe(true);
  if (mode === 'rich') {
    expect(richTableCells()[1]?.map((cell) => cell.text)).toEqual([
      { type: 'code', text: '42' },
      { type: 'bold', text: 'Food' },
      { type: 'italic', text: 'EUR' },
      { type: 'bold', text: '10.00' },
      { type: 'strikethrough', text: 'Lunch' },
    ]);
  } else {
    expect(preText()).toMatch(/42\s+\|\s+Food\s+\|\s+EUR\s+\|\s+10\.00\s+\|\s+Lunch(?:\n|<\/pre>)/);
    expect(preText()).not.toContain('**');
    expect(preText()).not.toContain('~~');
  }
});

test('ordinary text outside the table is refused before any delivery', async () => {
  const input = table(['ID', 'Category', 'Amount EUR'], ['42', 'Food', '10.00']);
  input.markdown += '\n\nAdditional note.';
  expect(checkFinancialTable({ ...input }, evidence)).toBe(false);
  const result = await deliver(input);
  expect(result).toMatchObject({
    success: false,
    operationNotRun: true,
    dataChanged: false,
  });
  expect(richApi).not.toHaveBeenCalled();
  expect(textApi).not.toHaveBeenCalled();
});

test('ordinary raw HTML cell formatting stays outside the financial table contract', async () => {
  const input = table(['Category', 'Amount EUR'], ['<b>Food</b>', '10.00']);
  expect(checkFinancialTable({ ...input }, evidence)).toBe(false);
  const result = await deliver(input);
  expect(result).toMatchObject({
    success: false,
    operationNotRun: true,
    dataChanged: false,
  });
  expect(richApi).not.toHaveBeenCalled();
  expect(textApi).not.toHaveBeenCalled();
});

test.each([
  'rich',
  'pre',
] as const)('the table adapter normalizes its title and caption before %s delivery', async (mode) => {
  deliveryMode(mode);
  const result = await deliver({
    ...table(['Category', 'Amount EUR'], ['Food', '10.00']),
    title: 'Ｅｘｐｅｎｓｅｓ',
    caption: 'Ｆｏｏｄ\u00a0',
  });
  expect(result.success).toBe(true);
  if (mode === 'rich') {
    const message = richApi.mock.calls[0]?.[0].rich_message;
    expect(message?.blocks[0]).toEqual({ type: 'heading', text: 'Expenses', size: 3 });
    expect(message?.blocks.at(-1)).toEqual({
      type: 'paragraph',
      text: { type: 'italic', text: 'Food ' },
    });
  } else {
    expect(preText()).toContain('<b>Expenses</b>');
    expect(preText()).toContain('<i>Food </i>');
  }
});
