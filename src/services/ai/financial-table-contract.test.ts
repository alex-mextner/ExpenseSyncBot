/** Benign table contracts bind every structural cell and share the representation sent to rendering. */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { createMockLogger } from '../../test-utils/mocks/logger';
import { buildMdTableHtml } from '../render/md-table-html';
import type { RenderTableInput } from '../render/table-renderer';
import type { FinancialToolEvidence } from './financial-evidence';

const logMock = createMockLogger();
const renderMock = mock((_input: RenderTableInput) => Promise.resolve(Buffer.from('table')));
const sendPhoto = mock((_image: Buffer) => Promise.resolve());
mock.module('../../utils/logger', () => ({ createLogger: () => logMock, logger: logMock }));
mock.module('../render/table-renderer', () => ({ renderTableToPng: renderMock }));

const { ctx, executeTool, resetAllMocks } = await import('./tool-executor.test-support');
const { checkFinancialTable } = await import('./financial-evidence');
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

function table(headers: string[], row: string[]) {
  return {
    title: 'Expenses',
    markdown: `| ${headers.join(' | ')} |\n| ${headers.map(() => '---').join(' | ')} |\n| ${row.join(' | ')} |`,
  };
}

beforeEach(() => {
  resetAllMocks();
  renderMock.mockClear();
  sendPhoto.mockClear();
  logMock.error.mockClear();
  logMock.warn.mockClear();
});
afterEach(() => {
  expect(logMock.error).not.toHaveBeenCalled();
  expect(logMock.warn).not.toHaveBeenCalled();
});

test('a plain source-backed table binds its category, ID, currency and amount', async () => {
  const input = table(['ID', 'Category', 'Currency', 'Amount'], ['42', 'Food', 'EUR', '10.00']);
  expect(checkFinancialTable(input, evidence)).toBe(true);
  const result = await executeTool('render_table', input, { ...ctx, sendPhoto });
  expect(result.success).toBe(true);
  expect(renderMock).toHaveBeenCalledTimes(1);
  expect(renderMock.mock.calls[0]?.[0]).toMatchObject(input);
});

test('category aliases cannot create a second unchecked structural column', () => {
  const input = table(
    ['ID', 'Category', 'Категория', 'Amount EUR'],
    ['42', 'Food', 'Transport', '10.00'],
  );
  expect(checkFinancialTable(input, evidence)).toBe(false);
});

test('ID aliases cannot create an ambiguous duplicate structural column', () => {
  const input = table(
    ['ID', 'Идентификатор', 'Category', 'Amount EUR'],
    ['42', '42', 'Food', '10.00'],
  );
  expect(checkFinancialTable(input, evidence)).toBe(false);
});

test('currency aliases cannot create an ambiguous duplicate structural column', () => {
  const input = table(
    ['ID', 'Category', 'Currency', 'Валюта', 'Amount'],
    ['42', 'Food', 'EUR', 'EUR', '10.00'],
  );
  expect(checkFinancialTable(input, evidence)).toBe(false);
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
      table(['Category', 'Amount EUR', 'Amount USD'], ['Food', '10.00', '11.00']),
      [source],
    ),
  ).toBe(true);
});

test('harmless compatibility normalization is identical for validation and rendering', async () => {
  const input = {
    ...table(
      ['ID', 'Category', 'Currency', 'Amount'],
      ['４２', 'Ｆｏｏｄ', 'ＥＵＲ', '１０．００'],
    ),
    title: 'Ｅｘｐｅｎｓｅｓ',
    caption: '\u00a0',
  };
  expect(checkFinancialTable(input, evidence)).toBe(true);
  const result = await executeTool('render_table', input, { ...ctx, sendPhoto });
  expect(result.success).toBe(true);
  expect(renderMock.mock.calls[0]?.[0]).toMatchObject({
    ...table(['ID', 'Category', 'Currency', 'Amount'], ['42', 'Food', 'EUR', '10.00']),
    caption: ' ',
  });
});

test('ordinary Markdown formatting retains the same visible source-backed cells', () => {
  const input = table(
    ['**ID**', '**Category**', 'Currency', 'Amount', 'Comment'],
    ['`42`', '**Food**', '*EUR*', '**10.00**', '~~Lunch~~'],
  );
  expect(checkFinancialTable(input, evidence)).toBe(true);
  const html = buildMdTableHtml(input);
  expect(html).toContain('<strong>Food</strong>');
  expect(html).toContain('<em>EUR</em>');
  expect(html).toContain('<code>42</code>');
  expect(html).toContain('<del>Lunch</del>');
});

test('ordinary text outside the table is refused by the rendering entry point', async () => {
  const input = {
    ...table(['ID', 'Category', 'Amount EUR'], ['42', 'Food', '10.00']),
  };
  input.markdown += '\n\nAdditional note.';
  expect(checkFinancialTable(input, evidence)).toBe(false);
  const result = await executeTool('render_table', input, { ...ctx, sendPhoto });
  expect(result.success).toBe(false);
  expect(renderMock).not.toHaveBeenCalled();
  expect(sendPhoto).not.toHaveBeenCalled();
});

test('the pure HTML builder displays the same canonical title and caption', () => {
  const html = buildMdTableHtml({
    ...table(['Category', 'Amount EUR'], ['Food', '10.00']),
    title: 'Ｅｘｐｅｎｓｅｓ',
    caption: 'Ｆｏｏｄ\u00a0',
  });
  expect(html).toContain('<div class="title">Expenses</div>');
  expect(html).toContain('<div class="caption">Food </div>');
});
