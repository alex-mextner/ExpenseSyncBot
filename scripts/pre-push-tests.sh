#!/bin/sh
# lefthook pre-push `tests` command (use_stdin: git's `<local ref> <local sha> <remote ref> <remote sha>` lines).
#
# Runs the full suite, except for a push whose every remote ref is a preservation ref: a
# `rig checkpoint` (refs/wip/*) or an archive branch (refs/heads/archive/*). Those hold work as it
# was left, often unfinished and failing, so the suite refused them and the idle-worktree sweep
# could not save that work off this machine (#340). No workflow runs on a push of them; work that
# ships goes through a PR, whose CI runs the suite, from a branch whose push runs it here too.
#
# Full suites run on an isolated RunPod runner; never on the shared workstation or server.
# A missing approved runner fails closed. The suite's exit status still gates every feature push.
set -eu

preservation=0
other=0
# `|| [ -n … ]` also judges a final line with no trailing newline, which read fills but reports as end of input.
while IFS= read -r line || [ -n "$line" ]; do
  # The remote ref is the second-to-last field: the local ref is whatever the pusher typed and may hold spaces
  # (`HEAD^{/some message}`), while the remote ref and the two shas never do.
  rest=${line% *}
  remote_ref=${rest##* }
  case "$remote_ref" in
    refs/wip/* | refs/heads/archive/*) preservation=$((preservation + 1)) ;;
    *) other=$((other + 1)) ;;
  esac
done

if [ "$preservation" -gt 0 ] && [ "$other" -eq 0 ]; then
  echo 'pre-push: only preservation refs (refs/wip/*, refs/heads/archive/*); skipping the test run' >&2
  exit 0
fi

r="$HOME/.agents/skills/runpod-offload/runpod-run"
[ -x "$r" ] || r=$(command -v runpod-run) || r=
if [ -n "$r" ]; then
  exec "$r" --timeout 900 -- bun run test
fi
echo 'pre-push: runpod-run is required for the full test suite; no local fallback' >&2
exit 2
