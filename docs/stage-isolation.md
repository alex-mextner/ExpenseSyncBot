# Isolated bot staging

This repository uses the shared Rig bot-stage controller and runtime. `rig.yaml`
is the source of configuration; `.github/workflows/rig-stage-build.yml` and
`.rig/bot-stage.json` are generated together by Rig. The manifest pins the exact
Git blob of the reviewed build workflow.

## Deployment and trust

All PRs run application checks on GitHub-hosted runners, including drafts and
contributions from other repositories. An open, ready, same-repository human PR
can build its exact head only after those checks succeed and upload its image
as `stage-<sha>`. Its token has contents-read access,
checkout does not retain credentials, and the workflow does not publish an image,
connect to a deployment host, or receive a bot token.

An operator-installed controller polls successful runs and checks the PR, workflow
blob and artifact identity again before deployment. It sends a bounded image
archive to the root-owned receiver on an existing server. The receiver accepts
only installed repository policies and fixed operations. PR manifests and
artifact paths never select a command, host mount or credential file.

The shared slot is on the existing x86_64 host selected in the private operator
catalog, separate from these repositories. Provisioning a policy requires the
reviewed Rig main, a stage-only credential file, and an independently enabled
30-second expiry/resource reaper. A new PR does not displace an active lease;
the maximum lease here is 30 minutes.

## Runtime limits

The app runs as UID/GID 65532 with a read-only root filesystem, all capabilities
dropped, no privilege escalation, no published ports and no host mounts. It has
384 MiB memory, 0.5 CPU, 128 PIDs and bounded log/tmpfs storage. Its database is
temporary `/app/data/stage.db`. The receiver checks actual Docker isolation
settings after launch.

Only the dedicated `@ExpenseSyncStageBot` token is allowed into the app. The receiver verifies
the token's Telegram identity with `getMe` before starting it. It does not read,
merge or mount a production environment. `RIG_STAGE_LIMITED=true` requires a
stage/test bot username and permits startup without production AI, OAuth or
Telegram account credentials. Features needing an absent provider remain
unavailable and must report their actual result; no fake provider response is
used to satisfy QA.

Egress is restricted to the installed public HTTPS allowlist. The app cannot
connect to host services, private network addresses or another production
container. Host preflight requires the app budget plus 512 MiB available reserve;
the reaper stops stage when that reserve or configured memory/I/O pressure bounds
are breached. Production images, databases and service configuration are outside
the stage receiver's cleanup scope.

## Functional verification

The existing seven dedicated-chat smoke scenarios and their response assertions
remain required. The root receiver calls the existing forced-command browser QA
entry with the installed trusted case list. `gh ship` calls
`rig bot-stage gate --repository OWNER/REPO --pr NUMBER`; this uses the private
operator registry, requires a real successful receipt for the current PR, and
rechecks the head before returning. Missing provisioning or a failed case blocks
shipping.

`rig-stage/isolation` records observed container isolation. It is not a claim
that a Telegram conversation passed. A successful functional run records the
repository, exact SHA, PR number, CI run, case counts and completion time in a
root-owned private receipt. GitHub status text is only a visible summary.

## Operations and rollback

Use the installed trusted Rig CLI for status and deployment. Build a private
operator catalog from reviewed `.rig/bot-stage.json` files, preview the Rig
host/controller installation plans, then apply them through Rig's normal apply
path. Credentials and QA SSH identity/known-hosts files are installed privately
and never committed to these repositories. See Rig's `docs/bot-stage.md` for
the common installation schema and commands.

After CI and the required real QA, ship through the normal repository review and
`gh ship` gates. The production controller migration must be complete before
retiring repository-assignable runners. Stage changes do not authorize replacing
a running production image with an older source revision.

For rollback, stop the shared stage lease and its controller timer. Preserve the
receiver's install backups and any previous stage data; do not resume a legacy
workflow that combines PR execution with production credentials or a persistent
host runner. Production remains independently managed. Reinstall a previously
reviewed Rig receiver/policy if the runtime itself needs rollback.

The root-owned receiver verifies the token with Telegram `getMe`, compares the exact
username with `telegram_username`, and injects that verified `BOT_USERNAME`. The
manifest repeats the expected username so configuration-only startup checks use the
same explicit settings. A local username string is not the token identity check.
Application state is a private writable tmpfs at `/app/data`; the image filesystem
remains read-only.

The installed gate reads only its operator-owned controller registry and the
root-owned receipt store. Repository `rig.yaml` values do not choose the target,
QA requirement or receipt; the CLI dispatches this command without project config.

## Trusted production handoff

`deploy.yml` retains the GitHub-hosted `check` job. The self-hosted deploy and notification jobs and the old runner watchdog are removed.

Production activation belongs to the root-owned Rig controller and fixed host
adapters. Admission requires the current default-branch SHA and its latest
completed successful push run; the receiver checks that identity again after
acquiring the deployment lock. A PR artifact cannot select an executable, a host
path or a production credential. Existing application credentials remain private
on the production host.

Install and verify the trusted replacement before retiring the old repository
runner registrations. Then remove obsolete repository-level production and SSH
secrets and verify the remaining secret names. Dedicated staging and QA secrets
also stay in the private operator configuration, outside PR-controlled workflows.
See Rig's `docs/bot-production.md` for the common controller, health and rollback
contract. This source change alone is not evidence that host takeover has occurred.
