# Bank subscription and month-end spending proposals

## Intent

Offer a useful expense proposal when a booked recurring debit arrives. Independently offer a single navigable month-end review of merchant spending that was not recorded. Confirmation is always explicit. Recorded or matched amounts never enter the amount proposed for recording.

The owner's instruction authorizes implementation and historical verification before enabling notifications. Architecture choices below are the implementer's choices, informed by the current repository and read-only production analysis.

## Approaches considered

1. A model decides recurrence, totals and matches. Rejected: financial arithmetic and identity must be reproducible, and changing prompts must not change what is counted.
2. One pattern per merchant/category. Rejected: Claude, Apple and similar merchants can bill multiple subscriptions.
3. Deterministic bank evidence and distinct series, assisted category ranking. Selected: explainable replay, exact source membership and independent category assistance.

Existing category-based recurring analytics remain available. Bank proposals have a separate identity and do not rewrite these historical patterns.

## Bank evidence and identity

Persist ordinary bank transactions even when legacy per-transaction cards are disabled. Preserve bank hold/booked state, invoice amount/currency, merchant descriptor and stable movement identity. The existing pending status means awaiting user confirmation, never bank authorization status.

Only explicit booked evidence is eligible for a new proposal. Unknown bank state is excluded and counted by replay diagnostics. Credits, holds, reversals, own transfers, excluded accounts and transactions being edited are excluded. A transition from hold to booked refreshes the same bank identity; do not manufacture a second debit.

Series use group, bank connection/account, merchant descriptor, original currency, calendar schedule and amount evidence. Approved normalization helps display but must not merge an API descriptor with a subscription descriptor or payment aggregator submerchants.

Monthly candidates require at least three distinct monthly cycles unless stronger explicit subscription evidence or user-confirmed series exists. Calendar anchors support month ends, short months and a small booking delay. Two same-provider schedules remain independent; off-cycle charges never shift an existing schedule automatically.

Different amounts or dates are facts. Show possible new subscription or plan change as uncertainty, not a definitive upgrade/downgrade. Refunds or credits do not create or strengthen a recurring series. A partial first bill followed by a full bill is not proof of a plan upgrade.

## Reconciliation

Every proposal is a set of bank transaction IDs, never only a merchant amount. Existing matched_expense_id and matched_receipt_id exclude the source from the amount to record. A matching expense can cover several bank transactions when explicitly linked. The same source cannot be recorded from an individual card and the monthly view.

Only surviving same-group expense or receipt links are definitive matches. Similar amounts, descriptions and audit hints become visible possible matches. Their sums are separate from the amount ready to record; the user resolves one bank source at a time by linking an existing expense or explicitly marking it new. A confirmed UI status with no surviving accounting link also requires review.

Revalidate the source set and totals immediately before confirmation. If anything changed, refresh the card and require a new click. Concurrent confirmation is atomic and idempotent. Locally recorded expense and source links commit together before any later sheet synchronization; a retry cannot create another expense.

## Monthly review

Use a configurable IANA timezone (initial default Europe/Belgrade). At the beginning of a new month, review the previous calendar month, with catch-up after service downtime. The month is visible. Persist the period identity to avoid repeated notices.

For each merchant, include only residual eligible debits. Threshold is strictly greater than USD 10; exactly USD 10 is excluded. Compare original USD when available; otherwise use a dated exchange-rate observation. Missing rates never silently become EUR or USD. Reports show missing-evidence coverage, without guessing a total.

Group each merchant within its Telegram topic across accounts and currencies. Use the original currency when all residuals share it; otherwise record one EUR expense from dated conversion evidence. A missing conversion leaves a visible blocked native-currency breakdown. One card shows merchant position, remaining merchant count and total in the group's display currency. Navigation edits that card. Each merchant shows dated source amounts and visibly marks already recorded/matched sources outside the amount to record. On confirmation, create one expense and put the constituent dates and amounts in its comment. Do not explain this internal aggregation/comment mechanism in user-facing text.

Mixed currencies are not added without a known conversion. A month-end review may include usage-based services and ordinary merchants; it does not label them subscriptions.

## Telegram interaction

Keep the summary compact: show the three suggested category buttons only after opening the selector, with a small paged list for all categories. Numeric IDs only in callbacks. Category selection edits the proposal; Record is a separate explicit action. Provide Skip and Don't suggest this merchant actions. All callbacks validate chat/group, message identity, proposal revision, current category ownership and registered user.

Route background messages to the established bank topic, falling back to the group's active topic. Keep one durable card identity per review period. Navigation and confirmation never send a new stream of messages.

## Category assistance

Rank existing group category IDs using merchant/category history, matched receipts, the group prompt, MCC dictionary and optional public merchant lookup. JEV uses the configured Vercel gateway key. Claude web lookup receives only public merchant name/MCC/country, never bank credentials, transaction IDs, balances or chat history.

Validate model output against the group's allowed category IDs. Offer at most three; absence, quota errors, malformed output or an unavailable provider must preserve useful deterministic choices. Persist public lookup evidence with expiration and source URLs. The model never controls transaction eligibility, amount arithmetic or accounting links.

## Rollout and evidence

New notifications default off. Pure replay is read-only; `/bank proposals [YYYY-MM]` opens an explicitly requested review card without enabling automatic delivery. Initial bank/account snapshots and bootstrap imports carry historical provenance. Live hold-to-booked transitions retain the source identity and first observed settlement time. Enabling captures a time cutoff without advancing past unsettled holds, so old history is not announced individually.

Before enabling: replay chronologically against real booked bank history, compare independently labeled subscriptions and non-subscriptions, inspect each proposal, confirm no duplicate/hold/refund additions, and measure misses with coverage limitations. Keep raw banking/receipt data private, outside the public repository. Only anonymized regression fixtures and aggregate validation results may be committed.

A finite historical replay cannot prove all future subscriptions; report the evaluated interval, known labels, exclusions, false positives and misses. Historical gaps and missing receipt evidence block a claim of complete recall.

## Verification

Unit scenarios cover multiple same-provider series, month ends, uncertain amount/date changes, hold promotion, refunds, all matching paths, threshold boundary, mixed currencies, unknown rates, stale-card confirmation, concurrent confirmation, restart persistence, topic isolation and category ownership.

Use the isolated project test runner in established CI for full-suite checks. A bounded focused test file may run during development. Preserve normal review/CI/ship gates. Production deployment remains GitHub Actions on main.

## Durable delivery and financial boundaries

The callback author remains the expense author; the schema has no verified payer identity. Preserve friendly account context in the card and each dated source comment without inferring ownership from who clicked.

An expense and its source links commit in one SQLite transaction. A separate durable sheet outbox pins the spreadsheet before append. Successful append requires an exact row-count receipt; interrupted or uncertain appends are reconciled by reading, never blindly repeated. Sync, rollback and legacy push paths protect unresolved local expenses and preserve linked identity when a native row matches. Pushing an existing bank expense preserves its recorded EUR/native ratio, including currencies absent from the group's original column selection.

A bank-expense deletion first commits a separate `delete_unknown` intent and its existing sheet pin before the external request. A confirmed deletion receipt finalizes the expense, source links and deletion archive together; a missing or lost receipt preserves the expense and blocks a blind retry. Ordinary append reconciliation cannot clear this state, including after restart or a stale in-flight read. An explicitly requested, verified replacement spreadsheet may restore the local expense and establish a new confirmed pin.

Recovery deliberately stops when a partially present group has indistinguishable native row identities with different stored EUR valuations. If an entirely absent group is restored one row at a time, a later member can also remain unresolved once a partial group exists. All local expenses remain present, and the unresolved count is shown; successful complete restoration is not claimed. Absence observed before separate writes is not treated as durable proof of row ownership. A batch or stable sheet-row identity protocol is outside this change.

Recurring amount/date changes do not update a series on Record alone. The optional same/new/unknown relation survives restart. Same preserves the uniquely identified old calendar. New stores a separate identity and actual charge-day anchor, with unknown cadence until evidence supports a period; it never borrows another plan's monthly interval. First-charge descriptor evidence is labelled “Похоже на подписку”, with no fabricated forecast.

Dated FX comes from the linked bank conversion where available, otherwise persisted public observations. A quote must be on or before the transaction date and at most four calendar days earlier to cover weekends/holidays; no future quote or hardcoded live fallback is accepted. Sources and quote dates remain stored. Public historical fetching is bounded and cached; unavailable evidence leaves recording blocked.

## Private baseline and mode commands

The current real-data gate is **held**, as detailed in `348-bank-proposal-validation.md`. Do not merge, deploy or enable this feature as accepted behavior until the owner has accepted the measured limits and the required validation passes.

The bootstrap accepts version 1 JSON outside the repository: `groupId`, `telegramGroupId`, `sourceConnectionId`, `observedAt`, `historyFrom`, normalized `transactions`, reviewed `confirmedSeries` (including `provenance.source` and `provenance.reviewedAt`), `reconciliationHints` and optional dated `rates`. Bank/account/group identity is checked. Incoming transaction IDs, statuses and accounting links are ignored; existing expense identity and links are preserved. Every imported source is historical. Private pseudonymized replay input must not be applied to the live database.

```bash
bun scripts/bootstrap-bank-proposals.ts --database /private/expenses.db --input /private/reviewed-baseline.json
# After reviewing the counts and provenance, an explicit separate invocation may import the baseline:
bun scripts/bootstrap-bank-proposals.ts --database /private/expenses.db --input /private/reviewed-baseline.json --apply
```

Preview opens SQLite read-only and never runs migrations. Apply requires migration 060 already installed and notifications disabled. It does not write expenses, send messages or enable the feature.

A separate mode command selects exactly one group. Enabling requires a private version 1 report with matching `groupId`, `rolloutGate: "pass"`, `validatedAt` and `historyThrough`; the current failed report cannot enable it. Disabling needs no report.

```bash
bun scripts/set-bank-proposals-mode.ts --database /private/expenses.db --group 1 --enable --validation-report /private/validated-pass.json --timezone Europe/Belgrade
bun scripts/set-bank-proposals-mode.ts --database /private/expenses.db --group 1 --disable
```

No baseline or mode command was applied to production during this implementation.
