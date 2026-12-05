// Scoped, versioned actions for persistent bank review cards.
import { database } from '../../../database';
import type { BankProposalItem, BankProposalPayload } from '../../../database/bank-proposals.types';
import type { Group } from '../../../database/types';
import {
  refreshBankProposal,
  refreshBankProposalCard,
} from '../../../services/bank/proposal-service';
import { flushBankProposalSheetDelivery } from '../../../services/bank/proposal-sheet-delivery';
import { bankOriginalAmount } from '../../../services/bank/subscription-data';
import { formatAmount } from '../../../services/currency/converter';
import { recordBankProposalExpense } from '../../../services/expense-recorder';

export interface BankProposalCallbackRequest {
  chatId: number | undefined;
  telegramId: number;
  messageId: number | undefined;
  threadId: number | null;
  params: string[];
  answer: (text?: string) => Promise<unknown>;
}

const actions = new Map<string, number>([
  ['record', 0],
  ['view', 0],
  ['categories', 1],
  ['choose', 1],
  ['skip', 0],
  ['suppress', 0],
  ['review', 1],
  ['link', 2],
  ['newexpense', 1],
  ['rel_same', 0],
  ['rel_new', 0],
  ['rel_unknown', 0],
  ['purpose_sub', 0],
  ['purpose_manual', 0],
  ['purpose_once', 0],
  ['purpose_unknown', 0],
]);

function integer(value: string | undefined, minimum = 1): number | null {
  if (value === undefined || !/^-?\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= minimum ? parsed : null;
}

function commentFor(groupId: number, payload: BankProposalPayload): string {
  const sources = database.bankProposals
    .sources(groupId, [...payload.transactionIds, ...(payload.refundTransactionIds ?? [])])
    .sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
  const accounts = database.bankAccounts.findByGroupId(groupId);
  return [
    payload.merchantName,
    ...sources.map((tx) => {
      const original = bankOriginalAmount(tx);
      const amountText = original
        ? formatAmount(original.amount, original.currency)
        : 'сумма не подтверждена';
      const refund = tx.sign_type === 'credit' || tx.sign_type === 'reversal';
      const account = accounts.find(
        (row) => row.connection_id === tx.connection_id && row.account_id === tx.account_id,
      );
      const accountText = account
        ? ` · ${account.title.replace(/\d{12,19}/g, (value) => `••••${value.slice(-4)}`)}`
        : '';
      return `${tx.date} — ${refund ? '−' : ''}${amountText}${refund ? ' (возврат)' : ''}${accountText}`;
    }),
  ].join('\n');
}

/** A changed source or reconciliation result must be shown before a new financial decision. */
function stillCurrent(item: BankProposalItem, group: Group): boolean {
  const current = refreshBankProposal(item, group);
  if (!current) {
    database.bankProposals.markStale(item.id, group.id);
    return false;
  }
  if (JSON.stringify(current) === JSON.stringify(item.payload)) return true;
  database.bankProposals.upsert(group.id, item.batch_id, current);
  return false;
}

export async function handleBankProposalCallback(
  request: BankProposalCallbackRequest,
): Promise<void> {
  const [action, idText, revisionText, ...extraText] = request.params;
  const expected = action ? actions.get(action) : undefined;
  const id = integer(idText);
  const revision = integer(revisionText);
  const extra = extraText.map((value) => integer(value, action === 'categories' ? -1 : 1));
  if (
    expected === undefined ||
    extra.length !== expected ||
    !id ||
    !revision ||
    extra.some((value) => value === null)
  ) {
    await request.answer('Кнопка недействительна');
    return;
  }
  const first = extra[0] ?? 0;
  const second = extra[1] ?? 0;
  const group = request.chatId ? database.groups.findByTelegramGroupId(request.chatId) : null;
  const user = database.users.findByTelegramId(request.telegramId);
  if (
    !group ||
    !user ||
    (!database.groupMembers.isMember(request.telegramId, group.id) && user.group_id !== group.id)
  ) {
    await request.answer('Нет доступа к этой карточке');
    return;
  }
  const item = database.bankProposals.find(id, group.id);
  const batch = item ? database.bankProposals.batch(item.batch_id, group.id) : null;
  if (
    !item ||
    !batch ||
    !request.messageId ||
    batch.telegram_message_id !== request.messageId ||
    batch.message_thread_id !== request.threadId
  ) {
    await request.answer('Эта карточка больше не активна');
    return;
  }
  if (action === 'view' || action === 'categories' || action === 'review') {
    const categoryPage = action === 'categories' ? first : undefined;
    const reviewId = action === 'review' ? first : undefined;
    if (
      categoryPage !== undefined &&
      categoryPage > Math.ceil(database.categories.findByGroupId(group.id).length / 6)
    ) {
      await request.answer('Страница не найдена');
      return;
    }
    if (reviewId !== undefined && !item.payload.transactionIds.includes(reviewId)) {
      await request.answer('Списание не найдено');
      return;
    }
    await request.answer();
    await refreshBankProposalCard(id, group, categoryPage, reviewId);
    return;
  }
  if (action === 'record') {
    const result = database.bankProposals.confirm(
      id,
      group.id,
      revision,
      request.messageId,
      request.threadId,
      () => refreshBankProposal(item, group),
      (payload, category) => {
        if (payload.amount === null || payload.eurAmount === null)
          throw new Error('Bank amount is unavailable');
        return recordBankProposalExpense(
          database.expenses,
          group.id,
          user.id,
          {
            date: payload.date,
            category,
            comment: commentFor(group.id, payload),
            amount: payload.amount,
            currency: payload.currency,
          },
          payload.eurAmount,
        ).id;
      },
    );
    const messages = {
      recorded: 'Расход сохранён',
      already_recorded: 'Этот расход уже сохранён',
      stale: 'Данные изменились. Проверь сумму и нажми ещё раз.',
      unavailable: 'Карточка больше не доступна',
      category_required: 'Выбери категорию',
      rate_required: 'Нужен курс на дату списания',
      review_required: 'Сначала проверь возможные совпадения',
    };
    await request.answer(messages[result.status]);
    if (result.status === 'recorded' || result.status === 'already_recorded') {
      await flushBankProposalSheetDelivery(group.id);
    }
    await refreshBankProposalCard(id, group);
    return;
  }
  if (item.revision !== revision) {
    await request.answer('Карточка обновилась. Проверь данные и нажми ещё раз.');
    await refreshBankProposalCard(id, group);
    return;
  }
  let changed = false;
  if (action === 'choose') {
    changed = database.bankProposals.selectCategory(id, group.id, revision, first);
  } else if (action === 'skip' || action === 'suppress') {
    changed = database.bankProposals.dismiss(
      id,
      group.id,
      revision,
      action === 'skip' ? 'skipped' : 'suppressed',
    );
  } else if (
    action === 'purpose_sub' ||
    action === 'purpose_manual' ||
    action === 'purpose_once' ||
    action === 'purpose_unknown'
  ) {
    changed = database.transaction(
      () =>
        (item.status === 'recorded' || stillCurrent(item, group)) &&
        database.bankProposals.resolvePurpose(
          id,
          group.id,
          revision,
          action === 'purpose_sub'
            ? 'subscription'
            : action === 'purpose_manual'
              ? 'manual'
              : action === 'purpose_once'
                ? 'one_off'
                : 'unknown',
        ),
    );
  } else if (action === 'rel_same' || action === 'rel_new' || action === 'rel_unknown') {
    changed = database.bankProposals.resolveRelation(
      id,
      group.id,
      revision,
      action === 'rel_same' ? 'same' : action === 'rel_new' ? 'new' : 'unknown',
    );
  } else if (action === 'newexpense' || action === 'link') {
    changed = database.transaction(
      () =>
        stillCurrent(item, group) &&
        database.bankProposals.reviewSource(
          id,
          group.id,
          revision,
          first,
          action === 'link' ? second : null,
        ),
    );
  }
  await request.answer(
    changed
      ? action === 'link'
        ? 'Связано с записанным расходом'
        : action === 'suppress'
          ? 'Для этого мерчанта предложения отключены'
          : undefined
      : 'Данные изменились. Проверь карточку.',
  );
  await refreshBankProposalCard(id, group);
}
