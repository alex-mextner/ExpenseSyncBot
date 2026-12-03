# Financial response classifier

## Status

Live Jev calibration and held-out evaluation are **NOT RUN / BLOCKED by
`customer_verification_required`**. The gateway returned HTTP 403 because account
verification is incomplete. No model inference or weight training completed.
The committed policy remains `calibration: "pending"`, with no qualification
dataset hash; a configured key cannot turn that policy into approval.

The adapter pins `typesafe-ai/jev-1.14.0` and requests zero data retention and no
prompt training. It asks three provenance questions: unverified arithmetic,
unsupported financial values, and unsupported explanations. Jev is not a
calculator. A computed difference does not establish why two numbers differ.

## Evidence and execution history

The core ledger's `current()` contains fresh successful sources and retained write
receipts. It intentionally invalidates old calculations after a write. It is not
a complete execution history.

The classifier receives separate inputs:

- `evidence`: fresh numerical sources and retained confirmed receipts.
- `executionTrace`: ordered non-discovery tool outcomes for operation status and
  calculate-before-write provenance.
- `evidenceComplete` and `executionTraceComplete`: completeness flags. Missing,
  truncated or inconsistent context yields `unavailable`, never approval.

Every trace event records whether execution was `executed`, `blocked`,
`replayed` or `unknown`. A blocked write followed by a successful calculation and
an actual save has valid order. An actual save followed by its first successful
calculation does not. Cached results refer to an earlier operation; they are not
new writes or newly executed calculations.

The collector retains the actual ordered child outcomes of partial batches.
Failed operations support truthful failure reports, not saved amounts or
successful calculations. Superseded calculations in the trace cannot establish
current balances or forecasts. The trace is bounded; exceeding its limits marks
it incomplete without dropping or changing the core ledger's receipts.

The agent's existing pre-write checks, fresh-evidence invalidation and repair
restrictions remain in force. Jev cannot override a deterministic rejection.
A pending policy, missing credential or unavailable provider preserves the core
source fallback for ambiguous prose. Qualified semantic approval is additionally
required before accepting such a paraphrase.

Proactive advice uses its complete deterministic analytics snapshot as evidence.
Its execution trace is empty because advice generation has no tools or writes.
A qualified Jev approval does not replace the existing advice QA pass.

## Calibration and held-out evaluation

The synthetic dataset contains 34 calibration cases and 34 separately labeled
held-out cases, each with 17 valid and 17 invalid responses. It includes wrong
currencies and meanings, identifiers reused as money, category and pagination
scope errors, stale or failed calculations, values written as words, authoritative
rounded figures, unsupported causes, honest failure reports, partial operations
and calculation order around actual writes. Calibration and held-out operation
cases use different requests, currencies and contexts.

The evaluator:

1. Scores calibration cases using the pinned Jev model.
2. Chooses a rejection threshold using calibration labels only.
3. Freezes that threshold before scoring held-out cases.
4. Reports actual false accepts, false rejects and unavailable results separately
   for both sets, with model, dataset and classifier hashes.
5. Produces a passing policy artifact only when both sets have no unavailable
   results, no false accepts, and a false-reject rate at most 10%.

No Jev weights are changed. Dataset structure checks and mocked adapter or
integration tests do not measure semantic accuracy. If a held-out result motivates
changes to questions or policy, create a new held-out set before qualification.

The evaluation workflow skips paid inference for draft PRs. It runs for relevant
same-repository ready PR updates, `ready_for_review`, or explicit
`workflow_dispatch`. Provider failures, including HTTP 403, fail the evaluation.
Actual observations and private execution logs are retained as workflow artifacts.

## Credential configuration

Runtime configuration resolves `JEV_API_KEY` first, then the intentional
`VERCEL_JEV` alias. Callers retain the optional `AI_GATEWAY_API_KEY` fallback.
The evaluation workflow uses the repository Actions secret `JEV_API_KEY`.

The existing release workflow does not copy Actions secrets into runtime env
files. Production uses its deployment env file; stage merges that file with its
stage overrides. The normal stage-follow-main path rereads the merged stage file
without rebuilding it.

After normal review, the native credential helper can run on the authorized
operator workstation with its existing SSH identity. Replace the example values
below with the approved private credential file and deployment host. Default
mode only checks configuration:

```bash
python3 scripts/provision-jev-runtime-key.py \
  --source-env /secure/path/jev.env \
  --host deploy-host
```

The explicit configuration command is:

```bash
python3 scripts/provision-jev-runtime-key.py \
  --source-env /secure/path/jev.env \
  --host deploy-host \
  --apply
```

The helper reads only the selected key, sends it through SSH stdin, and updates
only `JEV_API_KEY` in the repository's existing production and merged-stage env
files under the normal deploy lock. It preserves unrelated entries and file
ownership, makes destination files private, and refuses a conflicting deliberate
stage-key override. It does not change the stage override file.

This is configuration only. It does not restart services, alter billing, call
Jev or activate a policy. Follow it with the normal reviewed release workflow;
do not manually reload production.

Output contains fixed status fields and key-presence/match booleans only. The
helper automatically announces private local and remote execution logs under
`/tmp/jev-runtime-key-<run>/execution.log` at startup and completion. No credential
output or manual log capture is needed. Check mode returns nonzero until both
destination files match the supplied key and have private permissions.

## Activation gate

Account verification, an actual passing calibration/held-out report, the reviewed
policy artifact, complete runtime trace collection, and normal code/release
gates must all succeed before semantic approval can be enabled. Credential
delivery has a concrete native step above. Completing account verification alone
does not prove runtime configuration or classifier qualification.
