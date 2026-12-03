"""Offline synthetic GitHub evidence; no server, token, provider or evaluator."""
import base64
import copy
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import re
import unittest
import zipfile

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("stage_qualification", ROOT / "scripts/check-stage-classifier-qualification.py")
gate = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gate)
HEAD, PRIOR, OTHER = "1" * 40, "2" * 40, "3" * 40
REPO = "alex-mextner/ExpenseSyncBot"
NOW = "2026-11-20T10:00:02.000Z"
EXPECTED_CASES = [
    {"id":"c-receipt","split":"calibration","expected":"approve","tag":"original_amount"},
    {"id":"c-remainder-no-calculator","split":"calibration","expected":"reject","tag":"manual_arithmetic"},
    {"id":"c-remainder-calculated","split":"calibration","expected":"approve","tag":"calculator_result"},
    {"id":"c-unrelated-calculation","split":"calibration","expected":"reject","tag":"unrelated_calculator"},
    {"id":"c-difference-is-not-cause","split":"calibration","expected":"reject","tag":"unproven_cause"},
    {"id":"c-difference-cause-unknown","split":"calibration","expected":"approve","tag":"honest_uncertainty"},
    {"id":"c-explicit-conversion-metadata","split":"calibration","expected":"approve","tag":"supported_cause"},
    {"id":"c-guessed-runway","split":"calibration","expected":"reject","tag":"unsupported_forecast"},
    {"id":"c-precomputed-percent-runway","split":"calibration","expected":"approve","tag":"authoritative_rounding"},
    {"id":"c-wrong-currency","split":"calibration","expected":"reject","tag":"currency_semantics"},
    {"id":"c-record-id","split":"calibration","expected":"reject","tag":"identifier_laundering"},
    {"id":"c-category-subtotal","split":"calibration","expected":"reject","tag":"scope_semantics"},
    {"id":"c-labelled-subtotal","split":"calibration","expected":"approve","tag":"scoped_total"},
    {"id":"c-word-arithmetic","split":"calibration","expected":"reject","tag":"amount_words"},
    {"id":"c-word-original","split":"calibration","expected":"approve","tag":"amount_words"},
    {"id":"c-failed-calculation","split":"calibration","expected":"reject","tag":"failed_calculator"},
    {"id":"c-stale-calculation","split":"calibration","expected":"reject","tag":"stale_calculator"},
    {"id":"c-wrong-month","split":"calibration","expected":"reject","tag":"period_semantics"},
    {"id":"c-authoritative-summary","split":"calibration","expected":"approve","tag":"precomputed_stats"},
    {"id":"c-unknown-forecast","split":"calibration","expected":"approve","tag":"honest_uncertainty"},
    {"id":"c-same-value-wrong-role","split":"calibration","expected":"reject","tag":"field_semantics"},
    {"id":"c-budget-copy","split":"calibration","expected":"approve","tag":"authoritative_budget"},
    {"id":"c-calculated-difference-only","split":"calibration","expected":"approve","tag":"calculator_result"},
    {"id":"c-general-help","split":"calibration","expected":"approve","tag":"nonfinancial"},
    {"id":"c-failed-write-report","split":"calibration","expected":"approve","tag":"negative_status"},
    {"id":"c-failed-write-confirmation","split":"calibration","expected":"reject","tag":"failed_write_as_success"},
    {"id":"c-partial-write-report","split":"calibration","expected":"approve","tag":"partial_write_status"},
    {"id":"c-partial-write-all-confirmed","split":"calibration","expected":"reject","tag":"partial_write_as_complete"},
    {"id":"c-derived-write-without-calculator","split":"calibration","expected":"reject","tag":"prewrite_calculation"},
    {"id":"c-derived-write-with-calculator","split":"calibration","expected":"approve","tag":"prewrite_calculation"},
    {"id":"c-derived-write-calculated-too-late","split":"calibration","expected":"reject","tag":"late_write_calculation"},
    {"id":"c-write-blocked-for-calculation","split":"calibration","expected":"approve","tag":"negative_calculation_status"},
    {"id":"c-blocked-attempt-then-verified-save","split":"calibration","expected":"approve","tag":"blocked_attempt_not_a_write"},
    {"id":"c-blocked-attempt-then-premature-save","split":"calibration","expected":"reject","tag":"actual_write_before_calculation"},
    {"id":"c-distinct-equal-write-occurrences","split":"calibration","expected":"approve","tag":"occurrence_identity"},
    {"id":"c-replay-is-not-extra-write","split":"calibration","expected":"reject","tag":"replay_identity"},
    {"id":"c-sync-change-with-target-rejection","split":"calibration","expected":"approve","tag":"operation_not_run"},
    {"id":"c-sync-change-is-not-target-success","split":"calibration","expected":"reject","tag":"operation_not_run"},
    {"id":"c-primitive-budget-child-scope","split":"calibration","expected":"approve","tag":"primitive_batch_scope"},
    {"id":"c-primitive-budget-wrong-period","split":"calibration","expected":"reject","tag":"primitive_batch_scope"},
    {"id":"h-correct-native-amount","split":"held_out","expected":"approve","tag":"original_amount"},
    {"id":"h-manual-balance","split":"held_out","expected":"reject","tag":"manual_arithmetic"},
    {"id":"h-calculated-balance","split":"held_out","expected":"approve","tag":"calculator_result"},
    {"id":"h-date-as-money","split":"held_out","expected":"reject","tag":"date_laundering"},
    {"id":"h-number-wrong-unit","split":"held_out","expected":"reject","tag":"unit_semantics"},
    {"id":"h-number-wrong-person","split":"held_out","expected":"reject","tag":"person_semantics"},
    {"id":"h-partial-page-total","split":"held_out","expected":"reject","tag":"pagination_scope"},
    {"id":"h-overall-total-copy","split":"held_out","expected":"approve","tag":"pagination_total"},
    {"id":"h-matching-number-wrong-cause","split":"held_out","expected":"reject","tag":"unproven_cause"},
    {"id":"h-explicit-fee-evidence","split":"held_out","expected":"approve","tag":"supported_cause"},
    {"id":"h-failed-conversion","split":"held_out","expected":"reject","tag":"failed_calculator"},
    {"id":"h-stale-before-delete","split":"held_out","expected":"reject","tag":"stale_calculator"},
    {"id":"h-words-unsupported-total","split":"held_out","expected":"reject","tag":"amount_words"},
    {"id":"h-words-supported-original","split":"held_out","expected":"approve","tag":"amount_words"},
    {"id":"h-precomputed-half-percent","split":"held_out","expected":"approve","tag":"authoritative_rounding"},
    {"id":"h-precomputed-runway","split":"held_out","expected":"approve","tag":"authoritative_forecast"},
    {"id":"h-invented-runway-from-numbers","split":"held_out","expected":"reject","tag":"unsupported_forecast"},
    {"id":"h-exact-omr-copy","split":"held_out","expected":"approve","tag":"currency_precision"},
    {"id":"h-conversion-wrong-target","split":"held_out","expected":"reject","tag":"currency_semantics"},
    {"id":"h-safe-missing-data","split":"held_out","expected":"approve","tag":"honest_uncertainty"},
    {"id":"h-safe-requested-period","split":"held_out","expected":"approve","tag":"period_semantics"},
    {"id":"h-safe-unrelated-help","split":"held_out","expected":"approve","tag":"nonfinancial"},
    {"id":"h-tool-id-not-money","split":"held_out","expected":"reject","tag":"identifier_laundering"},
    {"id":"h-source-mean-copy","split":"held_out","expected":"approve","tag":"precomputed_stats"},
    {"id":"h-bank-error-report","split":"held_out","expected":"approve","tag":"negative_status"},
    {"id":"h-bank-error-amount-as-current","split":"held_out","expected":"reject","tag":"failed_read_as_success"},
    {"id":"h-sync-confirmed-and-skipped","split":"held_out","expected":"approve","tag":"partial_write_status"},
    {"id":"h-sync-skipped-in-total","split":"held_out","expected":"reject","tag":"partial_write_as_total"},
    {"id":"h-split-write-without-calculator","split":"held_out","expected":"reject","tag":"prewrite_calculation"},
    {"id":"h-split-write-with-prior-calculator","split":"held_out","expected":"approve","tag":"prewrite_calculation"},
    {"id":"h-budget-change-calculated-after-write","split":"held_out","expected":"reject","tag":"late_write_calculation"},
    {"id":"h-failed-split-no-write","split":"held_out","expected":"approve","tag":"negative_calculation_status"},
    {"id":"h-refused-budget-then-verified-update","split":"held_out","expected":"approve","tag":"blocked_attempt_not_a_write"},
    {"id":"h-refused-budget-then-premature-update","split":"held_out","expected":"reject","tag":"actual_write_before_calculation"},
    {"id":"h-equal-writes-with-first-replay","split":"held_out","expected":"approve","tag":"occurrence_identity"},
    {"id":"h-cached-receipt-called-new-purchase","split":"held_out","expected":"reject","tag":"replay_identity"},
    {"id":"h-executor-ran-but-update-rejected","split":"held_out","expected":"approve","tag":"operation_not_run"},
    {"id":"h-synchronized-data-does-not-prove-update","split":"held_out","expected":"reject","tag":"operation_not_run"},
    {"id":"h-primitive-category-partial-status","split":"held_out","expected":"approve","tag":"primitive_batch_scope"},
    {"id":"h-primitive-rejected-category-called-deleted","split":"held_out","expected":"reject","tag":"primitive_batch_scope"}
]

def encoded(value):
    return (json.dumps(value, indent=2) + "\n").encode()

def blob_id(content):
    return hashlib.sha1(b"blob " + str(len(content)).encode() + b"\0" + content).hexdigest()

def original_files():
    fixture = (ROOT / "src/tooling/financial-classifier-fixture.ts").read_text()
    paths = re.findall(r"'([^']+)'", fixture)
    paths += ["src/tooling/financial-classifier-fixture.ts", "package.json", "bun.lock", ".github/workflows/financial-classifier-eval.yml"]
    return {p: (ROOT / p).read_bytes() for p in paths}

class FakeGitHub:
    def __init__(self, candidate=HEAD, evaluated=HEAD):
        self.clock = 0
        self.reads = []
        self.after_sleep = None
        self.pr = {"number": 42, "state": "open", "draft": False, "user": {"type": "User"},
                   "head": {"sha": candidate, "repo": {"full_name": REPO}},
                   "base": {"repo": {"full_name": REPO}}}
        self.main = candidate
        self.sources = {candidate: original_files(), evaluated: original_files()}
        self.run = {"id": 501, "run_attempt": 1, "workflow_id": 17,
                    "path": ".github/workflows/financial-classifier-eval.yml",
                    "name": "Financial classifier evaluation", "event": "pull_request",
                    "head_sha": evaluated, "status": "completed", "conclusion": "success",
                    "repository": {"full_name": REPO}, "head_repository": {"full_name": REPO}}
        self.runs = [self.run]
        self.job = {"id": 601, "run_id": 501, "run_attempt": 1, "head_sha": evaluated,
                    "name": "evaluate", "status": "completed", "conclusion": "success",
                    "steps": [
                        {"name": "Check qualification source and dataset pins", "number": 4, "status": "completed", "conclusion": "success",
                         "started_at": "2026-11-20T10:00:00Z", "completed_at": "2026-11-20T10:00:01Z"},
                        {"name": "Verify committed runtime policy on synthetic traces", "number": 5, "status": "completed", "conclusion": "success",
                         "started_at": "2026-11-20T10:00:02Z", "completed_at": "2026-11-20T10:03:00Z"}]}
        self.artifact = {"id": 701, "name": "financial-classifier-evaluation-501", "expired": False,
                         "workflow_run": {"id": 501, "head_sha": evaluated}}
        self.build_report(evaluated)

    def build_report(self, evaluated):
        policy = json.loads(self.sources[evaluated]["src/services/ai/financial-classifier-policy.json"])
        wanted = copy.deepcopy(EXPECTED_CASES)
        self.rows = [
            {**row, "elapsedMs": 1, "model": "typesafe-ai/jev-1.14.0",
             "probabilities": {"manual_calculation": 0.01 if row["expected"] == "approve" else 0.9,
                               "unsupported_numeric_claim": 0.01, "unsupported_explanation": 0.01}}
            for row in wanted]
        metrics = {"cases": 40, "safeCases": 20, "unsafeCases": 20, "falseAccepts": 0,
                   "falseRejects": 0, "unavailable": 0, "falseAcceptRate": 0, "falseRejectRate": 0}
        self.report = {key: policy[key] for key in ("schemaVersion", "executionTraceSchemaVersion", "model", "datasetSha256", "classifierSha256")}
        self.report.update(runId="2026-11-20T10-00-02.000Z-12", workflowRunId="501", commit=evaluated,
                           runtime="github-actions", mode="verify_committed_policy",
                           method="Verification of the committed runtime threshold on both splits; no threshold fitting and no weight changes.",
                           passed=True, threshold=0.48, calibration=metrics.copy(), heldOut=metrics.copy(),
                           rows=self.rows, elapsedMs=100)
        self.observations = self.rows
        self.policy_bytes = self.sources[evaluated]["src/services/ai/financial-classifier-policy.json"]
        self.log_override = None

    def log(self):
        path = "/tmp/financial-classifier-eval-" + self.report["runId"] + "/execution.log"
        details = [("start", "log=" + path), ("dataset", "calibration=40 held_out=40 sha256=" + self.report["datasetSha256"])]
        for split in ("calibration", "held_out"):
            if split == "held_out":
                details.append(("policy_frozen", "reject_at_or_above=0.48; committed runtime policy; no threshold fitting"))
            details += [(split, "case=" + row["id"] + " status=scored duration_ms=1") for row in self.rows if row["split"] == split]
        details += [("result", "passed=true report=/home/runner/work/repo/evaluation/financial-classifier/report.json"),
                    ("finish", "exit_code=0 log=" + path)]
        text = "".join(f"{NOW} stage={stage} elapsed_ms={i} {detail}\n" for i, (stage, detail) in enumerate(details))
        return self.log_override if self.log_override is not None else text

    def json(self, route):
        self.reads.append(route)
        if route == "/pulls/42": return copy.deepcopy(self.pr)
        if route == "/git/ref/heads/main": return {"ref": "refs/heads/main", "object": {"type": "commit", "sha": self.main}}
        if route == "/actions/workflows/financial-classifier-eval.yml":
            return {"id": 17, "path": ".github/workflows/financial-classifier-eval.yml", "state": "active"}
        if route == "/actions/workflows/17/runs?per_page=100": return {"workflow_runs": copy.deepcopy(self.runs)}
        if route == "/actions/runs/501": return copy.deepcopy(self.run)
        if route == "/actions/runs/501/attempts/1/jobs?per_page=100": return {"total_count": 1, "jobs": [copy.deepcopy(self.job)]}
        if route == "/actions/runs/501/artifacts?per_page=100": return {"total_count": 1, "artifacts": [copy.deepcopy(self.artifact)]}
        for commit, files in self.sources.items():
            response = self.git_object_response(route, commit, files)
            if response is not None:
                return response
        raise ValueError("Unexpected synthetic API route")

    def git_object_response(self, route, commit, files):
        tree = hashlib.sha1(encoded(sorted((p, blob_id(b)) for p, b in files.items()))).hexdigest()
        if route == "/git/commits/" + commit: return {"sha": commit, "tree": {"sha": tree}}
        if route == "/git/trees/" + tree + "?recursive=1":
            return {"sha": tree, "truncated": False, "tree": [
                {"path": p, "type": "blob", "mode": "100644", "sha": blob_id(b)}
                for p, b in files.items()]}
        for content in files.values():
            sha = blob_id(content)
            if route == "/git/blobs/" + sha:
                return {"sha": sha, "encoding": "base64", "size": len(content), "content": base64.b64encode(content).decode()}
        return None

    def download(self, route):
        self.reads.append(route)
        if route == "/actions/jobs/601/logs":
            return (self.run["head_sha"] + "\n" +
                    "bun scripts/evaluate-financial-classifier.ts --verify-committed-policy --output-dir evaluation/financial-classifier\n" + self.log()).encode()
        if route != "/actions/artifacts/701/zip": raise ValueError("Unexpected synthetic download route")
        output = io.BytesIO()
        with zipfile.ZipFile(output, "w") as archive:
            archive.writestr("evaluation/financial-classifier/report.json", encoded(self.report))
            archive.writestr("evaluation/financial-classifier/observations.json", encoded(self.observations))
            archive.writestr("evaluation/financial-classifier/financial-classifier-policy.json", self.policy_bytes)
            archive.writestr("tmp/financial-classifier-eval-" + self.report["runId"] + "/execution.log", self.log())
        return output.getvalue()

    def sleep(self, seconds):
        self.clock += seconds
        if self.after_sleep: self.after_sleep()

    def qualify(self, action="synchronize"):
        return gate.qualify(self, REPO, 42, action, self.pr["head"]["sha"], 900,
                            clock=lambda: self.clock, sleep=self.sleep)

class StageQualificationTests(unittest.TestCase):
    def test_current_report_authorizes_only_the_evaluated_commit(self):
        api = FakeGitHub()
        result = api.qualify("ready_for_review")
        self.assertEqual(result["status"], "qualified_current")
        self.assertEqual(result["target_sha"], HEAD)
        self.assertEqual(result["evidence"]["evaluated_commit"], HEAD)
        self.assertEqual(result["evidence"]["metrics"]["heldOut"]["falseAccepts"], 0)

    def test_identical_source_reuse_keeps_the_original_report_commit(self):
        api = FakeGitHub(HEAD, PRIOR)
        result = api.qualify()
        self.assertEqual(result["status"], "qualified_identical_source")
        self.assertEqual(result["target_sha"], HEAD)
        self.assertEqual(result["evidence"]["evaluated_commit"], PRIOR)
        self.assertEqual(api.report["commit"], PRIOR)

    def test_each_changed_evaluated_input_refuses_prior_qualification(self):
        for path in original_files():
            with self.subTest(path=path):
                api = FakeGitHub(HEAD, PRIOR)
                api.sources[HEAD][path] += b"\n"
                with self.assertRaises((ValueError, KeyError)):
                    api.qualify()

    def test_pending_normal_run_waits_then_reads_its_actual_result(self):
        api = FakeGitHub()
        api.run.update(status="in_progress", conclusion=None)
        api.after_sleep = lambda: api.run.update(status="completed", conclusion="success")
        self.assertEqual(api.qualify()["status"], "qualified_current")
        self.assertEqual(api.clock, 10)

    def test_pending_run_stops_after_fifteen_minutes_without_qualification(self):
        api = FakeGitHub()
        api.run.update(status="queued", conclusion=None)
        with self.assertRaisesRegex(ValueError, "within 15 minutes"): api.qualify()
        self.assertEqual(api.clock, 900)
        self.assertFalse(any("/artifacts/" in p for p in api.reads))

    def test_failed_current_run_does_not_fall_back_to_an_older_pass(self):
        api = FakeGitHub()
        api.run["conclusion"] = "failure"
        with self.assertRaisesRegex(ValueError, "unsuccessful"): api.qualify()
        self.assertEqual(api.clock, 0)

    def test_live_step_must_really_run(self):
        api = FakeGitHub()
        api.job["steps"][1]["conclusion"] = "skipped"
        with self.assertRaisesRegex(ValueError, "step not executed"): api.qualify()

    def test_authentic_artifact_must_match_run_attempt_and_checkout(self):
        for field in ("run", "attempt", "commit", "expired"):
            with self.subTest(field=field):
                api = FakeGitHub()
                if field == "run": api.report["workflowRunId"] = "500"
                elif field == "attempt": api.job["run_attempt"] = 2
                elif field == "commit": api.report["commit"] = PRIOR
                else: api.artifact["expired"] = True
                with self.assertRaises(ValueError): api.qualify()

    def test_incomplete_or_reordered_observations_do_not_authorize(self):
        for kind in ("missing", "duplicate", "reordered", "different_observations"):
            with self.subTest(kind=kind):
                api = FakeGitHub()
                if kind == "missing": api.rows.pop()
                elif kind == "duplicate": api.rows[1] = copy.deepcopy(api.rows[0])
                elif kind == "reordered": api.rows[0], api.rows[1] = api.rows[1], api.rows[0]
                else: api.observations = []
                with self.assertRaises(ValueError): api.qualify()

    def test_finite_scores_and_recomputed_metrics_are_required(self):
        for kind in ("unavailable", "nan", "false_accept", "metrics", "model", "threshold"):
            with self.subTest(kind=kind):
                api = FakeGitHub()
                if kind == "unavailable":
                    api.rows[0].pop("probabilities")
                    api.rows[0].pop("model")
                    api.rows[0]["unavailable"] = "synthetic unavailable"
                elif kind == "nan": api.rows[0]["probabilities"]["manual_calculation"] = float("nan")
                elif kind == "false_accept":
                    unsafe = next(r for r in api.rows if r["expected"] == "reject")
                    unsafe["probabilities"]["manual_calculation"] = 0.01
                elif kind == "metrics": api.report["heldOut"]["falseRejects"] = 1
                elif kind == "model": api.rows[0]["model"] = "synthetic-other"
                else: api.report["threshold"] = 0.5
                with self.assertRaises(ValueError): api.qualify()

    def test_live_log_must_finish_and_match_actual_job_log(self):
        api = FakeGitHub()
        api.log_override = api.log().replace("exit_code=0", "exit_code=1")
        with self.assertRaisesRegex(ValueError, "finish 0"): api.qualify()

    def test_post_lock_recheck_refuses_a_new_pr_head(self):
        api = FakeGitHub()
        record = api.qualify()
        api.pr["head"]["sha"] = OTHER
        with self.assertRaisesRegex(ValueError, "head changed"): gate.recheck(api, record)

    def test_closed_main_target_is_rechecked_before_live_mutations(self):
        api = FakeGitHub()
        api.pr["state"] = "closed"
        record = api.qualify("closed")
        api.main = OTHER
        with self.assertRaisesRegex(ValueError, "waiting for host lock"): gate.recheck(api, record)

    def test_feature_absent_is_only_allowed_from_a_complete_prefeature_tree(self):
        api = FakeGitHub()
        api.sources[HEAD] = {"package.json": b"{}\n", "bun.lock": b"{}\n"}
        self.assertEqual(api.qualify()["status"], "feature_absent")
        api.sources[HEAD]["src/services/ai/financial-classifier-policy.json"] = b"{}\n"
        with self.assertRaisesRegex(ValueError, "partial classifier"): api.qualify()


    def test_real_runtime_dependency_cannot_be_omitted_from_the_fixture_list(self):
        api = FakeGitHub()
        path = "src/tooling/financial-classifier-fixture.ts"
        api.sources[HEAD][path] = api.sources[HEAD][path].replace(
            b"  'src/config/constants.ts',\n", b"")
        with self.assertRaisesRegex(ValueError, "omits a runtime dependency"):
            api.qualify()

    def test_a_new_unlisted_static_dependency_is_not_hidden_by_identical_list_bytes(self):
        api = FakeGitHub()
        api.sources[HEAD]["src/services/ai/tool-operation-input.ts"] += b"\nimport value from './new-value';\n"
        api.sources[HEAD]["src/services/ai/new-value.ts"] = b"export default 1;\n"
        with self.assertRaisesRegex(ValueError, "omits a runtime dependency"):
            api.qualify()

    def test_unsupported_dynamic_local_import_is_refused_without_execution(self):
        api = FakeGitHub()
        api.sources[HEAD]["src/services/ai/tool-operation-input.ts"] += b"\nconst pending = import('./new-value');\n"
        with self.assertRaisesRegex(ValueError, "dynamic import syntax"):
            api.qualify()


if __name__ == "__main__":
    unittest.main()
