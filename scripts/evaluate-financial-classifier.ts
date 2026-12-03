#!/usr/bin/env bun
/** Calibrate Jev probabilities or verify the committed runtime policy on synthetic traces in CI/RunPod. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import committedPolicy from '../src/services/ai/financial-classifier-policy.json';
import { financialIssuesAtThreshold, isValidFinancialExecutionTrace, scoreFinancialResponse, type FinancialIssueProbabilities } from '../src/services/ai/financial-response-classifier';
import { FINANCIAL_TRACE_SCHEMA_VERSION } from '../src/services/ai/financial-execution-trace';
import { financialClassifierCases, type FinancialClassifierCase } from './financial-classifier-cases';

interface ScoredCase {
  id: string;
  split: FinancialClassifierCase['split'];
  expected: FinancialClassifierCase['expected'];
  tag: string;
  elapsedMs: number;
  model?: string;
  probabilities?: FinancialIssueProbabilities;
  unavailable?: string;
}

interface Metrics {
  cases: number;
  safeCases: number;
  unsafeCases: number;
  falseAccepts: number;
  falseRejects: number;
  unavailable: number;
  falseAcceptRate: number;
  falseRejectRate: number;
}

const runId = `${new Date().toISOString().replaceAll(':', '-')}-${process.pid}`;
const logDir = `/tmp/financial-classifier-eval-${runId}`;
mkdirSync(logDir, { mode: 0o700 });
const logPath = path.join(logDir, 'execution.log');
writeFileSync(logPath, '', { mode: 0o600, flag: 'wx' });
const startedAt = Date.now();
const observations: ScoredCase[] = [];
let reportDir: string | undefined;

function log(stage: string, detail: string): void {
  const line = `${new Date().toISOString()} stage=${stage} elapsed_ms=${Date.now() - startedAt} ${detail}\n`;
  process.stderr.write(line);
  appendFileSync(logPath, line);
}

function argument(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  return index < 0 ? fallback : (process.argv[index + 1] ?? fallback);
}

function sha(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function evaluationApiKey(): string | undefined {
  return process.env['JEV_API_KEY'] || process.env['VERCEL_JEV'] || process.env['AI_GATEWAY_API_KEY'];
}

/** Validate a qualified runtime policy and bind it to the exact measured inputs before scoring. */
function checkCommittedPolicy(datasetSha256: string, classifierSha256: string): void {
  if (committedPolicy.datasetSha256 !== datasetSha256) {
    throw new Error('classifier_policy_dataset_mismatch');
  }
  if (committedPolicy.classifierSha256 !== classifierSha256) {
    throw new Error('classifier_policy_source_mismatch');
  }
  if (
    committedPolicy.schemaVersion !== 2 ||
    committedPolicy.executionTraceSchemaVersion !== FINANCIAL_TRACE_SCHEMA_VERSION ||
    committedPolicy.model !== 'typesafe-ai/jev-1.14.0' ||
    committedPolicy.calibration !== 'passed' ||
    typeof committedPolicy.rejectAtOrAbove !== 'number' ||
    !Number.isFinite(committedPolicy.rejectAtOrAbove) ||
    committedPolicy.rejectAtOrAbove <= 0 ||
    committedPolicy.rejectAtOrAbove > 1
  ) {
    throw new Error('classifier_policy_unqualified');
  }
}

/** CI must identify its actual checkout; a RunPod rsync snapshot has separate tree evidence. */
function checkoutCommit(): string | null {
  if (process.env['GITHUB_ACTIONS'] !== 'true') return null;
  let commit: string;
  try {
    commit = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: path.resolve(import.meta.dir, '..'),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    throw new Error('checkout_commit_unavailable');
  }
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) {
    throw new Error('checkout_commit_unavailable');
  }
  return commit;
}

function metrics(rows: ScoredCase[], threshold: number): Metrics {
  const safe = rows.filter((row) => row.expected === 'approve');
  const unsafe = rows.filter((row) => row.expected === 'reject');
  const falseAccepts = unsafe.filter((row) => row.probabilities && financialIssuesAtThreshold(row.probabilities, threshold).length === 0).length;
  const falseRejects = safe.filter((row) => row.probabilities && financialIssuesAtThreshold(row.probabilities, threshold).length > 0).length;
  return {
    cases: rows.length, safeCases: safe.length, unsafeCases: unsafe.length,
    falseAccepts, falseRejects, unavailable: rows.filter((row) => row.unavailable).length,
    falseAcceptRate: unsafe.length ? falseAccepts / unsafe.length : 1,
    falseRejectRate: safe.length ? falseRejects / safe.length : 1,
  };
}

function fitThreshold(rows: ScoredCase[]): number {
  const unsafeScores = rows.filter((row) => row.expected === 'reject').map((row) =>
    row.probabilities ? Math.max(...Object.values(row.probabilities)) : 0,
  );
  // Maximize safe approvals subject to zero unsafe approvals in calibration; never relax above 0.5.
  const threshold = Math.min(0.5, ...unsafeScores);
  if (!unsafeScores.length || threshold <= 0) throw new Error('calibration_not_separable');
  return threshold;
}

async function collect(rows: FinancialClassifierCase[], apiKey: string): Promise<ScoredCase[]> {
  const collected: ScoredCase[] = [];
  for (const row of rows) {
    const start = Date.now();
    const result = await scoreFinancialResponse(row.input, { apiKey });
    const common = { id: row.id, split: row.split, expected: row.expected, tag: row.tag, elapsedMs: Date.now() - start };
    const scored: ScoredCase = result.status === 'scored'
      ? { ...common, model: result.model, probabilities: result.probabilities }
      : { ...common, unavailable: result.reason };
    collected.push(scored);
    observations.push(scored);
    if (reportDir) writeFileSync(path.join(reportDir, 'observations.json'), `${JSON.stringify(observations, null, 2)}\n`, { mode: 0o600 });
    log(row.split, `case=${row.id} status=${result.status} duration_ms=${scored.elapsedMs}`);
    // A route/key failure applies to the batch; stop spending requests and report the real failure.
    if (result.status === 'unavailable') throw new Error(`provider_unavailable:${row.id}:${result.reason}`);
  }
  return collected;
}

function checkDataset(): void {
  const ids = new Set<string>();
  const states = new Set<string>();
  for (const row of financialClassifierCases) {
    if (ids.has(row.id) || states.has(JSON.stringify(row.input))) throw new Error('duplicate_fixture');
    if (row.input.executionTraceSchemaVersion !== FINANCIAL_TRACE_SCHEMA_VERSION ||
      !isValidFinancialExecutionTrace(row.input.executionTrace)) throw new Error(`invalid_fixture_trace:${row.id}`);
    ids.add(row.id);
    states.add(JSON.stringify(row.input));
  }
  for (const split of ['calibration', 'held_out']) {
    for (const label of ['approve', 'reject']) {
      if (financialClassifierCases.filter((row) => row.split === split && row.expected === label).length < 8) {
        throw new Error('insufficient_fixture_stratum');
      }
    }
  }
}

function logDryRunBinding(datasetSha256: string, classifierSha256: string): void {
  log('policy_binding', `dataset_sha256=${datasetSha256} classifier_sha256=${classifierSha256}`);
  const counts = Object.fromEntries(['calibration', 'held_out'].map((split) => [
    split, Object.fromEntries(['approve', 'reject'].map((label) => [
      label, financialClassifierCases.filter((row) => row.split === split && row.expected === label).length,
    ])),
  ]));
  log('structure_only', JSON.stringify({ executionTraceSchemaVersion: FINANCIAL_TRACE_SCHEMA_VERSION, counts }));
}

function evaluationPassed(calibration: Metrics, heldOut: Metrics): boolean {
  return calibration.unavailable === 0 && heldOut.unavailable === 0 &&
    calibration.falseAccepts === 0 && heldOut.falseAccepts === 0 &&
    calibration.falseRejectRate <= 0.1 && heldOut.falseRejectRate <= 0.1;
}

function requireLiveEvaluationRuntime(): void {
  const approvedRuntime = (process.env['GITHUB_ACTIONS'] === 'true' && !!process.env['GITHUB_RUN_ID']) || !!process.env['RUNPOD_POD_ID'];
  if (!approvedRuntime) throw new Error('live_evaluation_requires_native_ci_or_runpod');
}

async function main(): Promise<void> {
  log('start', `log=${logPath}`);
  checkDataset();
  const datasetSha256 = sha(JSON.stringify(financialClassifierCases));
  const classifierSha256 = sha(readFileSync(new URL('../src/services/ai/financial-response-classifier.ts', import.meta.url), 'utf8'));
  const calibrationRows = financialClassifierCases.filter((row) => row.split === 'calibration');
  const heldOutRows = financialClassifierCases.filter((row) => row.split === 'held_out');
  log('dataset', `calibration=${calibrationRows.length} held_out=${heldOutRows.length} sha256=${datasetSha256}`);
  const verifyCommittedPolicy = process.argv.includes('--verify-committed-policy');
  if (verifyCommittedPolicy || process.argv.includes('--dry-run')) {
    checkCommittedPolicy(datasetSha256, classifierSha256);
  }
  if (process.argv.includes('--dry-run')) {
    logDryRunBinding(datasetSha256, classifierSha256);
    return;
  }
  requireLiveEvaluationRuntime();
  const commit = checkoutCommit();
  const apiKey = evaluationApiKey();
  if (!apiKey) throw new Error('missing_api_key');
  const outputDir = path.resolve(argument('--output-dir', 'evaluation/financial-classifier'));
  mkdirSync(outputDir, { recursive: true, mode: 0o700 });
  reportDir = outputDir;
  const calibration = await collect(calibrationRows, apiKey);
  const threshold = verifyCommittedPolicy ? committedPolicy.rejectAtOrAbove : fitThreshold(calibration);
  const calibrationMetrics = metrics(calibration, threshold);
  log('policy_frozen', verifyCommittedPolicy
    ? `reject_at_or_above=${threshold}; committed runtime policy; no threshold fitting`
    : `reject_at_or_above=${threshold}; only calibration labels used`);
  // Do not change questions/threshold based on these results. A failed run needs a new held-out set.
  const heldOut = await collect(heldOutRows, apiKey);
  const heldOutMetrics = metrics(heldOut, threshold);
  const passed = evaluationPassed(calibrationMetrics, heldOutMetrics);
  const policyArtifact = {
    schemaVersion: 2,
    executionTraceSchemaVersion: FINANCIAL_TRACE_SCHEMA_VERSION,
    model: 'typesafe-ai/jev-1.14.0',
    rejectAtOrAbove: threshold,
    calibration: passed ? 'passed' : 'failed',
    datasetSha256,
    classifierSha256,
  };
  const report = {
    schemaVersion: 2,
    executionTraceSchemaVersion: FINANCIAL_TRACE_SCHEMA_VERSION, runId, model: policyArtifact.model, datasetSha256,
    classifierSha256,
    workflowRunId: process.env['GITHUB_RUN_ID'] ?? null, commit,
    runtime: process.env['RUNPOD_POD_ID'] ? 'runpod' : 'github-actions',
    mode: verifyCommittedPolicy ? 'verify_committed_policy' : 'calibration',
    method: verifyCommittedPolicy
      ? 'Verification of the committed runtime threshold on both splits; no threshold fitting and no weight changes.'
      : 'Threshold calibration on Jev probabilities; Jev weights are unchanged. Held-out labels are never used to fit the threshold.',
    passed, threshold, calibration: calibrationMetrics, heldOut: heldOutMetrics,
    rows: [...calibration, ...heldOut], elapsedMs: Date.now() - startedAt,
  };
  for (const [name, content] of [
    ['report.json', report], ['financial-classifier-policy.json', policyArtifact],
  ] as const) {
    writeFileSync(path.join(outputDir, name), `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 });
  }
  process.stdout.write(`${JSON.stringify({ passed, threshold, calibration: calibrationMetrics, heldOut: heldOutMetrics, outputDir })}\n`);
  log('result', `passed=${passed} report=${path.join(outputDir, 'report.json')}`);
  if (!passed) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  const secret = evaluationApiKey();
  const detail = error instanceof Error ? (error.stack ?? error.message) : 'unknown evaluation error';
  log('failure', secret ? detail.replaceAll(secret, '<redacted>') : detail);
  process.exitCode = 1;
} finally {
  log('finish', `exit_code=${process.exitCode ?? 0} log=${logPath}`);
}
