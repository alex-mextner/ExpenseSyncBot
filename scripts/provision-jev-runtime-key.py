#!/usr/bin/env python3
"""Deliver only the scoped Jev key through the existing protected runtime env route.

Default mode verifies configuration without changing it. --apply updates the two
runtime env files under the established host deploy lock; it never restarts an app,
changes billing, or activates a classifier policy. Key values never enter argv/logs.
"""
import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import pwd
import re
import shlex
import stat
import subprocess
import sys
import tempfile
import time

KEY_NAMES = ("JEV_API_KEY", "VERCEL_JEV")
ENV_ENTRY = re.compile(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$")
KEY_VALUE = re.compile(r"[-_A-Za-z0-9./+=:]{1,8192}\Z")
PRODUCTION_ENV = Path("/var/www/ExpenseSyncBot/.env")
STAGE_OVERRIDES = Path("/var/www/ExpenseSyncBot/.env.stage")
STAGE_ENV = Path("/var/www/ExpenseSyncBot-stage/.env")


class ExecutionLog:
    """Private automatic diagnostics containing only fixed stages and safe metadata."""
    def __init__(self):
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        directory = Path(tempfile.mkdtemp(prefix="jev-runtime-key-" + stamp + "-", dir="/tmp"))
        directory.chmod(0o700)
        self.path = directory / "execution.log"
        self.started = time.monotonic()
        descriptor = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        os.close(descriptor)
        self.write("start", "command=runtime_key_handoff")
        self.announce()

    def announce(self):
        notice = "jev-runtime-key log: " + str(self.path)
        print(notice, file=sys.stderr)
        with self.path.open("a") as handle:
            handle.write(notice + "\n")

    def write(self, stage, detail):
        timestamp = datetime.now(timezone.utc).isoformat()
        line = f"{timestamp} stage={stage} elapsed_ms={round((time.monotonic() - self.started) * 1000)} {detail}"
        print(line, file=sys.stderr)
        with self.path.open("a") as handle:
            handle.write(line + "\n")

    def finish(self, status):
        self.write("finish", f"exit_code={status}")
        self.announce()


def entries(text):
    """Parse only the allowed single-line key names; never evaluate shell content."""
    found = {}
    for line in text.splitlines():
        match = ENV_ENTRY.fullmatch(line)
        if not match or match.group(1) not in KEY_NAMES:
            continue
        value = match.group(2)
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        found[match.group(1)] = value
    return found


def credential(text):
    """Resolve the intentional local alias with the same precedence as env.ts."""
    values = entries(text)
    value = values.get("JEV_API_KEY") or values.get("VERCEL_JEV") or ""
    if not KEY_VALUE.fullmatch(value):
        raise ValueError("missing_or_unsupported_credential")
    return value


def replace_key(text, key):
    """Replace only the canonical key, retaining every unrelated line verbatim."""
    if not KEY_VALUE.fullmatch(key):
        raise ValueError("unsupported_credential")
    lines = []
    for line in text.splitlines(keepends=True):
        match = ENV_ENTRY.fullmatch(line.rstrip("\r\n"))
        if match and match.group(1) == "JEV_API_KEY":
            continue
        lines.append(line)
    prefix = "".join(lines)
    if prefix and not prefix.endswith("\n"):
        prefix += "\n"
    return prefix + "JEV_API_KEY=" + key + "\n"


def protected_replace(path, content):
    """Atomic same-directory replacement retaining the existing owner, mode 0600."""
    metadata = path.lstat()
    if not stat.S_ISREG(metadata.st_mode):
        raise ValueError("runtime_env_must_be_regular_file")
    descriptor, temporary = tempfile.mkstemp(prefix=".jev-env-", dir=path.parent)
    try:
        os.fchown(descriptor, metadata.st_uid, metadata.st_gid)
        os.fchmod(descriptor, 0o600)
        with os.fdopen(descriptor, "w") as handle:
            descriptor = -1
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    finally:
        if descriptor >= 0:
            os.close(descriptor)
        if os.path.exists(temporary):
            os.unlink(temporary)


def configure(key, apply, production=PRODUCTION_ENV, stage=STAGE_ENV, overrides=STAGE_OVERRIDES):
    """Validate both targets before writing; preserve deliberate stage overrides."""
    if not KEY_VALUE.fullmatch(key):
        raise ValueError("unsupported_credential")
    if not overrides.is_file():
        raise ValueError("stage_overrides_missing")
    stage_keys = entries(overrides.read_text())
    if any(value != key for value in stage_keys.values()):
        raise ValueError("stage_credential_override_conflict")
    targets = []
    for path in (production, stage):
        metadata = path.lstat()
        if not stat.S_ISREG(metadata.st_mode):
            raise ValueError("runtime_env_must_be_regular_file")
        if metadata.st_uid != os.geteuid():
            raise ValueError("runtime_env_requires_service_owner")
        targets.append((path, path.read_text()))
    if apply:
        for path, original in targets:
            protected_replace(path, replace_key(original, key))
    results = []
    for path, _ in targets:
        values = entries(path.read_text())
        results.append({
            "path": str(path),
            "canonical_key_present": bool(values.get("JEV_API_KEY")),
            "matches_owner_key": values.get("JEV_API_KEY") == key,
            "mode": oct(stat.S_IMODE(path.stat().st_mode)),
        })
    print(json.dumps({"applied": apply, "runtime_envs": results, "services_restarted": False}))
    return all(row["matches_owner_key"] and row["mode"] == "0o600" for row in results)


def configure_remote(args, log):
    if os.geteuid() != pwd.getpwnam("www-data").pw_uid:
        raise ValueError("runtime_requires_service_user")
    if log:
        log.write("configure", "mode=" + ("apply" if args.apply else "check"))
    key = sys.stdin.read(8193)
    return 0 if configure(key, args.apply) else 2


def log_remote_result(result, log):
    # Forward only our controlled remote log path, never arbitrary SSH/provider stderr.
    if log:
        log.write("remote_result", f"exit_code={result.returncode}")
        for line in result.stderr.splitlines():
            if re.fullmatch(r"jev-runtime-key log: /tmp/jev-runtime-key-[A-Za-z0-9_.-]+/execution\.log", line):
                log.write("remote_log", line)


def forward_remote_report(result, log):
    # Remote stderr may contain a host-level diagnostic; suppress it rather than risk secret output.
    if result.stdout:
        try:
            report = json.loads(result.stdout)
        except json.JSONDecodeError:
            raise ValueError("invalid_remote_configuration_report") from None
        if not isinstance(report, dict) or set(report) != {"applied", "runtime_envs", "services_restarted"}:
            raise ValueError("invalid_remote_configuration_report")
        print(json.dumps(report))
        if log:
            log.write("result", json.dumps(report))


def main(log=None):
    parser = argparse.ArgumentParser(description=__doc__)
    # Internal stdin mode is invoked on the explicitly selected host; it has no source file.
    operator_mode = "--remote" not in sys.argv[1:]
    parser.add_argument("--source-env", type=Path, required=operator_mode)
    parser.add_argument("--host", required=operator_mode)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--remote", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.remote:
        return configure_remote(args, log)
    if log:
        log.write("source", "command=read_scoped_owner_key")
    source_mode = args.source_env.stat().st_mode
    if stat.S_IMODE(source_mode) & 0o077:
        raise ValueError("source_env_requires_private_permissions")
    key = credential(args.source_env.read_text())
    # The reviewed program is sent as code; only the scoped key is passed on stdin.
    program = Path(__file__).read_text()
    # Use the same unprivileged owner and shared lock lifecycle as normal deployment.
    # The library creates a cross-user lock with its prescribed mode and flocks an fd.
    remote_script = (
        "set -euo pipefail\n"
        "ODROID_DEPLOY_LOCK_MAX_WAIT=30\n"
        "ODROID_DEPLOY_LOCK_SLICE=30\n"
        "source /var/www/ExpenseSyncBot/scripts/odroid-deploy-lock.sh\n"
        "odroid_deploy_lock_acquire ExpenseSyncBot-jev-runtime-key\n"
        "trap odroid_deploy_lock_release EXIT\n"
        "python3 -c "
        + shlex.quote(program)
        + " --remote"
        + (" --apply" if args.apply else "")
    )
    remote = "runuser -u www-data -- bash -c " + shlex.quote(remote_script)
    if log:
        log.write("remote", "command=ssh_owner_env_config mode=" + ("apply" if args.apply else "check"))
    result = subprocess.run(
        ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", args.host, remote],
        input=key, text=True, capture_output=True, timeout=45, check=False,
    )
    log_remote_result(result, log)
    forward_remote_report(result, log)
    if result.returncode:
        print("Runtime key configuration did not complete; no service restart was requested.", file=sys.stderr)
    return result.returncode


if __name__ == "__main__":
    execution_log = ExecutionLog()
    exit_status = 1
    try:
        exit_status = main(execution_log)
    except SystemExit as error:
        exit_status = error.code if isinstance(error.code, int) else 1
    except (OSError, ValueError, subprocess.TimeoutExpired) as error:
        # Never print exception data, which may contain a credential or env contents.
        reasons = {
            "missing_or_unsupported_credential", "unsupported_credential",
            "runtime_env_must_be_regular_file", "stage_overrides_missing",
            "stage_credential_override_conflict", "source_env_requires_private_permissions",
            "invalid_remote_configuration_report", "runtime_env_requires_service_owner",
            "runtime_requires_service_user",
        }
        reason = str(error) if isinstance(error, ValueError) and str(error) in reasons else "system_error"
        execution_log.write("failure", "error_type=" + type(error).__name__ + " reason=" + reason)
        print("Jev runtime key handoff failed; inspect permissions, paths and stage overrides.", file=sys.stderr)
    finally:
        execution_log.finish(exit_status)
    sys.exit(exit_status)
