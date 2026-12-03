#!/usr/bin/env bash
# Compatibility entrypoint: the machine timer owns pruning; other hosts only archive closed rotations.
# The Python entrypoint writes private per-run diagnostics under /tmp and preserves its exit status.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(dirname "$SCRIPT_DIR")"
LOGS_ROOT="${LOGS_ROOT:-$APP_DIR/logs}"

exec python3 "$SCRIPT_DIR/log-retention.py" \
  --root "$LOGS_ROOT" \
  --only-glob '*__*.log' --only-glob '*__*.log.gz' \
  --only-glob '*_????-??-??_??-??-??.log' --only-glob '*_????-??-??_??-??-??.log.gz' \
  --manage-evidence-dirs \
  "$@"
