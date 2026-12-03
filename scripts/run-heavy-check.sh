#!/bin/sh
# Keep workstation hooks on the managed RunPod route. CI jobs run their checks directly.
set -eu
umask 077

started=$(date +%s)
log_dir=$(mktemp -d "/tmp/esb-heavy-check.$started.XXXXXX")
log_file="$log_dir/run.log"
: > "$log_file"
printf 'run-heavy-check log: %s\n' "$log_file" >&2

record() {
  line="$(date -u +%Y-%m-%dT%H:%M:%SZ) $*"
  printf '%s\n' "$line" >> "$log_file"
  printf '%s\n' "$line" >&2
}

finish() {
  result=$?
  trap - EXIT
  elapsed=$(( $(date +%s) - started ))
  record "stage=complete exit=$result elapsed_seconds=$elapsed"
  printf 'run-heavy-check log: %s\n' "$log_file" >&2
  exit "$result"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
record 'stage=validate'

if [ "${1:-}" = '--' ]; then
  shift
fi
if [ "$#" -eq 0 ]; then
  record 'Usage: sh scripts/run-heavy-check.sh -- <command> [args...]'
  exit 2
fi

runner=$(command -v runpod-run || true)
if [ -z "$runner" ]; then
  record 'runpod-run is required on PATH; no local fallback is allowed.'
  record 'Install the managed runpod-offload skill and configure its credentials before retrying.'
  exit 127
fi

# Log only a fixed check label, never caller-supplied arguments or environment values.
check=custom
if [ "${1:-}" = bun ] && [ "${2:-}" = run ]; then
  case "${3:-}" in
    test|type-check|test:coverage|lint) check=$3 ;;
  esac
fi
record "stage=runpod check=$check; managed runner streams and records its own command diagnostics"
# Use the tested CPU flavor and keep workers within its four-vCPU allocation.
# A container may report the host's 256 CPUs, so export the bound inside the remote command.
"$runner" --cpu cpu3c-4 -- env TEST_CONCURRENCY=4 "$@"
