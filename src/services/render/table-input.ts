/** One supported table representation supplies both visible validation text and escaped rendering. */
import { Marked, type Token, type Tokens } from 'marked';

interface TableInput {
  title: string;
  markdown: string;
  caption?: string | undefined;
}
interface TableCell {
  text: string;
  html: string;
}
export interface PreparedTableInput extends TableInput {
  headers: TableCell[];
  rows: TableCell[][];
  align: Tokens.Table['align'];
}

// This instance has no effect on the application's other Markdown consumers.
const parser = new Marked({ gfm: true, async: false });

function normalizeText(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .replace(/[−‐‑‒–—﹣]/gu, '-')
    .replace(/&nbsp;/g, ' ')
    .replace(/[\u00a0\u202f]/g, ' ');
}

export function escapeTableHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function inline(tokens: readonly Token[]): TableCell | null {
  let text = '';
  let html = '';
  for (const token of tokens) {
    if (token.type === 'strong' || token.type === 'em' || token.type === 'del') {
      if (!Array.isArray(token.tokens)) return null;
      const child = inline(token.tokens);
      if (!child) return null;
      text += child.text;
      html += `<${token.type}>${child.html}</${token.type}>`;
    } else if (token.type === 'text' || token.type === 'escape' || token.type === 'codespan') {
      if (token.type === 'text' && token.tokens) {
        const child = inline(token.tokens);
        if (!child) return null;
        text += child.text;
        html += child.html;
      } else {
        if (typeof token.text !== 'string') return null;
        const visible = normalizeText(token.text);
        const escaped = escapeTableHtml(visible);
        text += visible;
        html += token.type === 'codespan' ? `<code>${escaped}</code>` : escaped;
      }
    } else {
      // Raw HTML, links, images and other non-text nodes have no financial cell contract.
      return null;
    }
  }
  return { text, html };
}

function cells(source: readonly Tokens.TableCell[]): TableCell[] | null {
  const prepared: TableCell[] = [];
  for (const cell of source) {
    const value = inline(cell.tokens);
    if (!value) return null;
    prepared.push(value);
  }
  return prepared;
}

/** Reject other blocks instead of leaving content outside the validated table visible. */
export function prepareTableInput(input: TableInput): PreparedTableInput | null {
  if (
    typeof input.title !== 'string' ||
    typeof input.markdown !== 'string' ||
    (input.caption !== undefined && typeof input.caption !== 'string')
  )
    return null;
  const title = normalizeText(input.title);
  const markdown = normalizeText(input.markdown);
  const caption = input.caption === undefined ? undefined : normalizeText(input.caption);
  if (!title || !markdown) return null;
  const blocks = parser.lexer(markdown).filter((token) => token.type !== 'space');
  if (blocks.length !== 1 || blocks[0]?.type !== 'table') return null;
  const table = blocks[0] as Tokens.Table;
  const headers = cells(table.header);
  if (!headers?.length || !table.rows.length) return null;
  const rows: TableCell[][] = [];
  for (const row of table.rows) {
    const prepared = cells(row);
    if (!prepared || prepared.length !== headers.length) return null;
    rows.push(prepared);
  }
  return { title, markdown, caption, headers, rows, align: table.align };
}
