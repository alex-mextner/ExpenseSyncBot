// Coordinates deterministic bank analysis, durable notification claims and on-demand review.
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { SUPPORTED_CURRENCIES } from '../../config/constants';
import { database } from '../../database';
import type {
  BankProposalBatch,
  BankProposalItem,
  BankProposalPayload,
} from '../../database/bank-proposals.types';
import type { BankTransaction, Group } from '../../database/types';
import { createLogger } from '../../utils/logger';
import { suggestMerchantCategories } from './category-ranking';
import { buildBankProposalCard } from './proposal-card';
import { ensureBankProposalFxForMonth } from './proposal-fx';
import { flushBankProposalSheetDelivery } from './proposal-sheet-delivery';
import { analyzeBankProposals } from './subscription-detection';
import type {
  BankFxObservation,
  BankProposalAnalysis,
  BankSettlementEvidence,
} from './subscription-types';
import { editMessageText, sendMessage, withChatContext } from './telegram-sender';

const logger = createLogger('bank-proposals');
const activeGroups = new Set<number>();
const transferEvidence = z.object({
  own_transfer: z.object({
    kind: z.literal('card_conversion'),
    purchaseMovementId: z.string().min(1),
    date: z.string(),
    from: z.object({ amount: z.number().positive(), currency: z.enum(SUPPORTED_CURRENCIES) }),
  }),
});

function calendarDate(now: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

function previousMonth(date: string): string {
  return new Date(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 2, 1))
    .toISOString()
    .slice(0, 7);
}

function settlementFacts(transactions: BankTransaction[]): BankSettlementEvidence[] {
  const result: BankSettlementEvidence[] = [];
  for (const tx of transactions) {
    let raw: unknown;
    try {
      raw = JSON.parse(tx.raw_data);
    } catch {
      continue;
    }
    const parsed = transferEvidence.safeParse(raw);
    if (!parsed.success) continue;
    const transfer = parsed.data.own_transfer;
    result.push({
      connectionId: tx.connection_id,
      externalId: transfer.purchaseMovementId,
      currency: transfer.from.currency,
      amount: transfer.from.amount,
      date: transfer.date,
      source: 'bank-linked-card-conversion',
    });
  }
  return result;
}

/** Pure evaluation over currently stored rows; no provider calls or financial mutations. */
export function readBankProposalAnalysis(
  group: Group,
  month: string,
  now = new Date(),
): BankProposalAnalysis {
  const settings = database.queryOne<{ timezone: string }>(
    'SELECT timezone FROM bank_proposal_settings WHERE group_id = ?',
    group.id,
  );
  const transactions = database.bankTransactions.findByGroupId(group.id, {});
  const rates = database.queryAll<BankFxObservation>(
    'SELECT rate_date AS date, currency, usd_per_unit AS usdPerUnit, source FROM bank_fx_rates',
  );
  return analyzeBankProposals({
    transactions,
    accounts: database.bankAccounts.findByGroupId(group.id),
    expenses: database.expenses.findByGroupId(group.id, 100000),
    asOf: calendarDate(now, settings?.timezone ?? 'Europe/Belgrade'),
    month,
    displayCurrency: group.default_currency,
    rates,
    connectionTopics: database.bankConnections.findAllByGroupId(group.id).map((connection) => ({
      connectionId: connection.id,
      topicId: connection.panel_message_thread_id ?? group.active_topic_id,
    })),
    settlementEvidence: settlementFacts(transactions),
    confirmedSeries: database.bankProposals.confirmedSeries(group.id),
    paymentFeedback: database.bankProposals.paymentFeedback(group.id),
    reconciliationHints: database.bankProposals.reconciliationHints(group.id),
    receiptIds: database
      .queryAll<{ id: number }>('SELECT id FROM receipts WHERE group_id = ?', group.id)
      .map((row) => row.id),
  });
}

function proposalThread(group: Group, payload: BankProposalPayload): number | null {
  const connection = payload.connectionId
    ? database.bankConnections.findById(payload.connectionId)
    : null;
  return connection?.group_id === group.id
    ? (connection.panel_message_thread_id ?? group.active_topic_id)
    : group.active_topic_id;
}

function persistCandidates(
  group: Group,
  key: string,
  threadId: number | null,
  candidates: BankProposalPayload[],
): BankProposalBatch {
  const batch = database.bankProposals.ensureBatch(group.id, key, threadId);
  const keys = new Set(candidates.map((candidate) => candidate.key));
  for (const candidate of candidates) database.bankProposals.upsert(group.id, batch.id, candidate);
  for (const existing of database.bankProposals.list(batch.id, group.id)) {
    if (existing.status === 'pending' && !keys.has(existing.candidate_key)) {
      database.bankProposals.markStale(existing.id, group.id);
    }
  }
  return batch;
}

async function enrichItem(item: BankProposalItem, group: Group): Promise<void> {
  if (item.status !== 'pending' || item.category_candidates.length > 0) return;
  const account = database.bankAccounts
    .findByGroupId(group.id)
    .find(
      (candidate) =>
        candidate.connection_id === item.payload.connectionId &&
        candidate.account_id === item.payload.accountId,
    );
  const result = await suggestMerchantCategories({
    groupId: group.id,
    merchantKey: item.merchant_key,
    merchantName: item.payload.merchantName,
    mcc: item.payload.mcc,
    txIds: item.payload.transactionIds,
    ...(account ? { accountHint: account.title } : {}),
  });
  database.bankProposals.setCategories(
    item.id,
    group.id,
    result.candidates.map((candidate) => candidate.categoryId),
  );
}

export function bankProposalCard(
  itemId: number,
  group: Group,
  categoryPage?: number,
  reviewTransactionId?: number,
) {
  const item = database.bankProposals.find(itemId, group.id);
  const items = item ? database.bankProposals.list(item.batch_id, group.id) : [];
  const ids = items.flatMap((row) => [
    ...row.payload.transactionIds,
    ...row.payload.matchedTransactionIds,
    ...(row.payload.refundTransactionIds ?? []),
  ]);
  return buildBankProposalCard({
    items,
    itemId,
    transactions: database.bankProposals.sources(group.id, ids),
    categories: database.categories.findByGroupId(group.id),
    displayCurrency: group.default_currency,
    accounts: database.bankAccounts.findByGroupId(group.id),
    expenses: database.expenses.findByGroupId(group.id, 100000),
    ...(reviewTransactionId === undefined ? {} : { reviewTransactionId }),
    ...(categoryPage === undefined ? {} : { categoryPage }),
  });
}

/** Reevaluate an existing candidate synchronously for the atomic confirmation transaction. */
export function refreshBankProposal(
  item: BankProposalItem,
  group: Group,
): BankProposalPayload | null {
  const analysis = readBankProposalAnalysis(group, item.payload.date.slice(0, 7));
  const candidates = item.payload.kind === 'monthly' ? analysis.monthly : analysis.subscriptions;
  return candidates.find((candidate) => candidate.key === item.candidate_key) ?? null;
}

export async function refreshBankProposalCard(
  itemId: number,
  group: Group,
  categoryPage?: number,
  reviewTransactionId?: number,
): Promise<void> {
  const existing = database.bankProposals.find(itemId, group.id);
  if (!existing) return;
  const batch = database.bankProposals.batch(existing.batch_id, group.id);
  if (!batch?.telegram_message_id) return;
  if (existing.payload.kind === 'monthly') {
    const analysis = readBankProposalAnalysis(group, existing.payload.date.slice(0, 7));
    persistCandidates(
      group,
      batch.period_key,
      batch.message_thread_id,
      analysis.monthly.filter(
        (candidate) => proposalThread(group, candidate) === batch.message_thread_id,
      ),
    );
  } else {
    const current = refreshBankProposal(existing, group);
    if (current) database.bankProposals.upsert(group.id, batch.id, current);
    else database.bankProposals.markStale(itemId, group.id);
  }
  const latest = database.bankProposals.find(itemId, group.id);
  const selected =
    latest?.status === 'stale'
      ? (database.bankProposals
          .list(batch.id, group.id)
          .find((item) => item.status === 'pending' && item.merchant_key === existing.merchant_key)
          ?.id ?? itemId)
      : itemId;
  await renderBoundCard(batch, group, selected, categoryPage, reviewTransactionId);
}

async function renderBoundCard(
  batch: BankProposalBatch,
  group: Group,
  itemId: number,
  categoryPage?: number,
  reviewTransactionId?: number,
): Promise<void> {
  const messageId = batch.telegram_message_id;
  if (!messageId) return;
  const item = database.bankProposals.find(itemId, group.id);
  if (item) await enrichItem(item, group);
  const card = bankProposalCard(itemId, group, categoryPage, reviewTransactionId);
  const hash = createHash('sha256').update(JSON.stringify(card)).digest('hex');
  if (hash === batch.render_hash && batch.current_item_id === itemId) return;
  await withChatContext(group.telegram_group_id, batch.message_thread_id, () =>
    editMessageText(messageId, card.text, {
      reply_markup: card.reply_markup,
      throwOnError: true,
    }),
  );
  database.exec(
    'UPDATE bank_proposal_batches SET current_item_id = ?, render_hash = ? WHERE id = ? AND group_id = ?',
    itemId,
    hash,
    batch.id,
    group.id,
  );
}

async function deliverBatch(
  batch: BankProposalBatch,
  group: Group,
  requested = false,
): Promise<void> {
  const items = database.bankProposals.list(batch.id, group.id);
  const selected = items.find((item) => item.id === batch.current_item_id);
  const first =
    selected ??
    items.find((item) => item.status === 'pending') ??
    (requested ? items[0] : undefined);
  if (!first) return;
  if (!requested && batch.delivery_state !== 'pending') {
    if (batch.delivery_state === 'sent') await renderBoundCard(batch, group, first.id);
    return;
  }
  await enrichItem(first, group);
  const card = bankProposalCard(first.id, group);
  if (!requested && !database.bankProposals.claimDelivery(batch.id, group.id)) return;
  if (requested && batch.delivery_state === 'pending')
    database.bankProposals.claimDelivery(batch.id, group.id);
  try {
    const message = await withChatContext(group.telegram_group_id, batch.message_thread_id, () =>
      sendMessage(card.text, { reply_markup: card.reply_markup }),
    );
    if (message) {
      database.bankProposals.bindMessage(batch.id, group.id, message.message_id);
      const hash = createHash('sha256').update(JSON.stringify(card)).digest('hex');
      database.exec(
        'UPDATE bank_proposal_batches SET current_item_id = ?, render_hash = ? WHERE id = ? AND group_id = ?',
        first.id,
        hash,
        batch.id,
        group.id,
      );
    } else database.bankProposals.markDeliveryUnknown(batch.id, group.id);
  } catch (error) {
    database.bankProposals.markDeliveryUnknown(batch.id, group.id);
    throw error;
  }
}

function monthsToReview(enabledAt: string, asOf: string): string[] {
  const latest = previousMonth(asOf);
  let month = previousMonth(enabledAt.slice(0, 10));
  const months: string[] = [];
  while (month <= latest) {
    months.push(month);
    const date = new Date(`${month}-01T12:00:00Z`);
    date.setUTCMonth(date.getUTCMonth() + 1);
    month = date.toISOString().slice(0, 7);
  }
  return months;
}

/** Called after collection and by a scheduled catch-up, including when legacy cards are disabled. */
export async function processBankProposals(groupId: number, now = new Date()): Promise<void> {
  if (activeGroups.has(groupId)) return;
  const settings = database.bankProposals.settings(groupId);
  const group = database.groups.findById(groupId);
  if (!group) return;
  activeGroups.add(groupId);
  try {
    await flushBankProposalSheetDelivery(groupId);
    if (!settings?.enabled || !settings.enabled_at) return;
    const enabledAt = Date.parse(settings.enabled_at);
    const asOf = calendarDate(now, settings.timezone);
    await ensureBankProposalFxForMonth(asOf.slice(0, 7), asOf);
    await ensureBankProposalFxForMonth(previousMonth(asOf), asOf);
    const current = readBankProposalAnalysis(group, previousMonth(asOf), now);
    for (const candidate of current.subscriptions) {
      const sources = database.bankProposals.sources(groupId, candidate.transactionIds);
      const fresh = sources.some(
        (tx) =>
          tx.booking_origin === 'live' &&
          tx.booked_at &&
          Date.parse(tx.booked_at) >= enabledAt &&
          Date.parse(tx.booked_at) <= now.getTime(),
      );
      if (!fresh) continue;
      const batch = persistCandidates(
        group,
        `live:${candidate.key}`,
        proposalThread(group, candidate),
        [candidate],
      );
      await deliverBatch(batch, group);
    }
    for (const month of monthsToReview(
      calendarDate(new Date(settings.enabled_at), settings.timezone),
      asOf,
    )) {
      if (month !== previousMonth(asOf)) await ensureBankProposalFxForMonth(month, asOf);
      const analysis =
        month === previousMonth(asOf) ? current : readBankProposalAnalysis(group, month, now);
      const byTopic = new Map<number | null, BankProposalPayload[]>();
      for (const old of database.queryAll<BankProposalBatch>(
        'SELECT * FROM bank_proposal_batches WHERE group_id = ? AND period_key LIKE ?',
        group.id,
        `monthly:${month}:topic:%`,
      ))
        byTopic.set(old.message_thread_id, []);
      for (const candidate of analysis.monthly) {
        const topic = proposalThread(group, candidate);
        const items = byTopic.get(topic) ?? [];
        items.push(candidate);
        byTopic.set(topic, items);
      }
      for (const [topic, candidates] of byTopic) {
        const batch = persistCandidates(
          group,
          `monthly:${month}:topic:${topic ?? 0}`,
          topic,
          candidates,
        );
        await deliverBatch(batch, group);
      }
    }
  } catch (error) {
    logger.error({ err: error, groupId }, 'Bank proposal cycle failed');
  } finally {
    activeGroups.delete(groupId);
  }
}

/** An explicit command may open a fresh view; it does not enable automatic delivery. */
export async function showBankProposals(
  group: Group,
  month: string | undefined,
  threadId: number | null,
): Promise<void> {
  const settings = database.bankProposals.settings(group.id);
  const asOf = calendarDate(new Date(), settings?.timezone ?? 'Europe/Belgrade');
  const target = month ?? previousMonth(asOf);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(target) || target >= asOf.slice(0, 7)) {
    await sendMessage('Укажи завершённый месяц: /bank proposals 2026-11');
    return;
  }
  await ensureBankProposalFxForMonth(target, asOf);
  const analysis = readBankProposalAnalysis(group, target);
  const unresolved = new Set(
    analysis.diagnostics.flatMap((diagnostic) => diagnostic.transactionIds),
  ).size;
  const candidates = analysis.monthly.filter(
    (candidate) => proposalThread(group, candidate) === threadId,
  );
  const batch = persistCandidates(
    group,
    `monthly:${target}:topic:${threadId ?? 0}`,
    threadId,
    candidates,
  );
  if (database.bankProposals.list(batch.id, group.id).length === 0) {
    await sendMessage(
      unresolved > 0
        ? `За ${target} пока нет подтверждённых сумм к записи. Не удалось полностью проверить списания: ${unresolved}. Нужны данные о завершении платежа, возврате или курсе на его дату.`
        : `За ${target} нет списаний, которые сейчас можно предложить к записи.`,
    );
    return;
  }
  await deliverBatch(batch, group, true);
}
