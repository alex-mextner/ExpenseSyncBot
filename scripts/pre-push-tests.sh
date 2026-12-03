#!/bin/sh
# lefthook pre-push `tests` command (use_stdin: git's `<local ref> <local sha> <remote ref> <remote sha>` lines).
#
# Runs the full suite, except for a push whose every remote ref is a preservation ref: a
# `rig checkpoint` (refs/wip/*) or an archive branch (refs/heads/archive/*). Those hold work as it
# was left, often unfinished and failing, so the suite refused them and the idle-worktree sweep
# could not save that work off this machine (#340). No workflow runs on a push of them; work that
# ships goes through a PR, whose CI runs the suite, from a branch whose push runs it here too.
#
# The full suite never runs on the shared workstation (CLAUDE.md § Heavy work runs on the server):
# where server-run is installed the push waits for the server run; elsewhere it runs locally.
# Absolute path first: a GUI/IDE git has no ~/.local/bin on PATH, and a silent local fallback on
# that machine is the overload this exists to prevent.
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

r="$HOME/.agents/skills/server-offload/server-run"
[ -x "$r" ] || r=$(command -v server-run) || r=
if [ -n "$r" ]; then
  exec "$r" -- bun run test
fi
exec bun run test
