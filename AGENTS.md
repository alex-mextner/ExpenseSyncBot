# Agent instructions

Read `CLAUDE.md` for the repository-wide development rules.

## Tests

- Run the **full test suite with `bun run test`** in established CI or through **`sh scripts/run-heavy-check.sh -- bun run test`**. This invokes `scripts/test-runner.ts`, which isolates test files in separate processes so `mock.module()` state cannot leak between files.
- Full suites, coverage, whole-repository typechecks, adversarial tests and mutation tests must never run manually on RDC, a workstation, home or bread, including over SSH. Setting `CI=1` does not make a shell command an established CI job.
- Do **not** use bare `bun test` as the full-suite gate. Running every file in one Bun process can produce cross-file mock pollution and misleading failures.
- For one focused test file, use `bun test <path-to-test>` (or `bun run test:single -- <path>` when appropriate) — locally, one file is the limit. Linting changed files is also allowed locally.
- For coverage, use `sh scripts/run-heavy-check.sh -- bun run test:coverage` or the equivalent established CI job; coverage intentionally uses Bun's single-process coverage mode and is a different gate from the isolated full suite.
- Before claiming a change is shippable, run the repository's normal typecheck/lint plus `bun run test` in established CI or managed RunPod, and report the exact commands and exit statuses. Hooks use `scripts/run-heavy-check.sh`; a missing RunPod runner fails closed and never falls back to local execution.
- Cloud sync includes uncommitted and untracked files unless Git ignores them. Keep runtime `.env` variants and temporary hook sandboxes ignored; retain credential-free `.env.example` templates. Other credential filenames belong outside the checkout or need a specific ignore rule before offloading. See `CLAUDE.md` for the verified sync exclusions.

When a raw `bun test` result conflicts with `bun run test`, treat the isolated project runner as the authoritative full-suite result and investigate any runner/reporting anomaly separately rather than changing product code to satisfy cross-file mock leakage.
