# Financial response classifier

## Status

The recorded 2026-11-18 Jev calibration and held-out qualification **passed**
on the version 2 synthetic dataset. Its classifier hash and retained report below
identify the version that was measured. The policy retains the measured rejection
threshold `0.48`; Jev weights were unchanged.

The current classifier includes a behavior-preserving helper refactor. Its source
SHA256 is `d19b8bdaab9792cbd42eee135ea31ef0d9ab7daa55ff3c6ec1289fb86458e19f`,
and the committed policy binds that current hash. Model, questions, dataset,
execution-trace schema and threshold remain unchanged. The historical 80
observations are not a measurement of these current source bytes.

Release requires the normal **Financial classifier evaluation** check on the
actual reviewed PR head: `--verify-committed-policy` scores all 40 calibration
and 40 held-out cases against the frozen threshold without refitting it. The
`--dry-run` command checks policy/source/dataset bindings only; it does not
measure accuracy. Use that exact-head workflow result and its matching artifacts
as current qualification evidence.

The combined code gates, native review, normal deployment and credential
configuration must also pass before production activation. Earlier checkpoints
and their verification records remain separate.

The adapter pins `typesafe-ai/jev-1.14.0` and requests zero data retention and no
prompt training. It asks three provenance questions: unverified arithmetic,
unsupported financial values, and unsupported explanations. Jev is not a
calculator. A computed difference does not establish why two numbers differ.

## Evidence and execution history

The core ledger's `current()` contains fresh successful sources and retained write
receipts. A financial data change invalidates mutable reads and calculations
rooted in those reads. Calculations grounded in user-provided values or confirmed
receipts remain available. This ledger is not a complete execution history.

The classifier receives separate inputs:

- `evidence`: fresh numerical sources and retained confirmed receipts.
- `executionTrace`: ordered non-discovery operation occurrences for status and
  calculate-before-write provenance.
- `executionTraceSchemaVersion`: version 2; older qualification cannot activate it.
- `evidenceComplete` and `executionTraceComplete`: completeness flags. Missing,
  truncated or inconsistent context yields `unavailable`, never approval.

Every trace event records whether execution was `executed`, `blocked`,
`replayed` or `unknown`. A blocked write followed by a successful calculation and
an actual save has valid order. An actual save followed by its first successful
calculation does not. Cached results refer to an earlier operation; they are not
new writes or newly executed calculations.

Each event has an `eventId` and an `occurrenceId`. Separate intentional writes
keep separate occurrence identities even when their arguments are equal.
`originEventId` binds a replay or blocked retry to the exact original operation.
Its `input` describes that original operation, rather than claiming execution
of new retry arguments. The schema checks canonical JSON equivalence of reference
inputs while preserving key-order and formatting equivalence. An unknown original
outcome stays unknown after a new blocked retry.

`execution: "executed"` means that the executor was invoked. A validation or
pre-sync path may still return `operationNotRun: true`; that target operation
did not run. `dataChanged` is independent: a preceding sync may change data while
the requested target operation is rejected. On a replay, these flags describe
the original reused result. Explicit `operationNotRun: false` is legal.

Primitive batch children use the core operation-input normalizer, retaining the
parent action and month. `parentOccurrenceId` groups their actual outcomes.
Recursive recovery wrappers do not invent another executed batch. If an opaque
thrown batch exposes no original outcome for a later blocked child, the journal
is incomplete and semantic approval is unavailable.

Each actual read-window retry has a separate occurrence and retains its raw
result. A synthetic refusal after repeated data changes is not another executor
invocation. Cached reads refer to the exact accepted read occurrence. Revision
invalidation clears those cache references; provider checkpoint rewinds preserve
the chronological journal and retained write origins. Completed rounds remain in
the core checkpoint; interrupted-round recovery retains its own occurrence scope.
A reused durable-target result references its actual original operation. An
ambiguous creation or changed-intent refusal is a new blocked occurrence, not a
replay or a new executor invocation.

The collector retains the actual ordered child outcomes of partial batches.
Failed operations support truthful failure reports, not saved amounts or
successful calculations. Superseded calculations in the trace cannot establish
current balances or forecasts. The trace is bounded; exceeding its limits marks
it incomplete without dropping or changing the core ledger's receipts.

The agent's existing pre-write checks, fresh-evidence invalidation and repair
restrictions remain in force. Jev cannot override a deterministic rejection.
A pending policy, missing credential or unavailable provider preserves the core
source fallback for ambiguous prose. Qualified semantic approval is additionally
required before accepting such a paraphrase. After awaiting Jev, the guard
refreshes and checks the revision, source evidence and journal again. A changed
state discards the old decision and returns the current source fallback.

The current finite advice path remains unchanged: the provider selects complete
source facts, and synchronous validation accepts only exact facts plus a permitted
action. Its factual fallback and suppression state remain authoritative. This
candidate does not add Jev calls to advice or manufacture a fake tool result from
an analytics snapshot.

## Calibration and held-out evaluation

The synthetic dataset contains 40 calibration cases and 40 separately labeled
held-out cases, each with 20 valid and 20 invalid responses. It includes wrong
currencies and meanings, identifiers reused as money, category and pagination
scope errors, stale or failed calculations, values written as words, authoritative
rounded figures, unsupported causes, honest failure reports, partial operations
and calculation order around actual writes. Version 2 adds distinct equal-input
occurrences, explicit replay origins, target rejection after a data-changing sync,
and normalized primitive-child scope. Calibration and held-out operation cases
use different requests, currencies and contexts. The schema and dataset changes
require a new actual calibration and held-out run.

### Recorded qualification

The pinned `typesafe-ai/jev-1.14.0` run completed on 2026-11-18. Each split
contained 20 valid and 20 invalid responses. The evaluator froze threshold
`0.48` using calibration labels before sending any held-out case.

| Split | Cases | False accepts | False rejects | Unavailable | False-accept rate | False-reject rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Calibration | 40 | 0 | 0 | 0 | 0% | 0% |
| Held-out | 40 | 0 | 0 | 0 | 0% | 0% |

Both splits met the declared criteria: no false accepts or unavailable results,
and at most 10% false rejects. These rates describe the labeled sample.

- Dataset SHA256: `feecce3e8bdd00f6b52dc98a6d8a6f9fcb258b9aa804c9c62f76955dfb06da2e`.
- Classifier source SHA256: `d9fe45ee92972d12a729a8bafb35f6048f1abd49f5c897d2da173ee5f4457a4b`.
- Retained report SHA256: `cc37eca9852960e5b60e613a4a8ce1acf87fd1dbb1b9fd55bee03f55c3c86561`.

### Reproduction and acceptance

The evaluator's default calibration mode:

1. Scores calibration cases using the pinned Jev model.
2. Chooses a rejection threshold using calibration labels only.
3. Freezes that threshold before scoring held-out cases.
4. Reports actual false accepts, false rejects and unavailable results separately
   for both sets, with model, dataset and classifier hashes.
5. Produces a passing policy artifact only when both sets have no unavailable
   results, no false accepts, and a false-reject rate at most 10%.

The free `bun scripts/evaluate-financial-classifier.ts --dry-run` check validates
trace structure, qualified policy metadata and the dataset and classifier source
hashes against the committed policy. Normal tooling tests exercise this check and reject stale
qualification pins without scoring any cases. Generated policy and evaluation
report artifacts both include the measured classifier source hash.

No Jev weights are changed. Dataset structure checks and mocked adapter or
integration tests do not measure semantic accuracy. If a held-out result motivates
changes to questions or policy, create a new held-out set before qualification.

The evaluation workflow uses `--verify-committed-policy`. It checks the qualified
policy metadata and source pins before scoring, then measures both splits at the
committed runtime threshold without fitting a replacement. The same acceptance
criteria apply to those measurements. Default calibration remains available for
an intentional new qualification.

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
below with the approved private credential file and deployment host. Both
`--source-env` and `--host` are required. Default mode only checks configuration:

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

Configured provider access, an actual passing calibration/held-out report, the
reviewed policy artifact, complete runtime trace collection, and normal
code/release gates must all succeed before semantic approval can be enabled.
Credential delivery has a concrete native step above. Provider access alone
does not prove runtime configuration or classifier qualification.
