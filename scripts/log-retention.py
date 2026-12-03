#!/usr/bin/env python3
"""Archive-only compatibility for legacy ExpenseSyncBot cleanup calls.

The machine-managed bot-log-retention.timer owns retention. If its executable and
JSON configuration are installed, this entrypoint reports that owner and exits.
Otherwise it only compresses closed rotated logs and old deployment evidence,
verifying the gzip copy before replacing a source. It never prunes an archive.

Historical count, size and free-space flags remain parseable for old deploys but
cannot authorize deletion. Current writer files and chats are outside the default
managed set. No bot credentials are loaded and no Telegram alert is sent.
"""

import argparse
import contextlib
import dataclasses
import fnmatch
import gzip
import hashlib
import json
import os
import re
import shutil
import stat
import sys
import time
import tempfile
import traceback

MB = 1024 * 1024
DAY = 86400
RECENT_SECONDS = 300
CHUNK = 1024 * 1024

MANAGED_FILE_PATTERNS = ("*__*.log", "*__*.log.gz", "*_????-??-??_??-??-??.log", "*_????-??-??_??-??-??.log.gz")
LAST_DEPLOY, LAST_FAILURE, RECENT = "last-deploy", "last-failure", "recent"
EVIDENCE_DIR_PATTERNS = {"release-*": LAST_DEPLOY, "failed-*": LAST_FAILURE}
# Top-level compression is limited to plain log names so a rotated healthcheck.log.zst is not wrapped twice;
# evidence-dir members are compressed unless they already carry a compressed (or our temp) suffix.
TOP_LEVEL_COMPRESSIBLE = re.compile(r"\.log(\.\d+)?$")
ALREADY_COMPRESSED_SUFFIXES = (".gz", ".tgz", ".bz2", ".xz", ".zst", ".zip", ".tmp")



class RootRefused(Exception):
    """--root is unsafe to operate on."""


class CompressionError(Exception):
    """The gzip copy could not be proven identical to the original."""


@dataclasses.dataclass(frozen=True)
class Config:
    max_dir_bytes: int = 1024 * MB
    max_file_bytes: int = 200 * MB
    max_files: int = 400
    min_free_bytes: int = 2048 * MB
    min_free_percent: float = 5.0
    gzip_after_seconds: float = 1 * DAY
    # Narrowing for callers whose writer keeps the CURRENT log open (pm2): see the module docstring.
    only_globs: tuple = ()
    manage_evidence_dirs: bool = False


@dataclasses.dataclass
class FileInfo:
    path: str
    size: int
    mtime: float


@dataclasses.dataclass
class Entry:
    path: str
    kind: str  # "file" or "dir"
    size: int
    mtime: float
    files: list
    protected: str = None


@dataclasses.dataclass
class Action:
    kind: str  # compressed | compress-failed | deleted | delete-failed | kept
    path: str
    reason: str = None
    bytes: int = None
    protected: str = None
    detail: str = None
    dry_run: bool = False


@dataclasses.dataclass
class Report:
    root: str
    dry_run: bool
    actions: list
    initial_violations: list
    violations: list
    free_bytes: int
    total_bytes: int
    managed_bytes: int
    managed_entries: int

    @property
    def exit_code(self):
        return 2 if self.violations else 0

    @property
    def status(self):
        return "violated" if self.violations else "ok"

    def count(self, kind):
        return sum(1 for a in self.actions if a.kind == kind)

    @property
    def freed_bytes(self):
        return sum(a.bytes or 0 for a in self.actions if a.kind == "deleted")

    def lines(self):
        prefix = "DRY-RUN " if self.dry_run else ""
        lines = []
        for a in self.actions:
            if a.kind == "compressed":
                lines.append(f"{prefix}COMPRESSED {a.path}")
            elif a.kind == "compress-failed":
                lines.append(f"{prefix}COMPRESS_FAILED {a.path} {a.detail}")
            elif a.kind == "deleted":
                lines.append(f"{prefix}DELETED {a.path} reason={a.reason} bytes={a.bytes}")
            elif a.kind == "delete-failed":
                lines.append(f"{prefix}DELETE_FAILED {a.path} reason={a.reason} {a.detail}")
            elif a.kind == "kept":
                lines.append(f"{prefix}KEPT {a.path} protected={a.protected}")
        remaining = ",".join(self.violations) or "none"
        lines.append(
            f"{prefix}SUMMARY status={self.status} exit={self.exit_code} compressed={self.count('compressed')} "
            f"deleted={self.count('deleted')} freed_bytes={self.freed_bytes} violations={remaining} "
            f"managed_bytes={self.managed_bytes} managed_entries={self.managed_entries} free_bytes={self.free_bytes}"
        )
        return lines

    def to_dict(self):
        return {
            "root": self.root,
            "dry_run": self.dry_run,
            "status": self.status,
            "exit_code": self.exit_code,
            "initial_violations": self.initial_violations,
            "violations": self.violations,
            "compressed": self.count("compressed"),
            "deleted": self.count("deleted"),
            "freed_bytes": self.freed_bytes,
            "managed_bytes": self.managed_bytes,
            "managed_entries": self.managed_entries,
            "free_bytes": self.free_bytes,
            "total_bytes": self.total_bytes,
            "actions": [
                {k: v for k, v in dataclasses.asdict(a).items() if v not in (None, False)}
                for a in self.actions
            ],
        }


# --- safety -----------------------------------------------------------------------------------


def validate_root(root):
    """Return the resolved root, or raise RootRefused for anything a retention sweep must not touch."""
    text = os.fspath(root)
    if not text.strip():
        raise RootRefused("empty root")
    # islink() is False for "link/" (trailing slash resolves the link), so strip it before the check.
    stripped = text.rstrip(os.sep) or os.sep
    if os.path.islink(stripped):
        raise RootRefused("root is a symlink")
    real = os.path.realpath(stripped)
    if real == os.sep:
        raise RootRefused("root is the filesystem root")
    if not os.path.isdir(real):
        raise RootRefused("root is not an existing directory")
    return real


def _assert_inside(root_real, path):
    real = os.path.realpath(path)
    if real == root_real or os.path.commonpath([root_real, real]) != root_real:
        raise RootRefused("path escapes the root")
    if os.path.islink(path):
        raise RootRefused("path is a symlink")


# --- scanning ---------------------------------------------------------------------------------


def _is_recent(mtime, now):
    # A future mtime is "recent" too: whoever wrote it is still active or the clock is wrong.
    return now - mtime < RECENT_SECONDS


def _walk_files(directory, files):
    with os.scandir(directory) as it:
        for item in it:
            try:
                if item.is_symlink():
                    continue
                if item.is_dir(follow_symlinks=False):
                    _walk_files(item.path, files)
                elif item.is_file(follow_symlinks=False):
                    st = item.stat(follow_symlinks=False)
                    files.append(FileInfo(item.path, st.st_size, st.st_mtime))
            except FileNotFoundError:
                continue


def _is_evidence_dir(name):
    return any(fnmatch.fnmatchcase(name, pattern) for pattern in EVIDENCE_DIR_PATTERNS)


def _is_managed_file(name, cfg):
    patterns = cfg.only_globs or MANAGED_FILE_PATTERNS
    return any(fnmatch.fnmatchcase(name, p) for p in patterns)


def _is_managed_dir(name, cfg):
    if not _is_evidence_dir(name):
        return False
    if not cfg.only_globs or cfg.manage_evidence_dirs:
        return True
    return any(fnmatch.fnmatchcase(name, p) for p in cfg.only_globs)


def _scan_entry(item, cfg):
    """The managed Entry for one top-level directory item, or None (symlinks and unmanaged names)."""
    if item.is_symlink():
        return None
    st = item.stat(follow_symlinks=False)
    if item.is_file(follow_symlinks=False):
        if not _is_managed_file(item.name, cfg):
            return None
        return Entry(
            item.path,
            "file",
            st.st_size,
            st.st_mtime,
            [FileInfo(item.path, st.st_size, st.st_mtime)],
        )
    if item.is_dir(follow_symlinks=False) and _is_managed_dir(item.name, cfg):
        files = []
        _walk_files(item.path, files)
        return Entry(item.path, "dir", sum(f.size for f in files), st.st_mtime, files)
    return None


def _has_recent_activity(entry, now):
    return _is_recent(entry.mtime, now) or any(_is_recent(f.mtime, now) for f in entry.files)


def _assign_protection(entries, now):
    for pattern, label in EVIDENCE_DIR_PATTERNS.items():
        group = [
            e
            for e in entries
            if e.kind == "dir" and fnmatch.fnmatchcase(os.path.basename(e.path), pattern)
        ]
        if group:
            max(group, key=lambda e: (e.mtime, e.path)).protected = label
    for entry in entries:
        if entry.protected is None and _has_recent_activity(entry, now):
            entry.protected = RECENT


def scan_root(root_real, now, cfg):
    """Return the managed entries under root with protection already assigned."""
    entries = []
    with os.scandir(root_real) as it:
        for item in it:
            try:
                entry = _scan_entry(item, cfg)
            except FileNotFoundError:
                continue
            if entry is not None:
                entries.append(entry)
    _assign_protection(entries, now)
    return entries


# --- compression ------------------------------------------------------------------------------


def _sha256(opener, path):
    digest = hashlib.sha256()
    with opener(path, "rb") as handle:
        while chunk := handle.read(CHUNK):
            digest.update(chunk)
    return digest.hexdigest()


def _gz_matches_source(gz_path, source_path):
    return _sha256(gzip.open, gz_path) == _sha256(open, source_path)


def _fsync_dir(directory):
    fd = os.open(directory, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def gzip_in_place(path, verify=_gz_matches_source):
    """Replace `path` with `path.gz`; the original is removed only after `verify(gz, original)` is true.

    Any failure leaves the original untouched and no .gz or temp file behind. Mode, owner and mtime
    are carried over to the .gz.
    """
    target = path + ".gz"
    tmp = target + ".tmp"
    if os.path.lexists(target):
        raise FileExistsError(target)
    before = os.lstat(path)
    if not stat.S_ISREG(before.st_mode):
        raise CompressionError("not a regular file")
    with contextlib.suppress(FileNotFoundError):
        os.unlink(tmp)
    try:
        with open(path, "rb") as source, open(tmp, "xb") as raw:
            with gzip.GzipFile(
                filename="", mode="wb", fileobj=raw, mtime=int(before.st_mtime)
            ) as gz:
                shutil.copyfileobj(source, gz, CHUNK)
            raw.flush()
            os.fsync(raw.fileno())
        os.chmod(tmp, stat.S_IMODE(before.st_mode))
        with contextlib.suppress(
            OSError
        ):  # only root can chown; a non-root run keeps its own owner
            os.chown(tmp, before.st_uid, before.st_gid)
        os.utime(tmp, ns=(before.st_atime_ns, before.st_mtime_ns))
        os.replace(tmp, target)
    except BaseException:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(tmp)
        raise
    try:
        verified = verify(target, path)
        after = os.lstat(path)
        # A writer appended while we compressed: the gz is a stale copy, so the original must stay.
        if (after.st_size, after.st_mtime_ns) != (before.st_size, before.st_mtime_ns):
            verified = False
    except BaseException:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(target)
        raise
    if not verified:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(target)
        raise CompressionError("verification failed")
    os.unlink(path)
    _fsync_dir(os.path.dirname(path))
    return target


@contextlib.contextmanager
def _preserving_dir_mtime(directory):
    """Creating/removing files bumps the directory mtime, which would make an old evidence dir look new."""
    st = os.lstat(directory)
    try:
        yield
    finally:
        with contextlib.suppress(OSError):
            os.utime(directory, ns=(st.st_atime_ns, st.st_mtime_ns))


def _is_compression_candidate(entry, info, cfg, now):
    name = os.path.basename(info.path)
    if entry.kind == "file":
        if not TOP_LEVEL_COMPRESSIBLE.search(name):
            return False
    elif name.endswith(ALREADY_COMPRESSED_SUFFIXES):
        return False
    if _is_recent(info.mtime, now):
        return False
    return now - info.mtime > cfg.gzip_after_seconds or info.size > cfg.max_file_bytes


def _compression_candidates(entries, cfg, now):
    return [
        (entry, info)
        for entry in entries
        for info in entry.files
        if _is_compression_candidate(entry, info, cfg, now)
    ]


# --- criteria and deletion --------------------------------------------------------------------


def default_free_space(root):
    """(free_bytes, total_bytes) of the filesystem holding root, or the test override in the env."""
    usage = shutil.disk_usage(root)
    override = os.environ.get("LOG_RETENTION_FREE_BYTES_FILE")
    if override:
        with open(override) as handle:
            return int(handle.read().strip()), usage.total
    return usage.free, usage.total


def _compress_one(root_real, path, compress):
    parent = os.path.dirname(path)
    if parent == root_real:
        return compress(path)
    with _preserving_dir_mtime(parent):
        return compress(path)


def open_file_identities():
    """Return a complete open-file snapshot, or None when visibility is incomplete.

    An app user may be unable to inspect other users' descriptors. Preservation
    wins in that case; the root-owned common service provides normal archival.
    No process arguments, environment or file contents are read.
    """
    identities = set()
    try:
        with os.scandir("/proc") as processes:
            process_paths = [entry.path for entry in processes if entry.name.isdecimal()]
        for process in process_paths:
            try:
                with os.scandir(os.path.join(process, "fd")) as descriptors:
                    descriptor_paths = [entry.path for entry in descriptors]
            except FileNotFoundError:
                continue
            for descriptor in descriptor_paths:
                try:
                    info = os.stat(descriptor)
                except FileNotFoundError:
                    continue
                if stat.S_ISREG(info.st_mode):
                    identities.add((info.st_dev, info.st_ino))
    except OSError:
        return None
    return identities


def _compress_pass(root_real, entries, cfg, now, dry_run, compress, actions, open_inodes):
    """Gzip what is old or oversized (or just report it on a dry run); True when any file changed."""
    if open_inodes is None:
        actions.append(Action("kept", root_real, protected="skipped_open_state_unknown"))
        return False
    compressed_any = False
    for _entry, info in _compression_candidates(entries, cfg, now):
        try:
            info_stat = os.stat(info.path, follow_symlinks=False)
        except OSError:
            actions.append(Action("kept", info.path, protected="skipped_open_state_unknown"))
            continue
        if (info_stat.st_dev, info_stat.st_ino) in open_inodes:
            actions.append(Action("kept", info.path, protected="open_writer"))
            continue
        if dry_run:
            actions.append(Action("compressed", info.path, dry_run=True))
            continue
        try:
            _compress_one(root_real, info.path, compress)
        except Exception as exc:  # noqa: BLE001 - the original is intact on any failure; report and carry on
            actions.append(Action("compress-failed", info.path, detail=type(exc).__name__))
        else:
            actions.append(Action("compressed", info.path))
            compressed_any = True
    return compressed_any


def _run(root, cfg, free_fn, now, dry_run, compress):
    root_real = validate_root(root)
    now = time.time() if now is None else now
    entries = scan_root(root_real, now, cfg)
    actions = []

    if _compress_pass(root_real, entries, cfg, now, dry_run, compress, actions, open_file_identities()):
        entries = scan_root(root_real, now, cfg)

    # Legacy thresholds are diagnostic compatibility only. The shared service
    # requires both substantial volume and a long minimum age before pruning.
    free, total = free_fn(root_real)
    return Report(
        root=root_real,
        dry_run=dry_run,
        actions=actions,
        initial_violations=[],
        violations=[],
        free_bytes=free,
        total_bytes=total,
        managed_bytes=sum(e.size for e in entries),
        managed_entries=len(entries),
    )


def plan(root, cfg=None, free_fn=default_free_space, now=None):
    """Simulate archival compression without changing files."""
    return _run(root, cfg or Config(), free_fn, now, True, None)


def apply(root, cfg=None, free_fn=default_free_space, now=None, compress=gzip_in_place):
    """Compress eligible rotations; archive deletion belongs to the shared service."""
    return _run(root, cfg or Config(), free_fn, now, False, compress)


class _Parser(argparse.ArgumentParser):
    def error(self, message):
        # argparse's default status 2 would read as "limits violated"; usage errors get their own code.
        self.print_usage(sys.stderr)
        self.exit(64, f"{self.prog}: error: {message}\n")


def _non_negative_float(text):
    value = float(text)
    if value < 0:
        raise argparse.ArgumentTypeError("must be >= 0")
    return value


def _non_negative_int(text):
    value = int(text)
    if value < 0:
        raise argparse.ArgumentTypeError("must be >= 0")
    return value


def build_parser():
    parser = _Parser(
        description="Legacy archive-only compatibility; deletion is owned by bot-log-retention.timer."
    )
    parser.add_argument("--root", required=True, help="logs directory to manage")
    parser.add_argument("--max-dir-mb", type=_non_negative_float, default=1024)
    parser.add_argument("--max-file-mb", type=_non_negative_float, default=200)
    parser.add_argument("--max-files", type=_non_negative_int, default=400)
    parser.add_argument("--min-free-mb", type=_non_negative_float, default=2048)
    parser.add_argument("--min-free-percent", type=_non_negative_float, default=5)
    parser.add_argument("--gzip-after-days", type=_non_negative_float, default=1)
    parser.add_argument(
        "--alert",
        action="store_true",
        help="deprecated compatibility flag; no message is sent",
    )
    parser.add_argument("--env-file", default=None, help="deprecated; credentials are never read")
    parser.add_argument(
        "--state-file",
        default=None,
        help="deprecated; no alert state is read or written",
    )
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--json", action="store_true")
    parser.add_argument(
        "--only-glob",
        action="append",
        default=[],
        metavar="PATTERN",
        help=(
            "repeatable; manage ONLY top-level files whose basename matches a pattern (fnmatch), replacing "
            "the default file patterns. release-*/failed-* dirs are then unmanaged unless they match a "
            "pattern or --manage-evidence-dirs is given"
        ),
    )
    parser.add_argument(
        "--manage-evidence-dirs",
        action="store_true",
        help="with --only-glob: also manage release-*/failed-* dirs (they are always managed without --only-glob)",
    )
    return parser


def config_from_args(args):
    return Config(
        max_dir_bytes=int(args.max_dir_mb * MB),
        max_file_bytes=int(args.max_file_mb * MB),
        max_files=args.max_files,
        min_free_bytes=int(args.min_free_mb * MB),
        min_free_percent=float(args.min_free_percent),
        gzip_after_seconds=args.gzip_after_days * DAY,
        only_globs=tuple(args.only_glob),
        manage_evidence_dirs=args.manage_evidence_dirs,
    )


def shared_policy_installed():
    """A valid installed marker is enough: this app never executes the root service."""
    config = os.environ.get("BOT_LOG_RETENTION_CONFIG", "/etc/bot-log-retention.json")
    executable = os.environ.get("BOT_LOG_RETENTION_BIN", "/usr/local/sbin/bot-log-retention")
    timer = os.environ.get("BOT_LOG_RETENTION_TIMER", "/etc/systemd/system/bot-log-retention.timer")
    if not os.path.isfile(timer) or not os.path.isfile(executable) or not os.access(executable, os.X_OK):
        return False
    try:
        with open(config, encoding="utf-8") as stream:
            marker = json.load(stream)
            return isinstance(marker, dict) and marker.get("version") == 1 and marker.get("managed_by") == "bot-log-retention"
    except (OSError, ValueError):
        return False


def main(argv=None, *, free_fn=None, sender=None, now=None, out=None, err=None):
    out = sys.stdout if out is None else out
    err = sys.stderr if err is None else err
    arguments = sys.argv[1:] if argv is None else argv
    if shared_policy_installed():
        message = {"event": "logging.retention_managed", "policy": "shared", "owner": "bot-log-retention.timer", "deleted": 0}
        print(json.dumps(message) if "--json" in arguments else "MANAGED_BY bot-log-retention.timer deleted=0", file=out)
        return 0
    args = build_parser().parse_args(arguments)
    cfg = config_from_args(args)
    free_fn = free_fn or default_free_space
    now = time.time() if now is None else now
    try:
        root_real = validate_root(args.root)
    except RootRefused as exc:
        print(f"REFUSED {exc}", file=err)
        return 3

    run = plan if args.dry_run else apply
    report = run(root_real, cfg, free_fn=free_fn, now=now)

    if args.json:
        print(json.dumps({**report.to_dict(), "policy": "archive-only"}, indent=2), file=out)
    else:
        print("POLICY archive-only; archive deletion is owned by bot-log-retention.timer", file=out)
        for line in report.lines():
            print(line, file=out)
    return report.exit_code


class _LoggedStream:
    def __init__(self, output, log):
        self.output = output
        self.log = log

    def write(self, text):
        self.log.write(text)
        self.log.flush()
        return self.output.write(text)

    def flush(self):
        self.output.flush()
        self.log.flush()


def cli():
    # Keep stdout machine-readable, and always retain private per-run diagnostics.
    directory = tempfile.mkdtemp(prefix="esb-log-retention-", dir="/tmp")
    os.chmod(directory, 0o700)
    path = os.path.join(directory, "run.log")
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    status = 1
    with os.fdopen(fd, "w", encoding="utf-8") as log:
        stdout, stderr = _LoggedStream(sys.stdout, log), _LoggedStream(sys.stderr, log)
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            print(f"{time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())} LOG_PATH={path} stage=start", file=stderr)
            try:
                status = main()
            except SystemExit as exc:
                status = exc.code if isinstance(exc.code, int) else 1
            except KeyboardInterrupt:
                status = 130
            except Exception as exc:
                frames = [{"file": os.path.basename(frame.filename), "line": frame.lineno, "function": frame.name}
                          for frame in traceback.extract_tb(exc.__traceback__)]
                print(json.dumps({"event": "logging.archival_failed", "error_type": type(exc).__name__, "frames": frames}), file=stderr)
            finally:
                print(f"{time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())} LOG_PATH={path} stage=complete exit={status}", file=stderr)
    return status


if __name__ == "__main__":
    sys.exit(cli())
