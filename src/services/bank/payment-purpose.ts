// Purpose questions and feedback are separate from expense reconciliation.
import {
  dayDistance,
  monthIndex,
  type ProposalCharge,
  sameMoney,
  scheduledDate,
  validDate,
} from './subscription-data';
import type {
  BankPaymentFeedback,
  BankPaymentPurpose,
  BankProposalInput,
  ConfirmedSubscriptionSeries,
} from './subscription-types';

function sameScope(charge: ProposalCharge, feedback: BankPaymentFeedback): boolean {
  return (
    feedback.connectionId === charge.tx.connection_id &&
    feedback.accountId === charge.tx.account_id &&
    feedback.merchantKey === charge.merchantKey &&
    feedback.currency === charge.currency
  );
}

/** Exact answers are visible after observation; future manual top-ups require a prior explicit scoped answer. */
export function paymentPurpose(
  charge: ProposalCharge,
  input: BankProposalInput,
): BankPaymentPurpose | null {
  const observedDay = (feedback: BankPaymentFeedback) =>
    Number.isFinite(Date.parse(feedback.observedAt))
      ? new Date(feedback.observedAt).toISOString().slice(0, 10)
      : '';
  const valid = (input.paymentFeedback ?? []).filter(
    (feedback) =>
      sameScope(charge, feedback) &&
      validDate(feedback.sourceDate) &&
      validDate(observedDay(feedback)) &&
      observedDay(feedback) <= input.asOf &&
      feedback.sourceDate <= charge.tx.date,
  );
  const exact = valid.find((feedback) => feedback.externalId === charge.tx.external_id);
  if (exact) return exact.purpose;
  const prior = valid
    .filter(
      (feedback) =>
        feedback.sourceDate < charge.tx.date &&
        observedDay(feedback) < charge.tx.date &&
        (feedback.purpose === 'manual' || feedback.purpose === 'subscription'),
    )
    .sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt));
  return prior[0]?.purpose === 'manual' ? 'manual' : null;
}

/** Three distinct fixed-price monthly slots, with at most one missed cycle and no out-of-phase equal-price purchases. */
export function gappedMonthlyEvidence(
  charge: ProposalCharge,
  past: ProposalCharge[],
  confirmed: ConfirmedSubscriptionSeries[],
): ProposalCharge[] | null {
  const claimed = new Set(
    confirmed
      .filter(
        (s) =>
          s.connectionId === charge.tx.connection_id &&
          s.accountId === charge.tx.account_id &&
          s.merchantKey === charge.merchantKey &&
          s.currency === charge.currency &&
          validDate(s.confirmedAt.slice(0, 10)) &&
          s.confirmedAt.slice(0, 10) <= charge.tx.date &&
          s.intervalMonths !== 1 &&
          s.sourceExternalId,
      )
      .map((s) => s.sourceExternalId),
  );
  const matching = [...past, charge].filter(
    (c) =>
      c.scope === charge.scope &&
      c.currency === charge.currency &&
      c.remaining > 0 &&
      sameMoney(c.amount, charge.amount, charge.currency),
  );
  const month = monthIndex(charge.tx.date);
  for (const start of matching) {
    const anchor = Number(start.tx.date.slice(8, 10));
    const firstMonth = monthIndex(start.tx.date);
    if (month - firstMonth !== 3 || dayDistance(charge.tx.date, scheduledDate(month, anchor)) > 3)
      continue;
    const slots = Array.from({ length: 4 }, (_, i) => scheduledDate(firstMonth + i, anchor));
    const lower = Date.parse(slots[0] ?? '') - 3 * 86400000;
    const upper = Date.parse(charge.tx.date);
    const window = matching.filter(
      (c) => Date.parse(c.tx.date) >= lower && Date.parse(c.tx.date) <= upper,
    );
    const members = slots.map((date) => window.filter((c) => dayDistance(c.tx.date, date) <= 3));
    if (
      members.some((slot) => slot.length > 1) ||
      members[0]?.[0]?.tx.id !== start.tx.id ||
      members.at(-1)?.[0]?.tx.id !== charge.tx.id
    )
      continue;
    const evidence = members.flat();
    if (
      evidence.length === 3 &&
      evidence.length === window.length &&
      evidence.every((c) => !claimed.has(c.tx.external_id))
    )
      return evidence;
  }
  return null;
}

const digitalMcc = new Set([4816, 4899, 5734, 5815, 5816, 5817, 5818]);
const explicitSubscription = /\b(?:subscription|subscriptions|recurring|subscr|sub)\b/u;

/** Weak but useful purpose signals. Never conflate a provider prefix with an existing contract. */
export function possibleSubscriptionReason(
  charge: ProposalCharge,
  past: ProposalCharge[],
  establishedPrices: number[],
): string | null {
  if (!digitalMcc.has(charge.tx.mcc ?? 0)) return null;
  const key = charge.merchantKey;
  // Explicitly distinct usage-based, prepaid, and one-off descriptors must not borrow recurring evidence.
  if (/\b(?:api|credits?|topup|top up|recharge|dopuna|prepaid|usage|one time)\b/u.test(key))
    return null;
  if (/\S+\s+sub$/u.test(key) || /\S+\s+(?:01m|03m|06m|12m)$/u.test(key))
    return 'В банковском описании есть возможный признак подписки. Уточни назначение платежа.';
  const comparablePrices = past
    .filter(
      (c) =>
        c.tx.connection_id === charge.tx.connection_id &&
        c.tx.account_id === charge.tx.account_id &&
        c.currency === charge.currency &&
        c.tx.mcc === charge.tx.mcc &&
        dayDistance(c.tx.date, charge.tx.date) <= 62 &&
        c.merchantKey.startsWith(`${key} `) &&
        explicitSubscription.test(c.merchantKey),
    )
    .map((c) => c.amount);
  // A generic processor name alone cannot identify API credits. Require a new amount in the
  // recent subscription price range (allowing plan changes), and never re-ask on an identical price.
  if (
    !key.includes(' ') &&
    key.length >= 4 &&
    comparablePrices.length &&
    charge.amount >= Math.min(...comparablePrices) * 0.75 &&
    charge.amount <= Math.max(...comparablePrices) * 3 &&
    !past.some(
      (c) =>
        c.scope === charge.scope &&
        c.currency === charge.currency &&
        sameMoney(c.amount, charge.amount, charge.currency),
    )
  )
    return 'У этого провайдера раньше были списания с явным признаком подписки. Назначение этого платежа неизвестно.';
  // A mixed digital merchant with multiple proven price streams may bill a new product.
  // Ask only on the first observation of a genuinely new native price, not every ordinary charge.
  if (
    establishedPrices.length >= 2 &&
    !past.some(
      (c) =>
        c.scope === charge.scope &&
        c.currency === charge.currency &&
        sameMoney(c.amount, charge.amount, charge.currency),
    )
  )
    return 'У этого мерчанта есть несколько регулярных платежей, а эта сумма новая. Это ещё одна подписка или покупка?';
  return null;
}
