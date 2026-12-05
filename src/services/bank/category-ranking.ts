// Builds up to three group-owned category candidates from confirmed history, rules and Jev.
import { env } from '../../config/env';
import { database } from '../../database';
import { recordAiUsage } from '../ai/usage-recorder';
import {
  type CategoryDecision,
  type CategoryHistory,
  rankMerchantCategories,
} from './category-jev';
import { getMccLabel } from './mcc-labels';
import { getMerchantEvidence, type MerchantLookupResult } from './merchant-lookup';

export interface MerchantCategoryInput {
  groupId: number;
  merchantKey: string;
  merchantName: string;
  mcc: number | null;
  country?: string;
  txIds?: number[];
  payerName?: string;
  accountHint?: string;
}
interface RankingOptions {
  rank?: typeof rankMerchantCategories;
  lookup?: typeof getMerchantEvidence;
}
export interface MerchantCategoryCandidate {
  categoryId: number;
  name: string;
  source: 'rule' | 'history' | 'jev' | 'fallback';
  probability?: number;
}
export interface MerchantCategorySuggestions {
  candidates: MerchantCategoryCandidate[];
  jevStatus: 'ranked' | 'unavailable' | 'not_needed';
  lookupStatus: 'cached' | 'researched' | 'unavailable' | 'not_needed';
  reason?: string;
}
interface HistoryRow extends CategoryHistory {
  totalCount: number;
}
interface HistoryCategoryRow extends Omit<HistoryRow, 'categoryId'> {
  category: string;
}

function confirmedHistory(input: MerchantCategoryInput): HistoryRow[] {
  const ids = (input.txIds ?? []).filter((id) => Number.isSafeInteger(id) && id > 0).slice(0, 50);
  const accountMatch = ids.length
    ? `EXISTS (SELECT 1 FROM bank_transactions selected
    WHERE selected.id IN (${ids.map(() => '?').join(',')}) AND selected.connection_id = bt.connection_id
      AND selected.account_id = bt.account_id)`
    : '0';
  const rows = database.queryAll<HistoryCategoryRow>(
    `SELECT e.category,
      COUNT(DISTINCT CASE WHEN LOWER(TRIM(COALESCE(bt.merchant_normalized, bt.merchant, ''))) IN (?, ?) THEN e.id END) AS merchantCount,
      COUNT(DISTINCT CASE WHEN bt.mcc = ? THEN e.id END) AS mccCount,
      COUNT(DISTINCT CASE WHEN ${accountMatch} THEN e.id END) AS payerCount,
      COUNT(DISTINCT e.id) AS totalCount
    FROM expenses e
    LEFT JOIN bank_transactions bt ON (bt.matched_expense_id = e.id OR
      (bt.matched_receipt_id IS NOT NULL AND bt.matched_receipt_id = e.receipt_id))
      AND EXISTS (SELECT 1 FROM bank_connections bc WHERE bc.id = bt.connection_id AND bc.group_id = e.group_id)
    WHERE e.group_id = ? GROUP BY e.category
    ORDER BY merchantCount DESC, payerCount DESC, mccCount DESC, totalCount DESC, e.category`,
    input.merchantName.trim().toLowerCase(),
    input.merchantKey.trim().toLowerCase(),
    input.mcc,
    ...ids,
    input.groupId,
  );
  const idsByName = new Map(
    database.categories
      .findByGroupId(input.groupId)
      .map((category) => [category.name.trim().toLowerCase(), category.id]),
  );
  const totals = new Map<number, HistoryRow>();
  for (const row of rows) {
    const categoryId = idsByName.get(row.category.trim().toLowerCase());
    if (categoryId === undefined) continue;
    const total = totals.get(categoryId) ?? {
      categoryId,
      merchantCount: 0,
      mccCount: 0,
      payerCount: 0,
      totalCount: 0,
    };
    total.merchantCount += row.merchantCount;
    total.mccCount += row.mccCount;
    total.payerCount += row.payerCount;
    total.totalCount += row.totalCount;
    totals.set(categoryId, total);
  }
  return [...totals.values()].sort(
    (a, b) =>
      b.merchantCount - a.merchantCount ||
      b.payerCount - a.payerCount ||
      b.mccCount - a.mccCount ||
      b.totalCount - a.totalCount ||
      a.categoryId - b.categoryId,
  );
}

function manualCategoryIds(input: MerchantCategoryInput): number[] {
  const names = new Set(
    database.merchantRules
      .findApproved()
      .filter(
        (rule) =>
          rule.source === 'manual' &&
          rule.category &&
          rule.replacement.trim().toLowerCase() === input.merchantName.trim().toLowerCase(),
      )
      .map((rule) => rule.category?.trim().toLowerCase()),
  );
  return database.categories
    .findByGroupId(input.groupId)
    .filter((category) => names.has(category.name.trim().toLowerCase()))
    .map((category) => category.id);
}

function makeCandidates(
  groupId: number,
  proposed: Omit<MerchantCategoryCandidate, 'name'>[],
): MerchantCategoryCandidate[] {
  const current = new Map(
    database.categories.findByGroupId(groupId).map((category) => [category.id, category.name]),
  );
  const result: MerchantCategoryCandidate[] = [];
  for (const item of proposed) {
    const name = current.get(item.categoryId);
    if (!name || result.some((existing) => existing.categoryId === item.categoryId)) continue;
    result.push({ ...item, name });
    if (result.length === 3) break;
  }
  return result;
}

function recordDecision(result: CategoryDecision): void {
  if (!result.usage) return;
  const usage = result.usage;
  recordAiUsage([
    {
      at: Date.now() - usage.durationMs,
      provider: 'jev',
      model: usage.model,
      chain: 'decision',
      purpose: 'merchant_category',
      outcome: result.status === 'ranked' ? 'ok' : 'error',
      errorClass: result.status === 'ranked' ? null : 'other',
      httpStatus: result.status === 'ranked' ? null : usage.httpStatus,
      durationMs: usage.durationMs,
      promptTokens: usage.inputTokens,
      completionTokens: usage.outputTokens,
      reasoningTokens: null,
      cachedTokens: null,
      firstTokenMs: null,
      generationMs: null,
      promptSize: null,
      requestId: null,
      role: null,
      preset: null,
      costMicroUsd: null,
    },
  ]);
}

/** Suggestions never create a category or expense. Every identity is checked again after external calls. */
export async function suggestMerchantCategories(
  input: MerchantCategoryInput,
  options: RankingOptions = {},
): Promise<MerchantCategorySuggestions> {
  const group = database.groups.findById(input.groupId);
  const categories = database.categories.findByGroupId(input.groupId);
  if (!group || !categories.length)
    return { candidates: [], jevStatus: 'not_needed', lookupStatus: 'not_needed' };
  const history = confirmedHistory(input);
  const manualIds = manualCategoryIds(input);
  const manual: Omit<MerchantCategoryCandidate, 'name'>[] = manualIds.map((categoryId) => ({
    categoryId,
    source: 'rule',
  }));
  const fallback: Omit<MerchantCategoryCandidate, 'name'>[] = [
    ...manual,
    ...history
      .filter((row) => row.merchantCount > 0 || row.mccCount > 0)
      .map((row) => ({ categoryId: row.categoryId, source: 'history' as const })),
  ];
  if (!env.JEV_API_KEY && !options.rank)
    return {
      candidates: makeCandidates(input.groupId, fallback),
      jevStatus: 'unavailable',
      lookupStatus: 'not_needed',
      reason: 'missing_api_key',
    };
  let lookup: MerchantLookupResult;
  try {
    lookup = await (options.lookup ?? getMerchantEvidence)({
      merchantName: input.merchantName,
      mcc: input.mcc,
      ...(input.country ? { country: input.country } : {}),
    });
  } catch {
    lookup = { status: 'unavailable', reason: 'cache_unavailable' };
  }
  const result = await (options.rank ?? rankMerchantCategories)(
    {
      merchant: input.merchantName.slice(0, 150),
      mccLabel: getMccLabel(input.mcc),
      customPrompt: (group.custom_prompt ?? '').slice(0, 4000),
      history,
      manualCategoryIds: manualIds,
      ...(input.country ? { country: input.country.slice(0, 3) } : {}),
      ...(input.payerName ? { payerName: input.payerName.slice(0, 100) } : {}),
      ...(input.accountHint ? { accountHint: input.accountHint.slice(0, 100) } : {}),
      ...(lookup.evidence ? { publicEvidence: lookup.evidence } : {}),
    },
    categories,
    { apiKey: env.JEV_API_KEY },
  );
  recordDecision(result);
  if (result.status === 'unavailable')
    return {
      candidates: makeCandidates(input.groupId, fallback),
      jevStatus: 'unavailable',
      lookupStatus: lookup.status,
      reason: result.reason,
    };
  return {
    candidates: makeCandidates(input.groupId, [
      ...manual,
      ...result.categories.map((item) => ({ ...item, source: 'jev' as const })),
    ]),
    jevStatus: 'ranked',
    lookupStatus: lookup.status,
  };
}
