#!/usr/bin/env bash
# Shared ship owns review, CI and merge; the trusted controller proves deployment.
set -euo pipefail
ship_log="$(umask 077; mktemp "/tmp/rig-bot-ship-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX.log")"
exec > >(tee -a "$ship_log") 2> >(tee -a "$ship_log" >&2)
printf 'Ship log: %s\n' "$ship_log" >&2
trap 'ship_rc=$?; printf "Ship finished exit=%s log=%s\n" "$ship_rc" "$ship_log" >&2; exit "$ship_rc"' EXIT
common="$(git rev-parse --path-format=absolute --git-common-dir)"
[[ "$common" == */.git ]] || {
  echo 'Canonical repository location required' >&2
  exit 2
}
canonical="${common%/.git}"
root="${AGENT_TOOLS_ROOT:-}"
env_file="${XDG_CONFIG_HOME:-$HOME/.config}/agent-tools/env"
# The per-user agent-tools env file only lives in the invoking user's config directory (path decided at
# run time, not in this repository), so there is nothing for shellcheck to follow (SC1090).
# shellcheck source=/dev/null
if [[ -f "$env_file" && ! -L "$env_file" ]]; then . "$env_file"; fi
root="${root:-${AGENT_TOOLS_ROOT:-}}"
[[ -n "$root" && -x "$root/ci/ship/ship.sh" ]] || {
  echo 'Shared gh ship unavailable' >&2
  exit 127
}
shared="$root/ci/ship/ship.sh"
delegate_only() { "$shared" "$@"; exit "$?"; }
pr="${1:-}"
[[ "$pr" =~ ^[0-9]+$ ]] || delegate_only "$@"
for argument in "$@"; do
  [[ "$argument" != --dry-run ]] || delegate_only "$@"
done
name="$(gh repo view --json nameWithOwner --jq .nameWithOwner)"
previous=""
for argument in "$@"; do
  if [[ "$previous" == --repo && "$argument" != "$name" ]]; then
    echo 'Repository override differs from local deployment repository' >&2
    exit 2
  fi
  if [[ "$argument" == --repo=* && "${argument#--repo=}" != "$name" ]]; then
    echo 'Repository override differs from local deployment repository' >&2
    exit 2
  fi
  previous="$argument"
done
# The installed Rig CLI and its private operator registry live outside the PR checkout.
# It reads the root-owned functional QA receipt and rechecks the current PR head.
# Missing provisioning, a moved head or a failed QA run stops shipping.
rig bot-stage gate --repository "$name" --pr "$pr"
after_merge() {
  "$shared" "$@"
  cd "$canonical"
  sha="$(gh pr view "$pr" --repo "$name" --json mergeCommit --jq '.mergeCommit.oid // empty')"
  [[ "$sha" =~ ^[a-f0-9]{40}$ ]] || {
    echo 'Merged PR has no full SHA' >&2
    return 1
  }
  # The installed controller binds the current-main CI run and authenticated host
  # receipt to this merge. A failed or pending deployment cannot count as shipped.
  rig bot-stage production-gate --repository "$name" --sha "$sha"
}
after_merge "$@"
