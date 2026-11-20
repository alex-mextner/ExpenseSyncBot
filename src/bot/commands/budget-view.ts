// Rich Telegram HTML budget overview: aligned <pre> table, RU month name, safe 4096-char chunking

import { endOfMonth, format, startOfMonth } from 'date-fns';
import { getCategoryEmoji } from '../../config/category-emojis';
import { BASE_CURRENCY, type CurrencyCode } from '../../config/constants';
import { database } from '../../database';
import { computeBudgetProgress } from '../../database/repositories/budget.repository';
import type { Budget } from '../../database/types';
import { spendingAnalytics } from '../../services/analytics/spending-analytics';
import type { CategoryTaAnalysis } from '../../services/analytics/ta/analyzer';
import { type BudgetExpense, buildBudgetTotals } from '../../services/currency/budget-totals';
import { convertCurrency, formatAmount } from '../../services/currency/converter';
import { sumExpensesInCurrency } from '../../services/currency/totals';
import { escapeHtml, packHtmlBlocks } from '../../utils/html';
import { formatMonthYearRu } from '../../utils/ru-date';

const TABLE_CHUNK_LIMIT = 3500;
const MAX_NAME_WIDTH = 16;
const MAX_FORECAST_LINES = 10;

interface CategoryRow {
  budget: Budget;
  spent: number;
  percentage: number;
  isExceeded: boolean;
  isWarning: boolean;
}

interface CurrencyTotal {
  spent: number;
  limit: number;
  percentage: number;
}

function percent(spent: number, limit: number): number {
  return limit > 0 ? Math.round((spent / limit) * 100) : 0;
}

function marker(row: CategoryRow): string {
  if (row.budget.limit_amount <= 0) return '⚪';
  if (row.isExceeded) return '🔴';
  return row.isWarning ? '🟡' : '🟢';
}

function truncateName(name: string): string {
  const chars = Array.from(name);
  return chars.length > MAX_NAME_WIDTH ? `${chars.slice(0, MAX_NAME_WIDTH - 1).join('')}…` : name;
}

function padCell(cell: string, width: number, align: 'left' | 'right'): string {
  // Pad by code points: String#padEnd counts UTF-16 units, which misaligns emoji cells.
  const gap = ' '.repeat(Math.max(0, width - Array.from(cell).length));
  return align === 'right' ? `${gap}${cell}` : `${cell}${gap}`;
}

/** Pad every column to its widest cell so rows line up in a monospace <pre>. */
function alignColumns(rows: string[][], align: Array<'left' | 'right'>): string[] {
  const widths = (rows[0] ?? []).map((_, col) =>
    Math.max(...rows.map((row) => Array.from(row[col] ?? '').length)),
  );
  return rows.map((row) =>
    row.map((cell, col) => padCell(cell, widths[col] ?? 0, align[col] ?? 'left')).join(' '),
  );
}

function wrapPre(lines: string[]): string {
  return `<pre>${lines.map(escapeHtml).join('\n')}</pre>`;
}

function loadRows(
  groupId: number,
  budgets: Budget[],
  now: Date,
): { rows: CategoryRow[]; expenses: BudgetExpense[] } {
  const totals = database.expenses.getCategoryCurrencyTotals(
    groupId,
    format(startOfMonth(now), 'yyyy-MM-dd'),
    format(endOfMonth(now), 'yyyy-MM-dd'),
  );
  const rows = budgets.map((budget) => {
    const spent = sumExpensesInCurrency(
      totals.filter((row) => row.category === budget.category),
      budget.currency,
    );
    const progress = computeBudgetProgress(budget, spent);
    return {
      budget,
      spent,
      percentage: progress.percentage,
      isExceeded: budget.limit_amount > 0 && progress.is_exceeded,
      isWarning: budget.limit_amount > 0 && progress.is_warning,
    };
  });
  rows.sort(
    (a, b) => b.percentage - a.percentage || a.budget.category.localeCompare(b.budget.category),
  );
  return { rows, expenses: totals };
}

function sumByCurrency(
  rows: CategoryRow[],
  expenses: readonly BudgetExpense[],
): Map<CurrencyCode, CurrencyTotal> {
  const totals = new Map<CurrencyCode, CurrencyTotal>();
  for (const currency of new Set(rows.map((row) => row.budget.currency))) {
    const budgets = rows.filter((row) => row.budget.currency === currency).map((row) => row.budget);
    const result = buildBudgetTotals(expenses, budgets, currency);
    totals.set(currency, {
      spent: result.totalSpentDisplay,
      limit: result.totalBudgetDisplay,
      percentage: result.percentage,
    });
  }
  return totals;
}

function totalsBlock(
  groupId: number,
  rows: CategoryRow[],
  expenses: readonly BudgetExpense[],
): string {
  const activeRows = rows.filter((row) => row.budget.limit_amount > 0);
  const totals = sumByCurrency(activeRows, expenses);
  const cells = [...totals].map(([currency, { spent, limit, percentage }]) => [
    `Итого активные ${currency}`,
    formatAmount(spent, currency),
    '/',
    formatAmount(limit, currency),
    `${percentage}%`,
  ]);
  if (totals.size > 1) {
    const display = database.groups.findById(groupId)?.default_currency ?? BASE_CURRENCY;
    const all = buildBudgetTotals(
      expenses,
      rows.map((row) => row.budget),
      display,
    );
    cells.push([
      `Всего активные ≈ ${display}`,
      formatAmount(all.totalSpentDisplay, display),
      '/',
      formatAmount(all.totalBudgetDisplay, display),
      `${all.percentage}%`,
    ]);
  }
  const activeBlock =
    cells.length > 0
      ? wrapPre(alignColumns(cells, ['left', 'right', 'left', 'right', 'right']))
      : 'Активные бюджеты не установлены.';
  const disabledCategories = new Set(
    rows.filter((row) => row.budget.limit_amount <= 0).map((row) => row.budget.category),
  );
  if (disabledCategories.size === 0) return activeBlock;
  const display = database.groups.findById(groupId)?.default_currency ?? BASE_CURRENCY;
  const listedCategories = new Set(rows.map((row) => row.budget.category));
  const disabledSpent = sumExpensesInCurrency(
    expenses.filter((expense) => disabledCategories.has(expense.category)),
    display,
  );
  const listedSpent = sumExpensesInCurrency(
    expenses.filter((expense) => listedCategories.has(expense.category)),
    display,
  );
  return `${activeBlock}\nРасходы в отключённых категориях: ${formatAmount(disabledSpent, display, true)}\nВсего записано по указанным категориям: ${formatAmount(listedSpent, display, true)}`;
}

/** Table rows packed into <pre> blocks that each stay well under the Telegram limit. */
function tableBlocks(rows: CategoryRow[]): string[] {
  const cells = rows.map((row) => [
    `${marker(row)} ${truncateName(row.budget.category)}`,
    formatAmount(row.spent, row.budget.currency),
    '/',
    formatAmount(row.budget.limit_amount, row.budget.currency),
    row.budget.limit_amount > 0 ? `${row.percentage}%` : 'выкл.',
  ]);
  // Marker emoji + space prefix are identical in width for every row, so pad names only.
  const lines = alignColumns(cells, ['left', 'right', 'left', 'right', 'right']);
  const blocks: string[] = [];
  let chunk: string[] = [];
  let size = 0;
  for (const line of lines) {
    const lineSize = escapeHtml(line).length + 1;
    if (chunk.length > 0 && size + lineSize > TABLE_CHUNK_LIMIT) {
      blocks.push(wrapPre(chunk));
      chunk = [];
      size = 0;
    }
    chunk.push(line);
    size += lineSize;
  }
  if (chunk.length > 0) blocks.push(wrapPre(chunk));
  return blocks;
}

/** One forecast insight line, or null when the category is not newsworthy. */
function forecastInsight(cat: CategoryTaAnalysis, row: CategoryRow): string | null {
  const forecast = Math.round(
    convertCurrency(cat.forecasts.ensemble, BASE_CURRENCY, row.budget.currency),
  );
  const forecastPct = percent(forecast, row.budget.limit_amount);
  const rising = cat.trend.direction === 'rising';
  if (!(forecastPct >= 80 || cat.anomaly.isAnomaly || (rising && cat.trend.confidence >= 0.6))) {
    return null;
  }
  const arrow = rising ? '↑' : cat.trend.direction === 'falling' ? '↓' : '→';
  const warn = cat.anomaly.isAnomaly ? ' ⚠️' : '';
  return `${getCategoryEmoji(cat.category)} ${escapeHtml(cat.category)}: прогноз ${formatAmount(forecast, row.budget.currency)} ${arrow}${warn}`;
}

function forecastBlock(groupId: number, rows: CategoryRow[]): string | null {
  const analysis = spendingAnalytics.getFinancialSnapshot(groupId).technicalAnalysis;
  if (!analysis) return null;
  const insights: string[] = [];
  for (const cat of analysis.categories) {
    const row = rows.find((r) => r.budget.category === cat.category);
    if (!row) continue;
    const insight = forecastInsight(cat, row);
    if (insight) insights.push(insight);
  }
  if (insights.length === 0) return null;
  // N+2 rule: never hide fewer than 3 lines behind "и ещё N".
  const hidden = insights.length - MAX_FORECAST_LINES;
  const visible = hidden >= 3 ? insights.slice(0, MAX_FORECAST_LINES) : insights;
  const tail = hidden >= 3 ? `\n… и ещё ${hidden}` : '';
  return `<b>Прогноз на месяц</b>\n${visible.join('\n')}${tail}`;
}

/** Build the budget overview as one or more Telegram HTML messages. */
export function formatBudgetProgress(
  groupId: number,
  now: Date = new Date(),
): { messages: string[]; hasBudgets: boolean } {
  const title = `📊 <b>Бюджет на ${formatMonthYearRu(now)}</b>`;
  const budgets = database.budgets.getAllBudgetsForMonth(groupId, format(now, 'yyyy-MM'));
  if (budgets.length === 0) {
    return { messages: [`${title}\n\nБюджеты не установлены.`], hasBudgets: false };
  }

  const { rows, expenses } = loadRows(groupId, budgets, now);
  const disabledLegend = budgets.some((budget) => budget.limit_amount <= 0) ? ' · ⚪ отключён' : '';
  const legend = `<i>🟢 в рамках · 🟡 от 90% · 🔴 превышен${disabledLegend}</i>`;
  const blocks = [
    `${title}\n${legend}`,
    totalsBlock(groupId, rows, expenses),
    ...tableBlocks(rows),
  ];
  const forecast = forecastBlock(groupId, rows);
  if (forecast) blocks.push(forecast);
  return { messages: packHtmlBlocks(blocks), hasBudgets: true };
}

/** Confirmation text after a budget was written (used by /budget set and the prompt flow). */
export function formatBudgetSetMessage(params: {
  category: string;
  amount: number;
  currency: CurrencyCode;
  sheetsSynced: boolean;
  sheetsConnected: boolean;
}): string {
  const { category, amount, currency, sheetsSynced, sheetsConnected } = params;
  const summary = `Бюджет установлен: ${getCategoryEmoji(category)} ${escapeHtml(category)} = ${formatAmount(amount, currency)}`;
  if (sheetsSynced) return summary;
  if (sheetsConnected) {
    return `${summary}\n\nНе удалось записать в Google Sheets. Используй /budget sync позже.`;
  }
  return `${summary}\n\nПодключи Google Sheets (/connect) чтобы синхронизировать бюджеты.`;
}
