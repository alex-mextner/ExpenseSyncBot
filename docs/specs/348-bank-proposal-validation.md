# Issue 348 — subscription and month-end validation

Status (2026-12-05): **implementation and full tests pass; live enablement remains blocked until production history/feedback bootstrap and release verification**. This document contains aggregate findings only. Private transactions, amounts, account identifiers, receipt contents and evaluation fixtures are kept outside the repository.

## What was checked

The original read-only bank history request covered the selected window 2026-09-01 through 2026-12-04 for 12 accounts. Its 696 normalized bank transactions expanded into 1,050 movement legs; 1,039 legs belonged to the known accounts and 11 external counterpart legs were excluded. A transfer can have two legs, so the larger number does not represent extra purchases.

The independent evaluation labels cover 2026-11-01 through 2026-12-03. The earlier September and October history is available to the detector, but proposals in that earlier period do not have complete independent labels and are not counted as correct. There are 101 reviewed labels, including 17 subscription charges supported by receipts or user-authored ledger entries and 42 ordinary purchases supported by independent receipts or ledger evidence. Other labels remain usage bills, plausible patterns or unresolved cases.

The earlier 15-positive report grew to 17 only after an existing user-authored subscription entry was found for two previously pattern-only renewals. This is a change in evidence certainty, not a new bank-history fetch.

A separate read-only request then added 2026-06-01 through 2026-08-31, extending the selected bank-history window to June–December. The target cohort, existing transaction identities, labels, reviewed seeds and thresholds were kept unchanged. Neither selected window establishes a bank retention limit or proves that all available history was examined. The metadata counts below describe the original September–December snapshot.

## Frozen original-window benchmark

The following table records the original v4 benchmark on the same November–December labelled cohort for every mode. The paired replay after the generic corrections reproduces the three-cycle and assisted rows, including their cohort proposal payloads. The two-cycle row remains an exploratory baseline, not the default acceptance mode.

| Mode | Proposals in labelled period | Known subscription charges identified | Known ordinary purchases proposed as subscriptions | Proposals still unresolved |
| --- | ---: | ---: | ---: | ---: |
| Two observed cycles, plus explicit descriptor evidence | 17 | 11 / 17 | 0 / 42 | 6 |
| Three observed cycles, plus explicit descriptor evidence | 11 | 8 / 17 | 0 / 42 | 3 |
| Three cycles plus independently reviewed prior evidence | 16 | 13 / 17 | 0 / 42 | 3 |

Across the original v4 September–December history, the corresponding proposal counts were 31, 14 and 19. The additional 14, 3 and 3 proposals precede the independently labelled period. They must not be counted as successful predictions.

Zero observed errors on the 42 known ordinary purchases is not a precision guarantee. Unresolved proposals remain unresolved. Rules were refined using this same dataset; there is no independent holdout measurement.

## Paired earlier-history experiment and generic corrections

Adding the earlier history exposed a causal detector defect: a cold monthly chain could be interrupted by an older singleton carrying an unsupported longer-period hypothesis. The correction recognizes independently observed fixed-price calendar evidence while withholding the subscription identity. It does not choose the first competing stream, merge contracts, lower occurrence thresholds or relabel the cohort.

All identification counts in this paired table refer to the fixed 2026-11-01–2026-12-03 labelled cohort. Zero newly unresolved proposals is a statement about that cohort, not every historical candidate.

| Mode on the same extended input | Known subscription charges before correction | After correction | Known ordinary purchases proposed after correction | New unresolved proposals in the labelled cohort |
| --- | ---: | ---: | ---: | ---: |
| Three observed cycles plus explicit descriptor evidence | 5 / 17 | 8 / 17 | 0 / 42 | 0 |
| Three cycles plus independently reviewed prior evidence | 12 / 17 | 13 / 17 | 0 / 42 | 0 |

There were no newly lost known positives in the labelled cohort. Outside that cohort, the correction produced three additional calendar candidates. They remain unlabelled and are not counted as successful identification. In the exploratory two-cycle diagnostic, one earlier candidate was added and one withdrawn; neither change is a verified success.

The original-window three-cycle and assisted cohort results and payloads remained unchanged. The four assisted identification gaps below remain unresolved. The paired outputs use the same input, label and seed files for each before/after comparison; the final detector implementation hash is `08a17ad8c916c351e095b097243597419e3dd0aa6a59a5db640e55ae4d9e52bf`.

Synthetic controls also exposed a separate primary-path defect: dense daily same-price purchases could form accidental monthly chains. The generic correction requires an informative quiet calendar phase for unconfirmed learned evidence, using the existing calendar tolerance. It applies to established-series context and off-cycle feedback as well as direct detection. The focused controls reject daily and weekly purchase sequences and later extra debits, preserve separate monthly phases on the third and seventeenth, and keep explicit bank descriptions and direct confirmed renewals as independent evidence. An off-cycle hypothesis does not become confirmed history merely because the detector emitted it.

This is a conservative heuristic, not proof of a subscription contract. Busy or overlapping same-price activity can remain unclassified. Calendar evidence can support a recurring-charge proposal while its relationship to a specific subscription stays unknown; recording that expense must not bind it to an arbitrary known series. Month-end residual accounting remains independent of subscription classification.

### Meaning of the evidence-assisted mode

Nine explicit seeds represent user-authored subscription history, paid subscription receipts or advance renewal notices that existed before the later decision. Each seed carries an observation date. The engine cannot use a seed before that date or use it to classify its own source debit.

This is a separate scenario with reviewed evidence. It does not measure automatic mailbox parsing and must not be described as bank-only performance. The implementation accepts validated persisted evidence; importing an owner's existing history requires a separately validated, explicit bootstrap. No runtime mailbox integration is implied by this experiment.

### Remaining identification gaps

The four remaining assisted misses are:

- Too few product-specific observations behind a shared app-store descriptor.
- A plan change charged under a generic processor/provider descriptor.
- A known service whose bank descriptor changed.
- A subscription product first identified within the examined window, hidden behind a shared app-store descriptor; this is not a claim about its first-ever purchase.

The bank fields do not safely distinguish all of these from one-off purchases at the first occurrence. Broad provider matching would also mix usage credits and unrelated app purchases. These are unresolved identification gaps, not accepted exceptions hidden from the gate.

## Identification is separate from notification need

The identification replay deliberately removes final expense links and does not pass current expenses to the detector. It measures whether the charge could be recognized as recurring, independently of whether the user had already recorded it.

It cannot establish the recall of necessary expense prompts. The history is a final settled snapshot, not a timestamped log of bank arrival, hold transitions and user actions. Some labelled charges were recorded manually, and a later reconciliation repaired the ledger. The experiment cannot reconstruct whether a prompt would still have been needed at each actual arrival time. The four identification misses must therefore not be described as four definitely missed notifications.

A separate current-state check uses the final supplied ledger and source links. It found nine merchant cards requiring reconciliation, zero immediately recordable cards and no already-linked transaction IDs included in residual amounts. Those monthly results were deeply equal across the four paired three-cycle/assisted runs on the original and extended inputs. Nineteen reviewed ambiguity hints make the uncertain sources reviewable. Without those known hints, the same leftovers could look like new spending; the result is not evidence that arbitrary manual aggregates can already be reconciled automatically.

## Metadata observed in the original snapshot

| Observed metadata | Coverage / interpretation |
| --- | --- |
| Explicit normalized hold state | 696 / 696 transactions; one authorization remained on hold |
| Merchant object | 314 / 696 |
| MCC | 313 / 696 |
| Original invoice amount/currency | 221 / 1,050 movement legs |
| Exact purchase reference on a currency conversion | 275 references |
| Raw bank records | 1,185 records across account history responses |
| Raw repeat-payment and automatic-transfer action fields | Present but null in every raw record; not recurring authorization proof |
| Recurring agreement ID, card-network MIT subtype or RRN | Not exposed by the observed normalized feed |

The data path must preserve hold state and original invoice currency. A generic UI status such as pending or confirmed is not bank settlement evidence. A confirmed row without a valid expense or receipt link requires reconciliation.

Card-network recurring and merchant-initiated classifications documented for merchants are not automatically available in a consumer bank export. MCC describes merchant business activity and cannot establish a subscription product or personal spending category on its own.

## Implemented financial and detection safeguards

- Separate payment streams per connection, account, raw service descriptor, original currency and calendar anchor; multiple streams from one provider remain possible. Approved display aliases can group month-end totals without merging API credits into subscription evidence.
- Calendar continuation can vary in price when the history is unambiguous. New variable-price phases among frequent unrelated purchases require stronger evidence.
- Calendar month ends and small booking delays preserve the intended anchor. Monthly, quarterly, six-month and annual intervals are supported in synthetic scenarios. The real experiment uses selected September–December and June–December histories with a fixed November–December labelled cohort; it does not validate every longer billing period in real data.
- Explicit whole-word subscription descriptions can produce a first-charge candidate without inventing a billing period. Weak substrings do not turn unrelated merchant names into subscription evidence.
- Overlapping exact series matches retain an unknown relationship. A reviewed seed and a learned history merge only through the same series key or explicit shared source identity. Independent calendar evidence does not mutate those streams or invent a series key, anchor, baseline amount or billing period.
- Changed amounts and off-cycle payments use factual wording. They do not assert an upgrade, downgrade or relationship to an arbitrarily selected existing series.
- Source identity deduplication, real expense/receipt links, explicit refunds, holds and own-account transfers are handled before monetary aggregation. Explicit refund references work without a merchant description; an unresolvable currency relationship blocks the affected debit.
- An ambiguous refund affects possible earlier debit sources, not all future renewals. It cannot silently erase later calendar evidence.
- Month-end totals use one merchant/topic aggregate across accounts. A common original currency is retained; mixed currencies aggregate into EUR only with dated conversion evidence.
- Already matched sources are marked and excluded from the amount. Recognizing a subscription alone does not prove a prompt was delivered or an expense was recorded.
- The monthly threshold is strictly above USD 10 for the merchant total. Unknown FX leaves a blocked review with native amounts and a nullable aggregate rather than a guessed sum.
- Actual linked bank settlement amounts take precedence over general quotes. Purchase and refund settlements are valued separately, so a refund at a different exchange rate cannot be approximated by prorating the original debit. Historical quotes must be dated on or before each cash movement, at most four calendar days earlier, and unambiguous.
- The monthly key includes each residual source as a connection-qualified external identity, so identical external IDs from different connections cannot collide and late-booked debits can produce a new residual after a previous aggregate was recorded.
- Possible existing manual expenses are checked in original invoice currency, actual bank settlement currency and unambiguous linked settlement representations. They remain reviewable and cannot be recorded again until resolved. An explicit new-expense resolution never overrides a real existing source link.
- Original invoice fields are selected as complete pairs from one metadata level. Native monetary precision is preserved, including three-decimal currencies; USD and EUR totals retain cent precision. Gross subscription price remains separate from the expense residual after refunds.

## Verification and rollout decision

The focused detector checks passed **75 tests / 126 assertions** across the original 45-case suite, 15 financial representation regressions and 15 continuity/density regressions. The private report writer passed **3 tests / 11 assertions**, including replacement of an existing 0644 file and rejection of a destination symlink. Total focused detector/writer verification: **78 tests / 137 assertions**. These bounded files are not a full repository suite.

The integrated source passed the approved non-test TypeScript and Biome checks; Biome checked 555 files without warnings or changes. Knip 6.51.1 reported the same 15 findings as the verified base, with zero introduced findings; its exit code 1 is retained, not described as a clean Knip run. Separately, the integrated Sheet sync/delivery file passed 55 tests / 531 assertions, including reversed and transitive row-order cases. These checks do not substitute for the full suite, which remains blocked by the observed RunPod HTTP 402 and a fresh read-only account-status check showing unavailable funding.

Keep live enablement disabled. The independent sample still contains identifiable misses and unresolved products, and necessary-notification recall is not reconstructible from the available snapshot. The implementation and reviewed bootstrap contract can proceed through code review while the live gate remains held.

## Reproducing the offline analysis

Use a private input and a private output path outside the repository:

```sh
bun scripts/replay-bank-proposals.ts \
  --input /private/bank-input.json \
  --labels /private/subscription-labels.json \
  --seeds /private/subscription-evidence-seeds.json \
  --output /private/replay-report.json
```

The script does not access a database, a bank or Telegram. It emits aggregate counts to stdout and writes the detailed private report through a newly created 0600 temporary file and atomic replacement. An existing destination symlink is rejected, and replacement never writes through a final symlink target. Input, label, seed and implementation hashes are included in the report. Do not commit the private fixtures or report.


## 2026-12-05 owner feedback and revised detection

The owner clarified that uncertainty belongs in the bot card; the owner can classify a
source as subscription, manual top-up, one-off or unknown. Classification alone must
not write expenses. A manual top-up is tracked without inferring a fixed billing date.
Feedback is scoped to the bank connection, account, exact merchant descriptor and
original currency. An explicit new subscription can supply evidence before its
interval has been established. The owner also confirmed manual, irregular replenishment
for the relevant telecom merchant. This confirmation is not retroactively counted
as information available in the earlier historical replay.

The revised detector allows one missing monthly cycle under a bounded fixed-price
history and treats weak digital-service subscription suffixes, plausible provider
description changes and new prices among established product streams as questions,
not certain subscription contracts. Generic provider names cannot borrow the price
range of unrelated API credit purchases.

The same immutable 1,802-row input and 101 labelled examples were evaluated again.
The cohort remains November 1 through December 3; these are candidate-identification
counts (including questions), not proven successful notifications.

| Mode | Known subscriptions reached | Ordinary purchases proposed | Known usage charges proposed | Other/uncertain candidates |
| --- | ---: | ---: | ---: | ---: |
| Bank history only | 15 / 17 | 0 / 42 | 0 / 5 | 4 |
| With 9 previously reviewed series seeds | 17 / 17 | 0 / 42 | 0 / 5 | 4 |

The same four remaining candidates comprise one usage-based recurring service bill,
two plausible subscriptions and a manual replenishment clarified by the owner.
Unlabelled earlier candidates have not been independently established as correct.
The full-history counts are 70 bank-only proposals and 72 evidence-assisted proposals;
those counts are not precision denominators. This is still a development dataset,
not an untouched holdout. The current monthly snapshot has nine review-required
cards, zero directly actionable cards and zero leakage of already linked IDs.

Replay implementation hash: 7bfd7200be3ccc114fdae7c47f26ccf68322ca1a9603c44bedfe634769644cd4.
The replay hash now includes the payment-purpose helper as well as the original
detector/data/types files. Known usage charges are reported separately.

Full isolated test suite on owner-approved clvm:
`TEST_CONCURRENCY=6 nice -n 10 bun run test` — 276 files, 6,868 passed, 0 failed.
TypeScript and Biome checks completed successfully. Review reproduced offset-timestamp ordering and annual-source reuse defects; both were corrected and covered with three additional regression tests. The subsequent replay retains the same cohort counts. The test gate uses CI or the
approved server runner; RunPod is no longer required. The three initial full-suite
failures were inaccurate Google Sheets test responses and an outdated credential
allowlist expectation; the actual response validation remains enabled.

Production's read-only inventory contained only 420 bank rows at inspection, versus
1,802 movement legs in the historical research input. The historical projection uses
bank-local days; the runtime normalizer can use UTC dates, so transplanting the
pseudonymized projection without checking real identities and date normalization
would not be safe. The private bootstrap now supports scoped owner feedback,
including manual top-up decisions, and checks source identity before import.
Neither this report nor passing offline tests proves that the actual target database
has received the reviewed evidence. Keep live mode disabled until the real target
preflight, import, post-import read-only reconciliation and release gates succeed.
