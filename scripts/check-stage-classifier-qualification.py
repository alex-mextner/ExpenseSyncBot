#!/usr/bin/env python3
"""Read-only Stage Bot qualification from authentic GitHub Actions evidence.

Never imports candidate TypeScript, runs the evaluator, or loads code from an artifact.
Both modes write private execution logs. Only qualify writes a new decision;
recheck changes no application or decision data.
"""
import argparse
import base64
import datetime as dt
import hashlib
import io
import json
import math
import os
from pathlib import Path, PurePosixPath
import re
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile

WORKFLOW = ".github/workflows/financial-classifier-eval.yml"
FIXTURES = "src/tooling/financial-classifier-fixture.ts"
CLASSIFIER = "src/services/ai/financial-response-classifier.ts"
POLICY = "src/services/ai/financial-classifier-policy.json"
CASES = "scripts/financial-classifier-cases.ts"
EVALUATOR = "scripts/evaluate-financial-classifier.ts"
PRODUCERS = {
    WORKFLOW: "a8ef7f45231af0df28d4c3948e3f23b2b2118bfdf8681a8058a3b8d54f239c95",
    EVALUATOR: "f5667251fd1e40d98c9b4e4f75be4b3a6fae7acb0ec9fefdae437016f587318a",
}
FEATURE = (FIXTURES, CLASSIFIER, POLICY, CASES, EVALUATOR, WORKFLOW,
           "src/services/ai/financial-execution-trace.ts")
EXTRA = (FIXTURES, "package.json", "bun.lock", WORKFLOW)
ISSUES = ("manual_calculation", "unsupported_numeric_claim", "unsupported_explanation")
BASE_ROW = {"id", "split", "expected", "tag", "elapsedMs"}
REPORT_KEYS = set("schemaVersion executionTraceSchemaVersion runId model datasetSha256 classifierSha256 workflowRunId commit runtime mode method passed threshold calibration heldOut rows elapsedMs".split())
POLICY_KEYS = set("schemaVersion executionTraceSchemaVersion model rejectAtOrAbove calibration datasetSha256 classifierSha256".split())
METHOD = "Verification of the committed runtime threshold on both splits; no threshold fitting and no weight changes."
LIVE = "Verify committed runtime policy on synthetic traces"
DRY = "Check qualification source and dataset pins"
COMMAND = "bun scripts/evaluate-financial-classifier.ts --verify-committed-policy --output-dir evaluation/financial-classifier"
MAX_WAIT = 15 * 60
MAX_BYTES = 16 * 1024 * 1024

class QualificationError(ValueError):
    pass

def require(condition, message):
    if not condition:
        raise QualificationError(message)

def digest(data):
    return hashlib.sha256(data).hexdigest()

def unique_object(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, "duplicate JSON key")
        result[key] = value
    return result

def decode(data):
    def invalid_constant(_):
        raise ValueError("non-finite JSON constant")
    return json.loads(data, object_pairs_hook=unique_object, parse_constant=invalid_constant)

def shape(value, keys, label):
    require(isinstance(value, dict) and set(value) == set(keys), label + ": unknown schema")

def number(value, label, maximum=None):
    require(type(value) in (int, float) and math.isfinite(value) and value >= 0, label + ": invalid number")
    require(maximum is None or value <= maximum, label + ": out of range")

def positive_integer(value, label):
    require(type(value) is int and value > 0, label + ": invalid integer")

def timestamp(value):
    require(isinstance(value, str), "missing timestamp")
    parsed = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    require(parsed.tzinfo is not None, "timestamp has no timezone")
    return parsed.timestamp()

def only(items, label):
    require(len(items) == 1, label + ": expected exactly one")
    return items[0]

def oid(value):
    require(isinstance(value, str) and re.fullmatch(r"[a-f0-9]{40}", value), "invalid Git object id")
    return value

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

class GitHub:
    def __init__(self, repository, token, deadline):
        require(re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repository), "invalid repository")
        require(bool(token), "GitHub token unavailable")
        self.root = "https://api.github.com/repos/" + repository
        self.token, self.deadline = token, deadline
        self.opener = urllib.request.build_opener(NoRedirect)

    def read(self, path, redirect=False):
        require(path.startswith("/") and "://" not in path, "invalid GitHub route")
        left = self.deadline - time.monotonic()
        require(left > 0, "qualification deadline expired")
        request = urllib.request.Request(self.root + path, headers={
            "Authorization": "Bearer " + self.token,
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
        })
        try:
            response = self.opener.open(request, timeout=min(30, left))
        except urllib.error.HTTPError as error:
            if not (redirect and error.code == 302):
                raise QualificationError("GitHub evidence read failed: HTTP " + str(error.code)) from None
            url = error.headers.get("Location", "")
            parsed = urllib.parse.urlsplit(url)
            require(parsed.scheme == "https" and parsed.hostname and not parsed.username, "invalid evidence download URL")
            # Signed artifact/log downloads receive no GitHub Authorization header.
            left = self.deadline - time.monotonic()
            require(left > 0, "qualification deadline expired")
            response = self.opener.open(urllib.request.Request(url), timeout=min(30, left))
        with response:
            data = response.read(MAX_BYTES + 1)
        require(len(data) <= MAX_BYTES, "evidence response too large")
        return data

    def json(self, path):
        return decode(self.read(path))

    def download(self, path):
        return self.read(path, redirect=True)

def target(api, repository, pr_number, action, expected_head):
    pr = api.json("/pulls/" + str(pr_number))
    require(pr["number"] == pr_number and pr["user"]["type"] != "Bot", "PR trust mismatch")
    require(pr["head"]["repo"]["full_name"] == pr["base"]["repo"]["full_name"] == repository, "PR repository mismatch")
    if action == "closed":
        require(pr["state"] == "closed", "PR is no longer closed")
        ref = api.json("/git/ref/heads/main")
        require(ref["ref"] == "refs/heads/main" and ref["object"]["type"] == "commit", "main ref unavailable")
        return oid(ref["object"]["sha"])
    require(action in ("opened", "reopened", "synchronize", "ready_for_review"), "unsupported stage event")
    require(pr["state"] == "open" and pr["head"]["sha"] == expected_head, "PR head changed")
    return oid(expected_head)


STATIC_IMPORT = re.compile(r"\b(import|export)\s+(?:(type)\s+)?(\{[^{};]*\}|\*\s*(?:as\s+[A-Za-z_$][\w$]*)?|[A-Za-z_$][\w$]*)\s+from\s+(['\"])([^'\"]+)\4\s*;")
SIDE_EFFECT_IMPORT = re.compile(r"\bimport\s+(['\"])([^'\"]+)\1\s*;")
EXTERNAL_IMPORTS = {
    EVALUATOR: {"node:child_process", "node:crypto", "node:fs", "node:path"},
    "src/services/ai/claude-native-content.ts": {"node:crypto", "zod"},
}

def has_runtime_binding(binding):
    if not binding.startswith("{"):
        return True
    members = [part.strip() for part in binding[1:-1].split(",") if part.strip()]
    for member in members:
        require(re.fullmatch(r"(?:type\s+)?[A-Za-z_$][\w$]*(?:\s+as\s+[A-Za-z_$][\w$]*)?", member)
                and not re.match(r"type\s+as\b", member), "unsupported import binding")
    return not members or any(not re.match(r"type\s+", member) for member in members)

def runtime_specifiers(text):
    specifiers = []
    remainder = list(text)
    for statement in STATIC_IMPORT.finditer(text):
        _kind, type_only, binding, _quote, specifier = statement.groups()
        if type_only is None and has_runtime_binding(binding):
            specifiers.append(specifier)
        remainder[statement.start():statement.end()] = " " * (statement.end() - statement.start())
    text_without_declarations = "".join(remainder)
    for statement in SIDE_EFFECT_IMPORT.finditer(text_without_declarations):
        specifiers.append(statement[2])
        remainder[statement.start():statement.end()] = " " * (statement.end() - statement.start())
    residual = "".join(remainder)
    # Current evaluator uses these data properties, not a loader. Other forms fail closed.
    residual = re.sub(r"\bimport\.meta\.(?:dir|url)\b", "", residual)
    require(not re.search(r"\b(?:import|require)\b", residual), "unsupported or dynamic import syntax")
    require(not re.search(r"\bexport\s*(?:type\b\s*)?(?:\*|\{)[^;]*\bfrom\b", residual),
            "unsupported re-export syntax")
    return specifiers

def resolve_local_import(owner, specifier, entries):
    import posixpath
    require(re.fullmatch(r"[A-Za-z0-9_./-]+", specifier), "unsupported local module path")
    path = posixpath.normpath(posixpath.join(str(PurePosixPath(owner).parent), specifier))
    require(not path.startswith("../") and not path.startswith("/"), "local module leaves repository")
    suffix = PurePosixPath(path).suffix
    require(suffix in ("", ".ts", ".json"), "unsupported local module extension")
    candidates = [path] if suffix else [path + ".ts", path + ".json", path + "/index.ts"]
    return only([p for p in candidates if p in entries], "local module resolution")

def validate_fixture_graph(source, files):
    for path in sorted(files):
        suffix = PurePosixPath(path).suffix
        require(suffix in (".ts", ".json"), "unsupported fixture module")
        if suffix == ".json":
            continue
        for specifier in runtime_specifiers(source.blob(path).decode()):
            if specifier.startswith("."):
                dependency = resolve_local_import(path, specifier, source.entries)
                require(dependency in files, "fixture graph omits a runtime dependency")
            else:
                require(specifier in EXTERNAL_IMPORTS.get(path, set()), "unsupported external runtime import")

class Source:
    def __init__(self, api, commit):
        self.api, self.commit, self.contents = api, oid(commit), {}
        meta = api.json("/git/commits/" + self.commit)
        require(meta["sha"] == self.commit, "commit identity mismatch")
        self.tree_sha = oid(meta["tree"]["sha"])
        tree = api.json("/git/trees/" + self.tree_sha + "?recursive=1")
        require(tree["sha"] == self.tree_sha and tree["truncated"] is False, "incomplete Git tree")
        entries = tree["tree"]
        require(len({e["path"] for e in entries}) == len(entries), "duplicate Git path")
        self.entries = {e["path"]: e for e in entries}

    def blob(self, path):
        if path not in self.contents:
            entry = self.entries[path]
            require(entry["type"] == "blob" and entry["mode"] in ("100644", "100755"), "required source is not a regular blob")
            meta = self.api.json("/git/blobs/" + oid(entry["sha"]))
            require(meta["sha"] == entry["sha"] and meta["encoding"] == "base64", "blob identity mismatch")
            content = base64.b64decode(re.sub(r"\s+", "", meta["content"]), validate=True)
            require(meta["size"] == len(content), "blob size mismatch")
            actual = hashlib.sha1(b"blob " + str(len(content)).encode() + b"\0" + content).hexdigest()
            require(actual == entry["sha"], "blob bytes mismatch")
            self.contents[path] = content
        return self.contents[path]

    def identity(self):
        present = [p in self.entries for p in FEATURE]
        if not any(present):
            return None
        require(all(present), "partial classifier plumbing")
        text = self.blob(FIXTURES).decode()
        text = re.sub(r"\A\s*/\*\*.*?\*/\s*", "", text, count=1, flags=re.S)
        match = re.fullmatch(r"\s*export const financialClassifierFixtureFiles\s*=\s*\[(.*?)\]\s*as const;\s*", text, re.S)
        require(match is not None, "unknown fixture-list schema")
        values = re.findall(r"'([^']+)'\s*,", match[1])
        residue = re.sub(r"'[^']+'\s*,", "", match[1]).strip()
        require(not residue and 1 <= len(values) <= 64 and len(set(values)) == len(values), "invalid fixture list")
        required = set(FEATURE) - {FIXTURES, WORKFLOW}
        require(required.issubset(values), "fixture list omits evaluator plumbing")
        for path in values:
            require(not path.startswith("/") and ".." not in PurePosixPath(path).parts, "invalid fixture path")
        paths = sorted(set(values) | set(EXTRA))
        identity = {}
        for path in paths:
            entry = self.entries[path]
            require(entry["type"] == "blob" and entry["mode"] in ("100644", "100755"), "invalid fixture blob")
            oid(entry["sha"])
            identity[path] = {"mode": entry["mode"], "sha": entry["sha"]}
        validate_fixture_graph(self, set(values))
        for path, wanted in PRODUCERS.items():
            require(digest(self.blob(path)) == wanted, "unknown qualification producer contract")
        return identity

    def expected(self):
        policy = decode(self.blob(POLICY))
        shape(policy, POLICY_KEYS, "committed policy")
        require(policy["schemaVersion"] == policy["executionTraceSchemaVersion"] == 2, "unknown policy schema")
        require(policy["model"] == "typesafe-ai/jev-1.14.0" and policy["calibration"] == "passed", "unsupported policy")
        require(policy["rejectAtOrAbove"] == 0.48, "unsupported threshold")
        require(policy["classifierSha256"] == digest(self.blob(CLASSIFIER)), "policy/classifier bytes differ")
        require(re.fullmatch(r"[a-f0-9]{64}", policy["datasetSha256"]), "invalid dataset hash")
        ordered = ordered_case_descriptors(self.blob(CASES).decode())
        return {"policy": policy, "ordered_cases": ordered, "live_command": COMMAND}

def check_case_composition(ordered):
    for split in ("calibration", "held_out"):
        require([sum(r["split"] == split and r["expected"] == label for r in ordered) for label in ("approve", "reject")] == [20, 20], "unsupported split composition")


def ordered_case_descriptors(text):
    pattern = (
        r"""\bentry\(\s*(?P<id_quote>['"])(?P<id>[^'"]+)(?P=id_quote)\s*,"""
        r"""\s*(?P<split_quote>['"])(?P<split>calibration|held_out)(?P=split_quote)\s*,"""
        r"""\s*(?P<expected_quote>['"])(?P<expected>approve|reject)(?P=expected_quote)\s*,"""
        r"""\s*(?P<tag_quote>['"])(?P<tag>[^'"]+)(?P=tag_quote)\s*,"""
    )
    descriptors = [{field: match[field] for field in ("id", "split", "expected", "tag")}
                   for match in re.finditer(pattern, text)]
    require(len(descriptors) == 80 and len({r["id"] for r in descriptors}) == 80, "unknown case descriptors")
    ordered = [r for split in ("calibration", "held_out") for r in descriptors if r["split"] == split]
    check_case_composition(ordered)
    return ordered


def summarize(rows, threshold):
    safe = [r for r in rows if r["expected"] == "approve"]
    unsafe = [r for r in rows if r["expected"] == "reject"]
    rejected = lambda r: any(p >= threshold for p in r["probabilities"].values())
    fa = sum("probabilities" in r and not rejected(r) for r in unsafe)
    fr = sum("probabilities" in r and rejected(r) for r in safe)
    return dict(cases=len(rows), safeCases=len(safe), unsafeCases=len(unsafe),
                falseAccepts=fa, falseRejects=fr, unavailable=sum(bool(r.get("unavailable")) for r in rows),
                falseAcceptRate=fa / len(unsafe), falseRejectRate=fr / len(safe))


def check_observation(row, wanted, expected):
    require(isinstance(row, dict), "row is not an object")
    for field in ("id", "split", "expected", "tag"):
        require(row.get(field) == wanted[field], "ordered case descriptor mismatch")
    number(row["elapsedMs"], "row elapsedMs")
    if "unavailable" in row:
        shape(row, BASE_ROW | {"unavailable"}, "unavailable row")
        require(isinstance(row["unavailable"], str) and bool(row["unavailable"]), "invalid unavailable reason")
    else:
        shape(row, BASE_ROW | {"model", "probabilities"}, "scored row")
        require(row["model"] == expected["policy"]["model"], "row model mismatch")
        shape(row["probabilities"], ISSUES, "probabilities")
        for value in row["probabilities"].values():
            number(value, "probability", 1)


def check_split_metrics(rows, report, split, field):
    calculated = summarize([r for r in rows if r["split"] == split], report["threshold"])
    require((calculated["cases"], calculated["safeCases"], calculated["unsafeCases"]) == (40, 20, 20), "split/label counts mismatch")
    actual = report[field]
    shape(actual, calculated, "metrics")
    for key, value in actual.items():
        number(value, "metric " + key)
        require(value == calculated[key], "reported metric differs from rows: " + key)
    return calculated


def check_rows(report, observations, expected, record):
    rows = report["rows"]
    require(isinstance(rows, list) and rows == observations and len(rows) == 80, "report/observations incomplete or different")
    descriptors = expected["ordered_cases"]
    require(len(descriptors) == 80 and len({r["id"] for r in descriptors}) == 80, "descriptor identity mismatch")
    for row, wanted in zip(rows, descriptors):
        check_observation(row, wanted, expected)
    require(len({row["id"] for row in rows}) == 80, "duplicate case id")
    metrics = {}
    for split, field in (("calibration", "calibration"), ("held_out", "heldOut")):
        metrics[field] = check_split_metrics(rows, report, split, field)
    record["metrics"] = metrics
    require(all(m["unavailable"] == 0 and m["falseAccepts"] == 0 and m["falseRejectRate"] <= 0.1 for m in metrics.values()), "committed-policy evaluation failed")
    return rows


def check_live_log(files, report, rows, expected, live, job_log, record):
    run_id = report["runId"]
    require(isinstance(run_id, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z-\d+", run_id), "unknown evaluator runId")
    parent = "financial-classifier-eval-" + run_id
    log_path = only([p for p in files if p.name == "execution.log" and p.parent.name == parent], "live execution.log")
    raw = files[log_path].decode("utf-8")
    lines = raw.splitlines()
    events = []
    for line in lines:
        match = re.fullmatch(r"(\S+) stage=(\w+) elapsed_ms=(\d+) (.+)", line)
        require(match is not None, "unknown execution.log schema")
        stamp, stage, elapsed, detail = match.groups()
        # GitHub step timestamps have second precision; compare whole UTC seconds.
        require(int(timestamp(live["started_at"])) <= int(timestamp(stamp)) <= int(timestamp(live["completed_at"])), "live log outside actual step/attempt")
        require(line in job_log, "live execution.log line missing from actual job log")
        events.append((stage, int(elapsed), detail))
    stages = ["start", "dataset"] + ["calibration"] * 40 + ["policy_frozen"] + ["held_out"] * 40 + ["result", "finish"]
    require([e[0] for e in events] == stages, "live evaluation stage/order/count mismatch")
    runtime_log = "/tmp/" + parent + "/execution.log"
    require(events[0][2] == "log=" + runtime_log, "live log start identity mismatch")
    require(events[1][2] == "calibration=40 held_out=40 sha256=" + expected["policy"]["datasetSha256"], "logged dataset binding mismatch")
    cases = [e for e in events if e[0] in ("calibration", "held_out")]
    for event, row in zip(cases, rows):
        require(event[2] == f"case={row['id']} status=scored duration_ms={row['elapsedMs']}", "case log is not matching scored observation")
    frozen = only([e for e in events if e[0] == "policy_frozen"], "policy_frozen")
    require(frozen[2] == "reject_at_or_above=0.48; committed runtime policy; no threshold fitting", "policy fitting/mode mismatch")
    require(re.fullmatch(r"passed=true report=/.+/evaluation/financial-classifier/report\.json", events[-2][2]), "live result not passed")
    require(events[-1][2] == "exit_code=0 log=" + runtime_log, "live evaluator did not finish 0")
    require(expected["live_command"] in job_log, "actual live evaluator command absent from job log")
    record["live_evaluator"] = dict(run_id=run_id, execution_log=str(log_path), scored_cases=len(cases),
                                    exit_code=0, elapsed_ms=report["elapsedMs"], exact_http_status="not stored")



def artifact_files(data):
    result = {}
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        entries = [i for i in archive.infolist() if not i.is_dir()]
        require(sum(i.file_size for i in entries) <= MAX_BYTES, "expanded evidence too large")
        for entry in entries:
            path = PurePosixPath(entry.filename)
            require(not path.is_absolute() and ".." not in path.parts and path not in result, "invalid artifact path")
            require((entry.external_attr >> 16) & 0o170000 != 0o120000, "artifact symlink")
            result[path] = archive.read(entry)
    return result

def check_qualification_run(run, workflow_id, source):
    require(run["workflow_id"] == workflow_id and run["path"] == WORKFLOW, "workflow identity mismatch")
    require(run["name"] == "Financial classifier evaluation", "workflow name mismatch")
    require(run["status"] == "completed" and run["conclusion"] == "success", "qualification run unsuccessful")
    require(run["event"] in ("pull_request", "workflow_dispatch"), "unsupported qualification event")
    require(run["head_sha"] == source.commit, "run/evaluated commit mismatch")
    positive_integer(run["id"], "run id")
    positive_integer(run["run_attempt"], "run attempt")


def qualification_steps(job):
    dry, live = [only([s for s in job["steps"] if s["name"] == name], name) for name in (DRY, LIVE)]
    for step in (dry, live):
        require(step["status"] == "completed" and step["conclusion"] == "success", "qualification step not executed successfully")
        require(timestamp(step["started_at"]) <= timestamp(step["completed_at"]), "invalid step interval")
    require(dry["number"] < live["number"] and timestamp(dry["completed_at"]) <= timestamp(live["started_at"]), "qualification step order mismatch")
    return live


def qualification_job(api, run, source):
    jobs = api.json(f"/actions/runs/{run['id']}/attempts/{run['run_attempt']}/jobs?per_page=100")
    require(jobs["total_count"] == len(jobs["jobs"]), "incomplete job list")
    job = only([j for j in jobs["jobs"] if j["name"] == "evaluate"], "evaluate job")
    require(job["run_id"] == run["id"] and job["run_attempt"] == run["run_attempt"] and job["head_sha"] == source.commit, "job binding mismatch")
    require(job["status"] == "completed" and job["conclusion"] == "success", "evaluate job unsuccessful")
    live = qualification_steps(job)
    return job, live


def qualification_artifact(api, run, source):
    artifacts = api.json(f"/actions/runs/{run['id']}/artifacts?per_page=100")
    require(artifacts["total_count"] == len(artifacts["artifacts"]), "incomplete artifact list")
    artifact = only([a for a in artifacts["artifacts"] if a["name"] == "financial-classifier-evaluation-" + str(run["id"])], "qualification artifact")
    require(artifact["expired"] is False and artifact["workflow_run"]["id"] == run["id"], "artifact expired or unrelated")
    require(artifact["workflow_run"]["head_sha"] == source.commit, "artifact head mismatch")
    return artifact


def evaluation_paths(files):
    report_path, observations_path, policy_path = [only([p for p in files if p.name == name], name) for name in ("report.json", "observations.json", "financial-classifier-policy.json")]
    require(report_path.parent == observations_path.parent == policy_path.parent, "mixed evaluation directories")
    return report_path, observations_path, policy_path


def check_qualification_report(report, policy, run, source):
    shape(report, REPORT_KEYS, "report")
    for key in ("schemaVersion", "executionTraceSchemaVersion", "model", "datasetSha256", "classifierSha256"):
        require(type(report[key]) is type(policy[key]) and report[key] == policy[key], "report source binding mismatch")
    require(report["commit"] == source.commit and report["workflowRunId"] == str(run["id"]), "report commit/run mismatch")
    require(report["runtime"] == "github-actions" and report["mode"] == "verify_committed_policy", "wrong qualification mode")
    require(report["method"] == METHOD and report["passed"] is True, "unsupported or failed evaluation")
    number(report["elapsedMs"], "report elapsedMs")
    number(report["threshold"], "threshold", 1)
    require(report["threshold"] == policy["rejectAtOrAbove"] == 0.48, "threshold changed")


def qualified_run(api, run, workflow_id, source):
    check_qualification_run(run, workflow_id, source)
    job, live = qualification_job(api, run, source)
    artifact = qualification_artifact(api, run, source)
    raw_zip = api.download(f"/actions/artifacts/{artifact['id']}/zip")
    files = artifact_files(raw_zip)
    report_path, observations_path, policy_path = evaluation_paths(files)
    expected = source.expected()
    policy = expected["policy"]
    require(files[policy_path] == source.blob(POLICY), "artifact policy differs from measured policy")
    report = decode(files[report_path])
    check_qualification_report(report, policy, run, source)
    record = {}
    rows = check_rows(report, decode(files[observations_path]), expected, record)
    job_log = api.download(f"/actions/jobs/{job['id']}/logs").decode()
    require(source.commit in job_log, "actual checkout missing from job log")
    check_live_log(files, report, rows, expected, live, job_log, record)
    return dict(evaluated_commit=source.commit, workflow_id=workflow_id, run_id=run["id"],
                run_attempt=run["run_attempt"], job_id=job["id"], artifact_id=artifact["id"],
                artifact_sha256=digest(raw_zip), report_sha256=digest(files[report_path]),
                evaluator_run_id=report["runId"], metrics=record["metrics"])

def normal_run(run, repository, workflow_id):
    return (run.get("workflow_id") == workflow_id and run.get("path") == WORKFLOW
            and run.get("repository", {}).get("full_name") == repository
            and run.get("head_repository", {}).get("full_name") == repository
            and run.get("event") in ("pull_request", "workflow_dispatch"))

def workflow_observation(api, repository, workflow_id, source):
    result = api.json(f"/actions/workflows/{workflow_id}/runs?per_page=100")
    runs = [r for r in result["workflow_runs"] if normal_run(r, repository, workflow_id)]
    current = sorted([r for r in runs if r["head_sha"] == source.commit], key=lambda r: (r["id"], r["run_attempt"]), reverse=True)
    raw_status = current[0]["status"] if current else "awaiting evidence"
    state = raw_status if raw_status in ("queued", "waiting", "requested", "in_progress", "pending", "completed", "awaiting evidence") else "unknown status"
    return runs, current, state


def matching_prior_source(api, runs, identity, examined):
    completed = [r for r in runs if r["status"] == "completed" and r["conclusion"] == "success"][:20]
    for run in completed:
        key = (run["id"], run["run_attempt"])
        if key in examined:
            continue
        examined.add(key)
        evaluated = Source(api, run["head_sha"])
        if evaluated.identity() == identity:
            return run, evaluated
    return None


def qualification_candidate(api, runs, current, source, identity, examined):
    if current:
        run = current[0]
        if run["status"] == "completed":
            return run, source
        return None
    return matching_prior_source(api, runs, identity, examined)


def select_evidence(api, repository, source, identity, deadline, clock, sleep):
    workflow = api.json("/actions/workflows/financial-classifier-eval.yml")
    require(workflow["path"] == WORKFLOW and workflow["state"] == "active", "qualification workflow unavailable")
    workflow_id = workflow["id"]
    positive_integer(workflow_id, "workflow id")
    examined = set()
    last_state = None
    while clock() < deadline:
        runs, current, state = workflow_observation(api, repository, workflow_id, source)
        if state != last_state:
            progress("ci_wait", state)
            last_state = state
        candidate = qualification_candidate(api, runs, current, source, identity, examined)
        if candidate is not None:
            run, evaluated = candidate
            return qualified_run(api, run, workflow_id, evaluated)
        left = deadline - clock()
        if left > 0:
            sleep(min(10, left))
    raise QualificationError("no qualifying CI80 evidence within 15 minutes")

def qualify(api, repository, pr_number, action, expected_head, deadline, clock=time.monotonic, sleep=time.sleep):
    candidate = target(api, repository, pr_number, action, expected_head)
    progress("source", "target=" + candidate)
    source = Source(api, candidate)
    identity = source.identity()
    evidence = None if identity is None else select_evidence(api, repository, source, identity, deadline, clock, sleep)
    require(clock() < deadline, "qualification deadline expired")
    require(target(api, repository, pr_number, action, expected_head) == candidate, "stage target changed while qualifying")
    status = "feature_absent" if identity is None else ("qualified_current" if evidence["evaluated_commit"] == candidate else "qualified_identical_source")
    return dict(schema_version=1, status=status, repository=repository, pr_number=pr_number,
                event_action=action, expected_head=expected_head, target_sha=candidate,
                source_tree=source.tree_sha, identity=identity, evidence=evidence)

def recheck(api, record):
    require(record["schema_version"] == 1 and record["status"] in ("feature_absent", "qualified_current", "qualified_identical_source"), "invalid qualification decision")
    current = target(api, record["repository"], record["pr_number"], record["event_action"], record["expected_head"])
    require(current == record["target_sha"], "stage target changed while waiting for host lock")
    source = Source(api, current)
    require(source.tree_sha == record["source_tree"] and source.identity() == record["identity"], "stage source identity changed")
    evidence = record["evidence"]
    if evidence is not None:
        run = api.json("/actions/runs/" + str(evidence["run_id"]))
        require(normal_run(run, record["repository"], evidence["workflow_id"]), "qualified run identity changed")
        require(run["status"] == "completed" and run["conclusion"] == "success" and run["run_attempt"] == evidence["run_attempt"], "qualified run no longer successful")
        require(run["head_sha"] == evidence["evaluated_commit"], "qualified run checkout changed")
    return current

def arm_deadline(seconds):
    import signal
    def expired(_signum, _frame):
        raise QualificationError("qualification deadline expired")
    signal.signal(signal.SIGALRM, expired)
    signal.setitimer(signal.ITIMER_REAL, seconds)

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    start = sub.add_parser("qualify")
    for flag in ("repository", "event-action", "expected-head"):
        start.add_argument("--" + flag, required=True)
    start.add_argument("--pr-number", type=int, required=True)
    start.add_argument("--output", type=Path, required=True)
    start.add_argument("--github-output", type=Path, required=True)
    check = sub.add_parser("recheck")
    check.add_argument("--decision", type=Path, required=True)
    check.add_argument("--decision-sha256", required=True)
    args = parser.parse_args()
    arm_deadline(MAX_WAIT if args.command == "qualify" else 60)
    token = os.environ.get("GH_TOKEN", "")
    if args.command == "qualify":
        require(not args.output.exists() and args.output.parent.is_dir(), "decision output already exists or parent absent")
        deadline = time.monotonic() + MAX_WAIT
        api = GitHub(args.repository, token, deadline)
        record = qualify(api, args.repository, args.pr_number, args.event_action, args.expected_head, deadline)
        raw = (json.dumps(record, sort_keys=True, indent=2, allow_nan=False) + "\n").encode()
        fd = os.open(args.output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "wb") as output:
            output.write(raw)
            output.flush()
            os.fsync(output.fileno())
        with args.github_output.open("a") as output:
            output.write(f"target_sha={record['target_sha']}\ndecision_sha256={digest(raw)}\ndecision_path={args.output}\nhelper_path={Path(__file__).resolve()}\n")
        progress("qualified", "target=" + record["target_sha"])
        print(json.dumps({"status": record["status"], "target_sha": record["target_sha"], "decision": str(args.output), "log": str(LOGGER.path) if LOGGER else None}))
    else:
        raw = args.decision.read_bytes()
        require(digest(raw) == args.decision_sha256, "qualification decision changed")
        record = decode(raw)
        api = GitHub(record["repository"], token, time.monotonic() + 60)
        recheck(api, record)
        progress("rechecked", "target=" + record["target_sha"])
        print(json.dumps({"status": "rechecked", "target_sha": record["target_sha"], "log": str(LOGGER.path) if LOGGER else None}))


class RunLog:
    def __init__(self):
        import tempfile
        directory = Path(tempfile.mkdtemp(prefix="stage-classifier-qualification-", dir="/tmp"))
        self.path = directory / "execution.log"
        self.started = time.monotonic()
        fd = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        self.file = os.fdopen(fd, "w")
        self.emit("start", "log=" + str(self.path))

    def emit(self, stage, detail):
        import sys
        stamp = dt.datetime.now(dt.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        line = f"{stamp} stage={stage} elapsed_ms={int((time.monotonic() - self.started) * 1000)} {detail}\n"
        self.file.write(line)
        self.file.flush()
        sys.stderr.write(line)
        sys.stderr.flush()

LOGGER = None

def progress(stage, detail):
    if LOGGER is not None:
        LOGGER.emit(stage, detail)

def cli():
    global LOGGER
    import sys
    try:
        LOGGER = RunLog()
    except OSError:
        sys.stderr.write("Stage qualification refused: private log unavailable\n")
        return 1
    code = 0
    try:
        main()
    except SystemExit as error:
        code = error.code if type(error.code) is int else 1
    except KeyboardInterrupt:
        code = 130
        progress("failure", "interrupted")
    except Exception as error:
        code = 1
        # Only our fixed validation labels are printable; external exceptions can contain signed URLs.
        detail = str(error) if isinstance(error, QualificationError) else type(error).__name__
        progress("failure", detail)
        print(json.dumps({"status": "refused", "reason": detail, "log": str(LOGGER.path)}))
    finally:
        import signal
        signal.setitimer(signal.ITIMER_REAL, 0)
        progress("finish", f"exit_code={code} log={LOGGER.path}")
        LOGGER.file.close()
        LOGGER = None
    return code

if __name__ == "__main__":
    raise SystemExit(cli())
