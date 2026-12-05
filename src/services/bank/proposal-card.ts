// Renders bank facts and compact, persistent review controls in one Telegram card.
import Big from 'big.js';
import type { CurrencyCode } from '../../config/constants';
import type { BankProposalItem } from '../../database/bank-proposals.types';
import type { BankAccount, BankTransaction, Category, Expense } from '../../database/types';
import { escapeHtml } from '../../utils/html';
import { pluralize } from '../../utils/pluralize';
import { formatAmount } from '../currency/converter';
import { bankOriginalAmount } from './subscription-data';

export interface ProposalCardInput {
  items: BankProposalItem[];
  itemId: number;
  categories: Category[];
  transactions: BankTransaction[];
  displayCurrency: CurrencyCode;
  accounts?: BankAccount[];
  expenses?: Expense[];
  categoryPage?: number;
  reviewTransactionId?: number;
}
export interface ProposalCard {
  text: string;
  reply_markup: { inline_keyboard: { text: string; callback_data: string }[][] };
}
type Button = ProposalCard['reply_markup']['inline_keyboard'][number][number];

function displayAmount(item: BankProposalItem): string {
  return item.payload.amount === null
    ? (item.payload.nativeAmounts ?? [])
        .map((native) => formatAmount(native.amount, native.currency))
        .join(' + ')
    : formatAmount(item.payload.amount, item.payload.currency);
}

function callback(action: string, item: BankProposalItem, ...extra: number[]): string {
  return ['bank_proposal', action, item.id, item.revision, ...extra].join(':');
}

function total(items: BankProposalItem[], currency: CurrencyCode): string {
  const amounts = items.map((item) => {
    if (item.payload.currency === currency) return item.payload.amount;
    if (currency === 'USD') return item.payload.usdAmount;
    if (currency === 'EUR') return item.payload.eurAmount;
    return null;
  });
  if (amounts.every((value): value is number => value !== null)) {
    return formatAmount(
      amounts.reduce((sum, amount) => sum.plus(amount), Big(0)).toNumber(),
      currency,
    );
  }
  const totals = new Map<string, Big>();
  for (const item of items) {
    for (const native of item.payload.amount === null
      ? (item.payload.nativeAmounts ?? [])
      : [{ currency: item.payload.currency, amount: item.payload.amount }]) {
      totals.set(native.currency, (totals.get(native.currency) ?? Big(0)).plus(native.amount));
    }
  }
  return [...totals].map(([code, amount]) => formatAmount(amount.toNumber(), code)).join(' + ');
}

function sourceLine(tx: BankTransaction, matched: boolean): string {
  const original = bankOriginalAmount(tx);
  const amountText = original
    ? formatAmount(original.amount, original.currency)
    : 'сумма не подтверждена';
  const date = `${tx.date.slice(8, 10)}.${tx.date.slice(5, 7)}`;
  const refund = tx.sign_type === 'credit' || tx.sign_type === 'reversal';
  return `${matched ? '✓ ' : ''}${date} · ${refund ? '−' : ''}${amountText}${refund ? ' · возврат' : matched ? ' · уже учтено' : ''}`;
}

function sourceLines(item: BankProposalItem, transactions: BankTransaction[]): string[] {
  const ids = new Set([
    ...item.payload.transactionIds,
    ...item.payload.matchedTransactionIds,
    ...(item.payload.refundTransactionIds ?? []),
  ]);
  const matched = new Set(item.payload.matchedTransactionIds);
  const sources = transactions
    .filter((tx) => ids.has(tx.id))
    .sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
  const visible = sources.length <= 8 ? sources : sources.slice(0, 6);
  const lines = visible.map((tx) =>
    sourceLine(
      tx,
      matched.has(tx.id) || tx.matched_expense_id !== null || tx.matched_receipt_id !== null,
    ),
  );
  if (sources.length > visible.length)
    lines.push(`Ещё операций: ${sources.length - visible.length}`);
  if (matched.size > 0 && !sources.some((tx) => matched.has(tx.id))) {
    lines.push(
      `✓ Уже учтено: ${matched.size} ${pluralize(matched.size, 'списание', 'списания', 'списаний')}`,
    );
  }
  return lines;
}

function navigation(items: BankProposalItem[], index: number): Button[] {
  const buttons: Button[] = [];
  const previous = items[index - 1];
  const next = items[index + 1];
  if (previous) buttons.push({ text: '← Назад', callback_data: callback('view', previous) });
  if (next) buttons.push({ text: 'Дальше →', callback_data: callback('view', next) });
  return buttons;
}

function categoryButtons(item: BankProposalItem, categories: Category[], page: number): Button[][] {
  const byId = new Map(categories.map((category) => [category.id, category]));
  const shown =
    page < 0
      ? item.category_candidates
          .map((id) => byId.get(id))
          .filter((c): c is Category => c !== undefined)
      : categories.slice(Math.max(0, page) * 6, (Math.max(0, page) + 1) * 6);
  const rows: Button[][] = shown.map((category) => [
    {
      text: `${item.category_id === category.id ? '✓ ' : ''}${category.name.slice(0, 70)}`,
      callback_data: callback('choose', item, category.id),
    },
  ]);
  if (page < 0) {
    rows.push([{ text: 'Все категории', callback_data: callback('categories', item, 0) }]);
  } else {
    const nav: Button[] = [];
    if (page > 0)
      nav.push({ text: '← Категории', callback_data: callback('categories', item, page - 1) });
    if ((page + 1) * 6 < categories.length) {
      nav.push({ text: 'Категории →', callback_data: callback('categories', item, page + 1) });
    }
    if (nav.length) rows.push(nav);
  }
  rows.push([{ text: '← К списанию', callback_data: callback('view', item) }]);
  return rows;
}

function purposeButtons(item: BankProposalItem): Button[][] {
  if (!item.payload.purposeQuestion) return [];
  return [
    [
      {
        text:
          item.payload.kind === 'subscription' &&
          item.payload.seriesKey &&
          item.payload.intervalMonths
            ? 'Подписка, график верный'
            : 'Подписка',
        callback_data: callback('purpose_sub', item),
      },
      { text: 'Пополняю сам', callback_data: callback('purpose_manual', item) },
    ],
    [
      { text: 'Разовая покупка', callback_data: callback('purpose_once', item) },
      { text: 'Не знаю', callback_data: callback('purpose_unknown', item) },
    ],
  ];
}

function ordinaryButtons(item: BankProposalItem, categories: Category[]): Button[][] {
  if (item.status === 'recorded' && item.relation_state === 'pending') {
    if (item.payload.purposeQuestion && !['off_cycle', 'amount_change'].includes(item.payload.kind))
      return purposeButtons(item);
    return [
      [
        ...(item.payload.seriesKey
          ? [{ text: 'Та же подписка', callback_data: callback('rel_same', item) }]
          : []),
        { text: 'Новая подписка', callback_data: callback('rel_new', item) },
      ],
      [{ text: 'Не знаю', callback_data: callback('rel_unknown', item) }],
      ...(item.payload.purposeQuestion
        ? purposeButtons(item)
            .map((row) => row.filter((b) => !b.callback_data.includes(':purpose_unknown:')))
            .filter((row) => row.length)
        : []),
    ];
  }
  if (item.status !== 'pending') return [];
  const category = categories.find((candidate) => candidate.id === item.category_id);
  const rows: Button[][] = [];
  if (item.payload.reviewRequired && item.payload.possibleMatches?.length) {
    const first =
      item.payload.possibleMatches?.[0]?.transactionId ?? item.payload.transactionIds[0];
    if (first)
      rows.push([{ text: 'Проверить совпадение', callback_data: callback('review', item, first) }]);
  } else if (
    !item.payload.reviewRequired &&
    item.payload.amount !== null &&
    item.payload.eurAmount !== null &&
    category
  ) {
    rows.push([
      { text: `Записать ${displayAmount(item)}`, callback_data: callback('record', item) },
    ]);
  }
  rows.push([
    {
      text: `Категория: ${category?.name.slice(0, 52) ?? 'выбрать'} ▾`,
      callback_data: callback('categories', item, -1),
    },
  ]);
  rows.push(...purposeButtons(item));
  rows.push([
    { text: 'Пропустить', callback_data: callback('skip', item) },
    { text: 'Больше не предлагать', callback_data: callback('suppress', item) },
  ]);
  return rows;
}

function reviewControls(
  input: ProposalCardInput,
  item: BankProposalItem,
): { lines: string[]; rows: Button[][] } {
  const txId = input.reviewTransactionId;
  const source = input.transactions.find(
    (tx) => tx.id === txId && item.payload.transactionIds.includes(tx.id),
  );
  if (!source) return { lines: [], rows: ordinaryButtons(item, input.categories) };
  const match = item.payload.possibleMatches?.find((value) => value.transactionId === txId);
  const expenses = (input.expenses ?? []).filter((expense) =>
    match?.expenseIds.includes(expense.id),
  );
  const lines = ['', '<b>Это списание уже записано?</b>', sourceLine(source, false)];
  const rows: Button[][] = expenses.slice(0, 3).map((expense) => {
    const label = `${expense.date.slice(8, 10)}.${expense.date.slice(5, 7)} · ${formatAmount(expense.amount, expense.currency)} · ${expense.category}`;
    lines.push(
      `• ${escapeHtml(label.slice(0, 180))}${expense.comment ? ` · ${escapeHtml(expense.comment.slice(0, 100))}` : ''}`,
    );
    return [
      {
        text: `Связать: ${label.slice(0, 60)}`,
        callback_data: callback('link', item, source.id, expense.id),
      },
    ];
  });
  if (!expenses.length) lines.push('Точное совпадение не подтверждено.');
  rows.push([{ text: 'Это новый расход', callback_data: callback('newexpense', item, source.id) }]);
  const reviewSources =
    item.payload.possibleMatches?.map((value) => value.transactionId) ??
    item.payload.transactionIds;
  const current = reviewSources.indexOf(source.id);
  const nav: Button[] = [];
  const previous = reviewSources[current - 1];
  const next = reviewSources[current + 1];
  if (previous) nav.push({ text: '← Списание', callback_data: callback('review', item, previous) });
  if (next) nav.push({ text: 'Списание →', callback_data: callback('review', item, next) });
  if (nav.length) rows.push(nav);
  rows.push([{ text: '← К мерчанту', callback_data: callback('view', item) }]);
  return { lines, rows };
}

export function buildBankProposalCard(input: ProposalCardInput): ProposalCard {
  const index = input.items.findIndex((item) => item.id === input.itemId);
  const item = input.items[index];
  if (!item) return { text: 'Списаний для просмотра нет.', reply_markup: { inline_keyboard: [] } };
  const payload = item.payload;
  const month = new Intl.DateTimeFormat('ru', { month: 'long', year: 'numeric', timeZone: 'UTC' })
    .format(new Date(`${payload.date.slice(0, 7)}-01T12:00:00Z`))
    .replace(' г.', '');
  const title =
    payload.kind === 'monthly'
      ? `Неучтённые списания · ${month}`
      : payload.kind === 'manual_payment'
        ? 'Ручное пополнение'
        : payload.kind === 'one_off'
          ? 'Разовая покупка'
          : payload.kind === 'possible_subscription'
            ? 'Возможная подписка'
            : payload.kind === 'off_cycle'
              ? 'Дополнительное списание'
              : payload.kind === 'amount_change'
                ? 'Сумма регулярного списания изменилась'
                : payload.purposeQuestion ||
                    (payload.recurrenceSource === 'descriptor' && !payload.intervalMonths)
                  ? 'Похоже на подписку'
                  : 'Регулярное списание';
  const labels = {
    pending: payload.reviewRequired ? 'Нужно сверить' : 'К записи',
    recorded: '✓ Записано',
    matched: '✓ Уже учтено',
    skipped: 'Пропущено',
    suppressed: 'Для этого мерчанта отключено',
    stale: 'Данные изменились',
  };
  const remaining = input.items.filter(
    (other) => other.status === 'pending' && !other.payload.reviewRequired,
  );
  const uncertain = input.items.filter(
    (other) => other.status === 'pending' && other.payload.reviewRequired,
  );
  const merchantCount = new Set(remaining.map((other) => other.merchant_key)).size;
  const category = input.categories.find((candidate) => candidate.id === item.category_id);
  const lines = [
    `<b>${title}</b>`,
    `<b>${escapeHtml(payload.merchantName.slice(0, 160))}</b> · ${index + 1} из ${input.items.length}`,
  ];
  const scopes = payload.accountScopes ?? [
    { connectionId: payload.connectionId, accountId: payload.accountId },
  ];
  const accounts =
    input.accounts?.filter((candidate) =>
      scopes.some(
        (scope) =>
          candidate.connection_id === scope.connectionId &&
          candidate.account_id === scope.accountId,
      ),
    ) ?? [];
  if (accounts.length)
    lines.push(
      escapeHtml(
        accounts
          .map((account) =>
            account.title.replace(/\d{12,19}/g, (value) => `••••${value.slice(-4)}`),
          )
          .join(' · ')
          .slice(0, 240),
      ),
    );
  lines.push(
    '',
    `<b>${labels[item.status]}: ${displayAmount(item)}</b>`,
    ...sourceLines(item, input.transactions),
  );
  const showSchedule = ['subscription', 'off_cycle', 'amount_change'].includes(payload.kind);
  const currentPrice = payload.grossAmount ?? payload.amount;
  if (
    showSchedule &&
    payload.expectedAmount !== undefined &&
    currentPrice !== null &&
    payload.expectedAmount !== currentPrice
  ) {
    lines.push(
      `Обычно: ${formatAmount(payload.expectedAmount, payload.currency)} · сейчас: ${formatAmount(currentPrice, payload.currency)}`,
    );
  }
  if (payload.anchorDay && showSchedule) {
    lines.push(
      `Обычно ${payload.anchorDay}-го числа · списано ${Number(payload.date.slice(8, 10))}-го`,
    );
  }
  if (payload.reason) lines.push('', escapeHtml(payload.reason.slice(0, 650)));
  if (item.status === 'pending' && payload.reviewRequired && payload.possibleMatches?.length) {
    lines.push('', 'Возможно, часть суммы уже записана. Сначала проверь совпадения.');
  } else if (item.status === 'pending' && payload.eurAmount === null) {
    lines.push('', 'Для записи нужен подтверждённый курс на дату списания.');
  }
  if (item.status === 'recorded' && item.sheet_state && item.sheet_state !== 'synced') {
    lines.push(
      '',
      item.sheet_state === 'delete_unknown'
        ? 'Не удалось подтвердить удаление из таблицы. Расход и связи сохранены.'
        : item.sheet_state === 'pending'
          ? 'Расход сохранён. Таблица ещё не обновилась.'
          : 'Расход сохранён. Проверяем запись в таблице.',
    );
  }
  if (
    payload.purposeQuestion &&
    (item.status === 'pending' || (item.status === 'recorded' && item.relation_state === 'pending'))
  ) {
    lines.push(
      '',
      'Что это за платёж? «Пополняю сам» запомнит такие пополнения по этому счёту и описанию. Можно записать расход без ответа.',
    );
  } else if (item.status === 'recorded' && item.relation_state === 'pending') {
    lines.push('', 'Это та же подписка или отдельная? Можно оставить без выбора.');
  }
  if (category) lines.push(`Категория: ${escapeHtml(category.name.slice(0, 120))}`);
  lines.push(
    '',
    `Осталось к записи: ${merchantCount} ${pluralize(merchantCount, 'мерчант', 'мерчанта', 'мерчантов')} · ${total(remaining, input.displayCurrency)}`,
  );
  if (uncertain.length) {
    lines.push(
      `Нужно сверить: ${uncertain.length} ${pluralize(uncertain.length, 'карточка', 'карточки', 'карточек')} · ${total(uncertain, input.displayCurrency)}`,
    );
  }
  let rows: Button[][];
  if (input.reviewTransactionId !== undefined && item.status === 'pending') {
    const review = reviewControls(input, item);
    lines.push(...review.lines);
    rows = review.rows;
  } else {
    rows =
      input.categoryPage !== undefined && item.status === 'pending'
        ? categoryButtons(item, input.categories, input.categoryPage)
        : ordinaryButtons(item, input.categories);
  }
  const nav = navigation(input.items, index);
  if (nav.length) rows.push(nav);
  return { text: lines.join('\n'), reply_markup: { inline_keyboard: rows } };
}
