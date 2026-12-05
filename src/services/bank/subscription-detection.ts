// Detect calendar-based bank payment series and closed-month residuals without side effects.
import Big from 'big.js';
import type { CurrencyCode } from '../../config/constants';
import {
  gappedMonthlyEvidence,
  paymentPurpose,
  possibleSubscriptionReason,
} from './payment-purpose';
import {
  chargeValue,
  dayDistance,
  moneyRound,
  monthIndex,
  normalizedCharges,
  type ProposalCharge,
  sameMoney,
  scheduledDate,
  validDate,
} from './subscription-data';
import type {
  BankProposalAnalysis,
  BankProposalCandidate,
  BankProposalDiagnostic,
  BankProposalInput,
  ConfirmedSubscriptionSeries,
} from './subscription-types';

interface PaymentSeries {
  key: string;
  scope: string;
  currency: CurrencyCode;
  amount: number;
  anchor: number;
  interval: 1 | 3 | 6 | 12;
  history: ProposalCharge[];
  lastDate: string;
  lastScheduledMonth: number;
  confirmedAt?: string;
  confirmedSourceExternalId?: string;
}

function scheduledMonth(date: string, anchor: number): number {
  const month = monthIndex(date);
  return (
    [month - 1, month, month + 1].sort(
      (a, b) =>
        dayDistance(date, scheduledDate(a, anchor)) - dayDistance(date, scheduledDate(b, anchor)),
    )[0] ?? month
  );
}

function dueInterval(
  series: PaymentSeries,
  charge: ProposalCharge,
): PaymentSeries['interval'] | null {
  const intervals: PaymentSeries['interval'][] =
    !series.confirmedAt && series.history.length === 1 ? [1, 3, 6, 12] : [series.interval];
  for (const interval of intervals) {
    const expected = scheduledDate(series.lastScheduledMonth + interval, series.anchor);
    const previous = scheduledDate(series.lastScheduledMonth, series.anchor);
    const expectedGap = dayDistance(expected, previous);
    const actualGap = dayDistance(charge.tx.date, series.lastDate);
    if (dayDistance(charge.tx.date, expected) <= 3 && Math.abs(actualGap - expectedGap) <= 3)
      return interval;
  }
  return null;
}

function dueFor(series: PaymentSeries, charge: ProposalCharge): boolean {
  return dueInterval(series, charge) !== null;
}

function activeSeries(series: PaymentSeries, charge: ProposalCharge): boolean {
  if (series.scope !== charge.scope || series.currency !== charge.currency) return false;
  if (
    series.confirmedAt &&
    (series.confirmedAt.slice(0, 10) > charge.tx.date ||
      (series.history.length === 0 && charge.tx.date <= series.lastDate))
  )
    return false;
  const age = monthIndex(charge.tx.date) - monthIndex(series.lastDate);
  return (
    age >= 0 &&
    age <= (!series.confirmedAt && series.history.length === 1 ? 13 : series.interval + 1)
  );
}

// Recognize repeated cash-flow evidence without assigning a payment to a contract hypothesis.
export function independentCalendarEvidence(
  charge: ProposalCharge,
  past: ProposalCharge[],
  minimum: 2 | 3,
  confirmed: ConfirmedSubscriptionSeries[],
): ProposalCharge[] | null {
  const matching = [...past, charge].filter(
    (c) =>
      c.scope === charge.scope &&
      c.currency === charge.currency &&
      c.remaining > 0 &&
      sameMoney(c.amount, charge.amount, charge.currency),
  );
  if (matching.length < minimum) return null;
  for (const interval of [1, 3, 6, 12] as const) {
    const claimedElsewhere = new Set(
      confirmed
        .filter(
          (s) =>
            s.connectionId === charge.tx.connection_id &&
            s.accountId === charge.tx.account_id &&
            s.merchantKey === charge.merchantKey &&
            s.currency === charge.currency &&
            validDate(s.confirmedAt.slice(0, 10)) &&
            s.confirmedAt.slice(0, 10) <= charge.tx.date &&
            s.intervalMonths !== interval &&
            s.sourceExternalId,
        )
        .map((s) => s.sourceExternalId),
    );
    for (const first of matching) {
      const start = monthIndex(first.tx.date);
      const anchor = Number(first.tx.date.slice(8, 10));
      const last = start + (minimum - 1) * interval;
      if (
        Math.abs(monthIndex(charge.tx.date) - last) > 1 ||
        dayDistance(charge.tx.date, scheduledDate(last, anchor)) > 3
      )
        continue;
      const nominal = Array.from({ length: minimum }, (_, i) =>
        scheduledDate(start + i * interval, anchor),
      );
      const slots = nominal.map((date, i) => {
        const month = start + i * interval;
        const lower = (Date.parse(scheduledDate(month - interval, anchor)) + Date.parse(date)) / 2;
        const upper = (Date.parse(date) + Date.parse(scheduledDate(month + interval, anchor))) / 2;
        return matching.filter((c) => {
          const time = Date.parse(c.tx.date);
          return time >= lower && time < upper;
        });
      });
      const current = slots.at(-1) ?? [];
      const occurrence = current.length;
      if (
        !occurrence ||
        current.at(-1)?.tx.id !== charge.tx.id ||
        slots[0]?.[occurrence - 1]?.tx.id !== first.tx.id
      )
        continue;
      const evidence: ProposalCharge[] = [];
      for (let i = 0; i < slots.length; i++) {
        const slot = slots[i];
        const date = nominal[i];
        const member = slot?.[occurrence - 1];
        if (
          !slot ||
          !date ||
          !member ||
          slot.some((c) => dayDistance(c.tx.date, date) > 3) ||
          claimedElsewhere.has(member.tx.external_id)
        )
          break;
        const previous = evidence.at(-1);
        const previousDate = nominal[i - 1];
        if (
          previous &&
          previousDate &&
          Math.abs(
            dayDistance(previous.tx.date, member.tx.date) - dayDistance(previousDate, date),
          ) > 3
        )
          break;
        evidence.push(member);
      }
      if (evidence.length === minimum) return evidence;
    }
  }
  return null;
}

function quietCalendarPhase(
  charge: ProposalCharge,
  past: ProposalCharge[],
  amount: number,
  interval: PaymentSeries['interval'],
  minimum: 2 | 3,
): boolean {
  const cutoff = scheduledDate(monthIndex(charge.tx.date) - minimum * interval + 1, 1);
  const dates = [...past, charge]
    .filter(
      (c) =>
        c.scope === charge.scope &&
        c.currency === charge.currency &&
        c.tx.date >= cutoff &&
        sameMoney(c.amount, amount, charge.currency),
    )
    .map((c) => c.tx.date);
  return Array.from({ length: 31 }, (_, i) => i + 1).some((anchor) =>
    dates.every(
      (date) => dayDistance(date, scheduledDate(scheduledMonth(date, anchor), anchor)) > 3,
    ),
  );
}

function seededSeries(seed: ConfirmedSubscriptionSeries): PaymentSeries {
  return {
    key: seed.key,
    scope: JSON.stringify([seed.connectionId, seed.accountId, seed.merchantKey]),
    currency: seed.currency,
    amount: seed.expectedAmount,
    anchor: seed.anchorDay,
    interval: seed.intervalMonths,
    history: [],
    lastDate: seed.lastTransactionDate,
    lastScheduledMonth: scheduledMonth(seed.lastTransactionDate, seed.anchorDay),
    confirmedAt: seed.confirmedAt,
    ...(seed.sourceExternalId === undefined
      ? {}
      : { confirmedSourceExternalId: seed.sourceExternalId }),
  };
}

function totalValue(
  charges: ProposalCharge[],
  currency: CurrencyCode,
  input: BankProposalInput,
): number | null {
  let value = new Big(0);
  for (const charge of charges) {
    const amount = chargeValue(charge, currency, input);
    if (amount === null) return null;
    value = value.plus(amount);
  }
  return moneyRound(value.toNumber(), currency);
}

function topicFor(connectionId: number, input: BankProposalInput): number | null {
  return (
    input.connectionTopics?.find((connection) => connection.connectionId === connectionId)
      ?.topicId ?? null
  );
}

function baseCandidate(
  charges: ProposalCharge[],
  allCharges: ProposalCharge[],
  input: BankProposalInput,
  diagnostics: BankProposalDiagnostic[],
  monthly = false,
): BankProposalCandidate | null {
  const first = charges[0];
  if (!first || !first.tx.account_id) return null;
  const currency = charges.every((c) => c.currency === first.currency) ? first.currency : 'EUR';
  const amount = totalValue(charges, currency, input);
  if (amount === null) {
    diagnostics.push({ code: 'missing_dated_fx', transactionIds: charges.map((c) => c.tx.id) });
  }
  const accountScopes = [
    ...new Map(
      charges.map((charge) => [
        JSON.stringify([charge.tx.connection_id, charge.tx.account_id]),
        { connectionId: charge.tx.connection_id, accountId: charge.tx.account_id ?? '' },
      ]),
    ).values(),
  ];
  const nativeAmounts = [...new Set(charges.map((charge) => charge.currency))].map(
    (nativeCurrency) => ({
      currency: nativeCurrency,
      amount: moneyRound(
        charges
          .filter((charge) => charge.currency === nativeCurrency)
          .reduce((sum, charge) => sum.plus(charge.remaining), new Big(0))
          .toNumber(),
        nativeCurrency,
      ),
    }),
  );
  return {
    key: '',
    kind: 'monthly',
    merchantKey: monthly ? first.merchantGroupKey : first.merchantKey,
    merchantName: first.tx.merchant_normalized || first.tx.merchant || first.merchantKey,
    connectionId: first.tx.connection_id,
    accountId: first.tx.account_id,
    date: charges.at(-1)?.tx.date ?? first.tx.date,
    transactionIds: charges.map((c) => c.tx.id),
    matchedTransactionIds: allCharges
      .filter(
        (c) =>
          (monthly
            ? c.merchantGroupKey === first.merchantGroupKey &&
              topicFor(c.tx.connection_id, input) === topicFor(first.tx.connection_id, input)
            : c.scope === first.scope) &&
          c.matched &&
          c.tx.date.slice(0, 7) === input.month,
      )
      .map((c) => c.tx.id),
    evidenceTransactionIds: [],
    refundTransactionIds: charges.flatMap((charge) => charge.refundIds),
    reviewRequired: amount === null || charges.some((charge) => charge.reviewRequired),
    possibleExpenseIds: [...new Set(charges.flatMap((charge) => charge.possibleExpenseIds))],
    possibleMatches: charges
      .filter((charge) => charge.reviewRequired)
      .map((charge) => ({
        transactionId: charge.tx.id,
        expenseIds: charge.possibleExpenseIds,
      })),
    amount,
    ...(!monthly && charges.length === 1 ? { grossAmount: first.amount } : {}),
    currency,
    nativeAmounts,
    accountScopes,
    usdAmount: totalValue(charges, 'USD', input),
    eurAmount: totalValue(charges, 'EUR', input),
    reason: '',
    mcc: first.tx.mcc,
  };
}

function actionable(charge: ProposalCharge): boolean {
  return (
    !charge.matched &&
    !charge.blocked &&
    charge.remaining > 0 &&
    charge.tx.status !== 'skipped' &&
    charge.tx.status !== 'skipped_reversal'
  );
}

function subscriptionCandidates(
  charges: ProposalCharge[],
  input: BankProposalInput,
  diagnostics: BankProposalDiagnostic[],
): BankProposalCandidate[] {
  const minimum = input.minimumOccurrences ?? 3;
  const series = (input.confirmedSeries ?? [])
    .filter(
      (s) =>
        validDate(s.lastTransactionDate) &&
        validDate(s.confirmedAt.slice(0, 10)) &&
        Number.isFinite(s.expectedAmount) &&
        s.expectedAmount > 0 &&
        s.anchorDay >= 1 &&
        s.anchorDay <= 31,
    )
    .map(seededSeries);
  const proposals: BankProposalCandidate[] = [];
  const classified = new Set<number>();
  const past: ProposalCharge[] = [];
  const observed: ProposalCharge[] = [];
  for (const charge of charges) {
    if (charge.remaining <= 0) continue;
    const purpose = paymentPurpose(charge, input);
    if (purpose === 'manual' || purpose === 'one_off' || purpose === 'unknown') {
      if (actionable(charge)) {
        const candidate = baseCandidate([charge], charges, input, diagnostics);
        if (candidate)
          proposals.push({
            ...candidate,
            key: JSON.stringify(['charge', charge.tx.connection_id, charge.tx.external_id]),
            kind:
              purpose === 'manual'
                ? 'manual_payment'
                : purpose === 'one_off'
                  ? 'one_off'
                  : 'possible_subscription',
            reason:
              purpose === 'manual'
                ? 'Пополнение по необходимости, без фиксированного графика.'
                : purpose === 'one_off'
                  ? 'Разовая покупка.'
                  : 'Назначение платежа пока не установлено.',
            purposeQuestion: false,
          });
      }
      // Preserve novelty history without treating negative answers as calendar evidence.
      observed.push(charge);
      continue;
    }
    const quietCache = new Map<string, boolean>();
    const quietFor = (amount: number, interval: PaymentSeries['interval']): boolean => {
      const key = JSON.stringify([amount, interval]);
      const cached = quietCache.get(key);
      if (cached !== undefined) return cached;
      const value = quietCalendarPhase(charge, past, amount, interval, minimum);
      quietCache.set(key, value);
      return value;
    };
    const isEstablished = (s: PaymentSeries): boolean =>
      Boolean(s.confirmedAt) || (s.history.length >= minimum && quietFor(s.amount, s.interval));
    const active = series.filter((s) => activeSeries(s, charge));
    // A reviewed seed and an automatically learned history may describe the same proven source.
    // Amount/date similarity alone is insufficient to merge independently billed subscriptions.
    const relevant = active.filter(
      (candidate) =>
        candidate.confirmedAt ||
        !active.some(
          (confirmed) =>
            confirmed.confirmedAt &&
            (confirmed.key === candidate.key ||
              (confirmed.confirmedSourceExternalId &&
                candidate.history.some(
                  (history) => history.tx.external_id === confirmed.confirmedSourceExternalId,
                ))),
        ),
    );
    const exactMatches = relevant.filter(
      (s) => sameMoney(s.amount, charge.amount, charge.currency) && dueFor(s, charge),
    );
    const exact = exactMatches.length === 1 ? exactMatches[0] : undefined;
    const due = relevant.filter((s) => dueFor(s, charge));
    // A unique calendar continuation can vary in price. Competing streams need stronger evidence.
    const calendar = due.length === 1 ? due[0] : undefined;
    const knownIds = new Set([
      ...(calendar?.history ?? []).map((c) => c.tx.id),
      ...relevant.filter(isEstablished).flatMap((s) => s.history.map((c) => c.tx.id)),
    ]);
    const cleanCalendarHistory = past
      .filter((c) => c.scope === charge.scope && c.currency === charge.currency)
      .every((c) => knownIds.has(c.tx.id));
    const continuation =
      exact ??
      (calendar && (isEstablished(calendar) || cleanCalendarHistory) ? calendar : undefined);
    let selected: PaymentSeries | undefined = continuation;
    let kind: BankProposalCandidate['kind'] | null = null;
    let reason = '';
    let expectedAmount = selected?.amount;
    let relatedSeriesKeys: string[] | undefined;
    let ambiguousExact = false;
    if (continuation) {
      const establishedBefore = isEstablished(continuation);
      const changed = !sameMoney(continuation.amount, charge.amount, charge.currency);
      continuation.interval = dueInterval(continuation, charge) ?? continuation.interval;
      continuation.history.push(charge);
      continuation.lastDate = charge.tx.date;
      continuation.lastScheduledMonth += continuation.interval;
      continuation.amount = charge.amount;
      if (isEstablished(continuation)) {
        kind = changed && establishedBefore ? 'amount_change' : 'subscription';
        reason =
          kind === 'amount_change'
            ? 'Сумма отличается от предыдущих регулярных платежей.'
            : 'Списание повторяется по календарному графику.';
      }
    } else {
      const established = relevant.filter(isEstablished);
      const knownIds = new Set(established.flatMap((s) => s.history.map((c) => c.tx.id)));
      const onlySeriesBefore = past
        .filter((c) => c.scope === charge.scope)
        .every((c) => knownIds.has(c.tx.id) || classified.has(c.tx.id));
      const explicitSubscriptionContext =
        established.some((s) => s.confirmedAt) &&
        /\b(?:sub|subscr|subscription|subscriptions|recurring)\b/u.test(charge.merchantKey);
      const establishedExact = exactMatches.filter(isEstablished);
      if (exactMatches.length > 1 && establishedExact.length > 0) {
        ambiguousExact = true;
        relatedSeriesKeys = [...new Set(exactMatches.map((s) => s.key))];
        kind = 'subscription';
        reason =
          'Списание подходит к нескольким регулярным платежам; связь с конкретной подпиской пока неизвестна.';
      } else if (
        established.length > 0 &&
        (onlySeriesBefore || explicitSubscriptionContext) &&
        (explicitSubscriptionContext || quietFor(charge.amount, 1))
      ) {
        selected = established[0];
        relatedSeriesKeys = [...new Set(established.map((s) => s.key))];
        expectedAmount = selected?.amount;
        kind = 'off_cycle';
        reason =
          'Платёж вне обычной даты; это может быть новая подписка или изменение существующей.';
      }
      series.push({
        key: JSON.stringify(['series', charge.scope, charge.currency, charge.tx.external_id]),
        scope: charge.scope,
        currency: charge.currency,
        amount: charge.amount,
        anchor: Number(charge.tx.date.slice(8, 10)),
        interval: 1,
        history: [charge],
        lastDate: charge.tx.date,
        lastScheduledMonth: monthIndex(charge.tx.date),
      });
    }
    if (kind && (selected || ambiguousExact)) {
      if (kind !== 'off_cycle') classified.add(charge.tx.id);
      if (actionable(charge)) {
        const candidate = baseCandidate([charge], charges, input, diagnostics);
        const baseline =
          !ambiguousExact && !(kind === 'off_cycle' && (relatedSeriesKeys?.length ?? 0) !== 1)
            ? selected
            : undefined;
        if (candidate)
          proposals.push({
            ...candidate,
            key: JSON.stringify(['charge', charge.tx.connection_id, charge.tx.external_id]),
            kind,
            reason,
            recurrenceSource:
              selected?.confirmedAt || (ambiguousExact && exactMatches.some((s) => s.confirmedAt))
                ? 'confirmed'
                : 'calendar',
            ...(relatedSeriesKeys === undefined ? {} : { relatedSeriesKeys }),
            ...(baseline
              ? {
                  seriesKey: baseline.key,
                  anchorDay: baseline.anchor,
                  expectedAmount: expectedAmount ?? baseline.amount,
                  intervalMonths: baseline.interval,
                }
              : {}),
            evidenceTransactionIds: ambiguousExact
              ? [...new Set(exactMatches.flatMap((s) => s.history.map((c) => c.tx.id)))]
              : (selected?.history ?? []).map((c) => c.tx.id),
          });
      }
    }
    let descriptorProposed = false;
    if (
      !kind &&
      actionable(charge) &&
      (/\b(?:subscription|subscriptions|recurring)\b/u.test(charge.merchantKey) ||
        /\S+\s+subscr$/u.test(charge.merchantKey))
    ) {
      const candidate = baseCandidate([charge], charges, input, diagnostics);
      if (candidate) {
        proposals.push({
          ...candidate,
          key: JSON.stringify(['charge', charge.tx.connection_id, charge.tx.external_id]),
          kind: 'subscription',
          recurrenceSource: 'descriptor',
          reason: 'В описании банковского списания указана подписка; период пока неизвестен.',
        });
        descriptorProposed = true;
      }
    }
    if (!kind && actionable(charge) && !descriptorProposed) {
      const two = independentCalendarEvidence(charge, past, 2, input.confirmedSeries ?? []);
      const verifiedPrevious = two?.some(
        (c) =>
          c.tx.id !== charge.tx.id &&
          paymentPurpose(c, { ...input, asOf: charge.tx.date }) === 'subscription',
      );
      const evidence =
        (verifiedPrevious ? two : null) ??
        independentCalendarEvidence(charge, past, minimum, input.confirmedSeries ?? []) ??
        gappedMonthlyEvidence(charge, past, input.confirmedSeries ?? []);
      const candidate = evidence ? baseCandidate([charge], charges, input, diagnostics) : null;
      if (candidate && evidence)
        proposals.push({
          ...candidate,
          key: JSON.stringify(['charge', charge.tx.connection_id, charge.tx.external_id]),
          kind: 'subscription',
          recurrenceSource: 'calendar',
          reason:
            'Сумма повторяется по календарному графику; конкретная подписка пока не установлена.',
          evidenceTransactionIds: evidence.map((c) => c.tx.id),
        });
      // Evidence-only proposals must not mutate series, selected or classified.
      if (!evidence) {
        const prices = [...new Set(relevant.filter(isEstablished).map((s) => s.amount))];
        const reason = possibleSubscriptionReason(charge, observed, prices);
        if (reason || purpose === 'subscription') {
          const pending = baseCandidate([charge], charges, input, diagnostics);
          if (pending)
            proposals.push({
              ...pending,
              key: JSON.stringify(['charge', charge.tx.connection_id, charge.tx.external_id]),
              kind: purpose === 'subscription' ? 'subscription' : 'possible_subscription',
              ...(purpose === 'subscription' ? { recurrenceSource: 'confirmed' as const } : {}),
              reason:
                purpose === 'subscription'
                  ? 'Назначение подписки подтверждено пользователем.'
                  : (reason ?? ''),
            });
        }
      }
    }
    past.push(charge);
    observed.push(charge);
  }
  return proposals.map((candidate) => {
    const charge = charges.find((c) => c.tx.id === candidate.transactionIds[0]);
    const purpose = charge ? paymentPurpose(charge, input) : null;
    if (candidate.purposeQuestion === false) return candidate;
    if (purpose === 'subscription')
      return {
        ...candidate,
        kind: candidate.kind === 'possible_subscription' ? 'subscription' : candidate.kind,
        purposeQuestion: false,
        reason: 'Назначение подписки подтверждено пользователем.',
      };
    return {
      ...candidate,
      purposeQuestion:
        candidate.kind === 'possible_subscription' ||
        (candidate.kind === 'subscription' && candidate.recurrenceSource !== 'confirmed') ||
        candidate.kind === 'amount_change' ||
        candidate.kind === 'off_cycle',
    };
  });
}

export function analyzeBankProposals(input: BankProposalInput): BankProposalAnalysis {
  const diagnostics: BankProposalDiagnostic[] = [];
  if (!validDate(input.asOf) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(input.month)) {
    return {
      subscriptions: [],
      monthly: [],
      diagnostics: [{ code: 'invalid_period', transactionIds: [] }],
    };
  }
  const charges = normalizedCharges(input, diagnostics);
  const subscriptions = subscriptionCandidates(charges, input, diagnostics);
  const monthly: BankProposalCandidate[] = [];
  if (input.month < input.asOf.slice(0, 7)) {
    const groups = new Map<string, ProposalCharge[]>();
    for (const charge of charges) {
      if (!actionable(charge) || charge.tx.date.slice(0, 7) !== input.month) continue;
      const groupKey = JSON.stringify([
        charge.merchantGroupKey,
        topicFor(charge.tx.connection_id, input),
      ]);
      const group = groups.get(groupKey) ?? [];
      group.push(charge);
      groups.set(groupKey, group);
    }
    for (const [scope, group] of groups) {
      const candidate = baseCandidate(group, charges, input, diagnostics, true);
      if (!candidate) continue;
      if (candidate.usdAmount === null) {
        diagnostics.push({ code: 'missing_dated_fx', transactionIds: candidate.transactionIds });
      }
      if (candidate.usdAmount !== null && candidate.usdAmount <= 10) continue;
      const missingFx =
        candidate.usdAmount === null || candidate.eurAmount === null || candidate.amount === null;
      monthly.push({
        ...candidate,
        key: JSON.stringify([
          'monthly',
          input.month,
          scope,
          group
            .map((c) => [c.tx.connection_id, c.tx.external_id] as const)
            .sort((a, b) => a[0] - b[0] || a[1].localeCompare(b[1])),
        ]),
        reviewRequired: candidate.reviewRequired || missingFx,
        reason: missingFx
          ? 'Нужен подтверждённый курс на даты списаний; итог пока не рассчитан.'
          : candidate.reviewRequired
            ? 'Возможно, часть платежей уже записана; нужно сверить с найденными расходами.'
            : 'Не найдено соответствующих записей расходов за завершённый месяц.',
      });
    }
  }
  return { subscriptions, monthly, diagnostics };
}
