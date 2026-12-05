# Bank subscription proposals implementation plan

> For agentic workers: use Superpowers executing-plans for the scoped units below. The root coordinates independent review and real-data replay.

**Goal:** Bank-derived subscription proposals and an exact navigable month-end review with useful category choices.

**Architecture:** Pure evidence/series/reconciliation functions feed a durable SQLite proposal repository. Runtime delivery and Telegram callbacks consume persisted source IDs and revisions. Category assistance is an independent adapter.

**Tech stack:** Bun, TypeScript, SQLite, GramIO, existing bank plugin shim and expense recorder.

**Spec:** docs/specs/2026-12-04-bank-subscription-proposals.md

## Global constraints

- New notifications stay off until chronological real-data validation allows enablement.
- No financial records, credentials or unmasked production fixtures in the repository.
- Preserve other agents' work and legacy user settings.
- No model arithmetic or automatic financial writes.
- Full suites run only in established CI/RunPod, not manual server shells.

## Review focus

- Historical pending is a UI status; unknown booking status must not become booked.
- Linking after a card is displayed must remove the amount and invalidate confirmation.
- Distinct same-provider series and same-day payments must not be collapsed.
- A network or sheet failure after local commit must not create a second expense.
- Foreign categories, forged callbacks, stale revisions and other topics must fail closed.

## Task 1: Pure bank evidence and replay

Files: new services/bank/subscription-{types,data,detection}.ts and focused tests; scripts/replay-bank-proposals.ts.

Produces normalized evidence with source identity/booking state; deterministic subscription candidates; merchant-month residual totals and explicit exclusion reasons.

- [x] Write and run failing focused tests for booking status, invoice currencies, explicit matches, monthly cycles and strict USD threshold.
- [x] Implement pure functions with injected as-of date and dated FX observations.
- [x] Replay private real data chronologically; add anonymized regressions for observed failure classes.

## Task 2: Durable proposals and atomic recording

Files: new database/migrations/bank-proposals.ts, repositories/bank-proposals.repository.ts; database/index.ts/types registration; expense-recorder scoped method.

Produces idempotent proposal creation, durable source membership/revisions, suppression and atomic confirmation.

- [x] Write failing repository tests for duplicate source, stale confirmation, concurrent claims and group isolation.
- [x] Add append-only migration and schema golden entry.
- [x] Commit expense and bank links atomically; deliver through a durable outbox protected from sync deletion and uncertain-append retries.
- [x] Verify restart persistence and that double-click creates one expense.

## Task 3: Bank collection and proposal runtime

Files: services/bank/registry.ts, sync-service.ts, repositories/bank-transactions.repository.ts, new proposal-service.ts.

- [x] Write failing test for history collection with legacy cards off, hold promotion and invoice preservation.
- [x] Preserve raw booking evidence and stable IDs during sync.
- [x] Build proposals after successful collection with historical/live provenance, first booked time, per-period delivery and residual source-set identity.
- [x] Add monthly timezone-aware catch-up and per-group opt-in settings.

## Task 4: Telegram review card

Files: new bot/commands/bank/proposal-callbacks.ts and services/bank/proposal-card.ts; callback routing and /bank subcommand.

- [x] Write failing card/callback tests for navigation, totals, matched labels, small category pages and stale cards.
- [x] Implement same-message navigation, category selection, Record, Skip and merchant suppression.
- [x] Verify callback ownership and topic routing.
- [ ] Capture visible-state proof without writing real ledger expenses.

## Task 5: Category ranking (parallel owned agent)

Files: services/bank/category-ranking.ts, merchant-lookup.ts, JEV adapter/tests, config/env.ts and .env.example.

Consumes group/merchant/MCC/history; produces at most three existing group category IDs with provenance.
Public lookup cache table: merchant_lookup_cache(merchant_key, evidence_json, expires_at, updated_at).

- [x] Write failing ranking/output-validation/fallback tests.
- [x] Integrate existing Vercel JEV key through centralized configuration; validate the real endpoint with a public synthetic request.
- [x] Add bounded optional Claude lookup and cache with source URLs.
- [x] Integrate category selection into Task 4.

## Task 6: Integration, review and gated rollout

- [ ] Run changed-file lint and focused behavior checks; established CI runs typecheck, lint and isolated full suite.
- [ ] Have an independent reviewer inspect final diff and acceptance scenarios.
- [ ] Record private replay input identity, interval, coverage and positive/negative labels; commit only safe aggregate evidence.
- [ ] Ship through normal gates and verify deployed code, then enable only after historical evidence passes.
- [ ] Verify one relevant card in the correct topic, no historical notification burst, and no financial record written without confirmation.
- [ ] Remove owned scratch/worktrees after verified delivery; preserve evidence needed for unfinished work.

### Current acceptance status

Implementation and focused regressions are complete; combined gates and the remote draft PR are next. The real-data rollout gate is held, not passed. Deployment and automatic enablement remain deliberately unperformed. The exact safe replay limits are in `docs/specs/348-bank-proposal-validation.md`; private snapshots are outside this repository.
