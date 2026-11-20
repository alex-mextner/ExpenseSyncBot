# Shared isolated staging

Tracking: https://github.com/alex-mextner/ExpenseSyncBot/issues/324
Shared implementation: https://git.hyperide.ai/ultrabricks/rig-cli/issues/980

The staged application is built and checked on an ephemeral hosted runner. A trusted Rig
controller validates the exact PR SHA, successful CI run and generated workflow blob, then
loads only the stage image into the existing shared stage host. The root receiver fixes
the container user, read-only filesystem, ephemeral database, network destinations,
resource limits and expiry independently of PR code.

The operator installs the reviewed manifest separately. The credential file contains only
the dedicated stage bot token; production environment files, AI keys, account sessions and
data volumes are never supplied. RIG_STAGE_LIMITED=true permits startup with unavailable
provider features. Ordinary production startup keeps its required configuration.

## Rollout

1. Pass the normal review and hosted CI gates for the shared Rig runtime and this diff.
2. Install the trusted receiver/controller on existing capacity with the independent reaper.
3. Preserve the existing stage token privately, verify its dedicated identity, and stop its old poller.
4. Inspect the new running container and execute the existing dedicated-chat smoke cases where provisioned.
5. Require the exact-SHA root-owned QA receipt in the ship gate. Keep failures or missing credentials explicit.
6. Migrate trusted production deployment before retiring repository-assignable host runners.

## Rollback

Pause the controller and keep expiry active. Restore only a previously reviewed isolated
receiver or stage image; never restore a production environment into PR code. Production
processes and data are independent of this stage migration.

## Merge prerequisite and coverage migration

Rig task #980 must be merged and its reviewed CLI/receiver installed before this
application ships. The real receipt gate deliberately fails until that dependency
and the required dedicated-chat QA are available. The former inline deployment
and workflow guard contracts move to Rig artifact, policy, controller, runtime
and receipt tests; app tests bind the generated workflow, exact manifest, minimal
credential policy and ship invocation. Existing browser, smoke-case and legacy
helper behavior regressions remain; functional QA results are not fabricated.
