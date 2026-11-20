/** Actual evaluator provenance with a temporary Git checkout and mocked scoring; no network. */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

const root = join(import.meta.dir, '../..');
const EVENT_SHA = '1111111111111111111111111111111111111111';
const fixtureFiles = [
  'scripts/evaluate-financial-classifier.ts',
  'scripts/financial-classifier-cases.ts',
  'src/services/ai/financial-response-classifier.ts',
  'src/services/ai/financial-classifier-policy.json',
  'src/services/ai/financial-execution-trace.ts',
  'src/services/ai/agent-helpers.ts',
  'src/services/ai/claude-native-content.ts',
  'src/services/ai/tool-operation-input.ts',
  'src/config/constants.ts',
  'src/services/currency/tokens.ts',
];

interface FixtureOptions {
  dryRun?: boolean;
  alter?: 'classifier' | 'dataset';
  aliasOnly?: boolean;
  workflow?: boolean;
  scores?: { approve: number; reject: number };
  policyPatch?: {
    schemaVersion?: number;
    executionTraceSchemaVersion?: number;
    model?: string;
    calibration?: string;
    rejectAtOrAbove?: number;
  };
}

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === 'object' && key in value
    ? Reflect.get(value, key)
    : undefined;
}

function workflowArguments(output: string): string[] {
  const workflow: unknown = Bun.YAML.parse(
    readFileSync(join(root, '.github/workflows/financial-classifier-eval.yml'), 'utf8'),
  );
  const steps = field(field(field(workflow, 'jobs'), 'evaluate'), 'steps');
  if (!Array.isArray(steps)) throw new Error('Missing actual evaluation workflow steps');
  const paid = steps.find((step) => field(field(step, 'env'), 'JEV_API_KEY') !== undefined);
  const command = field(paid, 'run');
  if (typeof command !== 'string') throw new Error('Missing actual paid evaluation command');
  const [runtime, entry, ...args] = command.trim().split(/\s+/);
  if (runtime !== 'bun' || entry !== 'scripts/evaluate-financial-classifier.ts') {
    throw new Error('Expected the actual evaluator invocation');
  }
  const outputIndex = args.indexOf('--output-dir');
  if (outputIndex < 0 || !args[outputIndex + 1]) throw new Error('Missing evaluation output path');
  args[outputIndex + 1] = output;
  return args;
}

function evaluateFixture(
  runtime: 'github-actions' | 'runpod',
  withCheckout: boolean,
  options: FixtureOptions = {},
) {
  const directory = mkdtempSync('/tmp/esb-classifier-provenance-');
  const checkout = join(directory, 'checkout');
  const output = join(directory, 'output');
  const calls = join(directory, 'mock-score-calls');
  const preload = join(directory, 'mock-scoring.ts');
  const logs = new Set<string>();
  const gitEnv: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(directory, 'empty.gitconfig'),
    GIT_CEILING_DIRECTORIES: directory,
  };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete gitEnv[name];
  function git(args: string[]): string {
    const result = spawnSync('git', args, {
      cwd: checkout,
      env: gitEnv,
      encoding: 'utf8',
      timeout: 5_000,
    });
    if (result.status !== 0) throw new Error(`Synthetic Git fixture failed: ${result.stderr}`);
    return result.stdout.trim();
  }
  try {
    mkdirSync(checkout);
    // Use the installed, lockfile-controlled dependencies of the real transitive modules.
    symlinkSync(join(root, 'node_modules'), join(checkout, 'node_modules'), 'dir');
    writeFileSync(gitEnv['GIT_CONFIG_GLOBAL'] || '', '');
    for (const relative of fixtureFiles) {
      const target = join(checkout, relative);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(root, relative), target);
    }
    if (options.policyPatch) {
      const policyPath = join(checkout, 'src/services/ai/financial-classifier-policy.json');
      const policy: unknown = JSON.parse(readFileSync(policyPath, 'utf8'));
      if (policy === null || typeof policy !== 'object' || Array.isArray(policy)) {
        throw new Error('Expected the actual committed policy object');
      }
      writeFileSync(policyPath, JSON.stringify({ ...policy, ...options.policyPatch }));
    }
    const classifierPath = join(checkout, 'src/services/ai/financial-response-classifier.ts');
    if (options.alter === 'classifier') {
      writeFileSync(
        classifierPath,
        `${readFileSync(classifierPath, 'utf8')}\n// Synthetic unqualified source revision.\n`,
      );
    } else if (options.alter === 'dataset') {
      const datasetPath = join(checkout, 'scripts/financial-classifier-cases.ts');
      const original = readFileSync(datasetPath, 'utf8');
      const changed = original.replace(
        "'c-remainder-calculated'",
        "'c-remainder-calculated-unqualified'",
      );
      if (changed === original) throw new Error('Expected the synthetic dataset fixture');
      writeFileSync(datasetPath, changed);
    }
    const sourceSha256 = createHash('sha256').update(readFileSync(classifierPath)).digest('hex');
    let head: string | null = null;
    if (withCheckout) {
      git(['init', '--quiet']);
      git(['add', '--', ...fixtureFiles]);
      git([
        '-c',
        'user.name=Jev Fixture',
        '-c',
        'user.email=jev-fixture@example.invalid',
        'commit',
        '--quiet',
        '-m',
        'Synthetic evaluator provenance fixture',
      ]);
      head = git(['rev-parse', 'HEAD']);
    }
    const classifier = JSON.stringify(
      join(checkout, 'src/services/ai/financial-response-classifier.ts'),
    );
    const cases = JSON.stringify(join(checkout, 'scripts/financial-classifier-cases.ts'));
    writeFileSync(
      preload,
      [
        'import { mock } from "bun:test";',
        'import { appendFileSync } from "node:fs";',
        `const actual = await import(${classifier});`,
        `const { financialClassifierCases } = await import(${cases});`,
        'const labels = new Map(financialClassifierCases.map(row => [JSON.stringify(row.input), row.expected]));',
        'globalThis.fetch = async () => { throw new Error("live_network_forbidden"); };',
        `mock.module(${classifier}, () => ({`,
        '  ...actual,',
        '  scoreFinancialResponse: async (input: unknown) => {',
        '    const label = labels.get(JSON.stringify(input));',
        '    if (!label) throw new Error("unexpected_synthetic_case");',
        `    appendFileSync(${JSON.stringify(calls)}, "mock-score\\n");`,
        `    const probability = label === "approve" ? ${options.scores?.approve ?? 0.1} : ${options.scores?.reject ?? 0.9};`,
        '    return { status: "scored", model: "typesafe-ai/jev-1.14.0", probabilities: {',
        '      manual_calculation: probability, unsupported_numeric_claim: probability, unsupported_explanation: probability,',
        '    } };',
        '  },',
        '}));',
      ].join('\n'),
    );
    const env: NodeJS.ProcessEnv = {
      ...gitEnv,
      JEV_API_KEY: options.aliasOnly ? '' : 'fixture-no-network-key',
      VERCEL_JEV: options.aliasOnly ? 'fixture-alias-no-network-key' : '',
      AI_GATEWAY_API_KEY: '',
      GITHUB_ACTIONS: runtime === 'github-actions' ? 'true' : '',
      GITHUB_RUN_ID: runtime === 'github-actions' ? 'fixture-run' : '',
      GITHUB_EVENT_NAME: runtime === 'github-actions' ? 'pull_request' : '',
      RUNPOD_POD_ID: runtime === 'runpod' ? 'fixture-pod' : '',
    };
    if (runtime === 'github-actions') env['GITHUB_SHA'] = EVENT_SHA;
    else delete env['GITHUB_SHA'];
    const result = spawnSync(
      process.execPath,
      [
        '--preload',
        preload,
        join(checkout, 'scripts/evaluate-financial-classifier.ts'),
        ...(options.workflow ? workflowArguments(output) : ['--output-dir', output]),
        ...(options.dryRun ? ['--dry-run'] : []),
      ],
      { cwd: checkout, env, encoding: 'utf8', timeout: 5_000 },
    );
    for (const match of result.stderr.matchAll(
      /log=(\/tmp\/financial-classifier-eval-[^\s]+\/execution\.log)/g,
    )) {
      if (match[1]) logs.add(dirname(match[1]));
    }
    const reportPath = join(output, 'report.json');
    const report: unknown = existsSync(reportPath)
      ? JSON.parse(readFileSync(reportPath, 'utf8'))
      : null;
    const commit =
      report !== null && typeof report === 'object' && 'commit' in report ? report.commit : null;
    const reportClassifierSha256 =
      report !== null && typeof report === 'object' && 'classifierSha256' in report
        ? report.classifierSha256
        : null;
    const policyPath = join(output, 'financial-classifier-policy.json');
    const generatedPolicy: unknown = existsSync(policyPath)
      ? JSON.parse(readFileSync(policyPath, 'utf8'))
      : null;
    const policyClassifierSha256 =
      generatedPolicy !== null &&
      typeof generatedPolicy === 'object' &&
      'classifierSha256' in generatedPolicy
        ? generatedPolicy.classifierSha256
        : null;
    return {
      report,
      generatedPolicy,
      head,
      commit,
      sourceSha256,
      reportClassifierSha256,
      policyClassifierSha256,
      status: result.status,
      stderr: result.stderr,
      mockScores: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').length : 0,
    };
  } finally {
    for (const log of logs) rmSync(log, { recursive: true, force: true });
    rmSync(directory, { recursive: true, force: true });
  }
}

describe('financial classifier evaluation source provenance', () => {
  test('reports the actual checkout HEAD instead of the pull-request merge-event SHA', () => {
    const result = evaluateFixture('github-actions', true);
    expect(result.status).toBe(0);
    expect(result.head).toMatch(/^[a-f0-9]{40}$/);
    expect(result.head).not.toBe(EVENT_SHA);
    expect(result.commit).toBe(result.head);
    expect(result.mockScores).toBe(80);
    expect(result.reportClassifierSha256).toBe(result.sourceSha256);
    expect(result.policyClassifierSha256).toBe(result.sourceSha256);
  });

  test('refuses GitHub evaluation without a checkout commit before any scoring', () => {
    const result = evaluateFixture('github-actions', false);
    expect(result.status).toBe(1);
    expect(result.mockScores).toBe(0);
    expect(result.commit).toBeNull();
    expect(result.stderr).toContain('checkout_commit_unavailable');
  });

  test('keeps the RunPod commit null when the synced snapshot has no Git metadata', () => {
    const result = evaluateFixture('runpod', false);
    expect(result.status).toBe(0);
    expect(result.commit).toBeNull();
    expect(result.mockScores).toBe(80);
  });
});

describe('committed financial classifier qualification binding', () => {
  test('the current qualified source and dataset pass a free dry-run without scoring', () => {
    const result = evaluateFixture('runpod', false, { dryRun: true });
    expect(result.status).toBe(0);
    expect(result.mockScores).toBe(0);
    expect(result.stderr).toContain('structure_only');
  });

  test('changed classifier bytes fail the free check before any scoring', () => {
    const result = evaluateFixture('runpod', false, { dryRun: true, alter: 'classifier' });
    expect(result.status).toBe(1);
    expect(result.mockScores).toBe(0);
    expect(result.stderr).toContain('classifier_policy_source_mismatch');
  });

  test('changed dataset values fail the free check before any scoring', () => {
    const result = evaluateFixture('runpod', false, { dryRun: true, alter: 'dataset' });
    expect(result.status).toBe(1);
    expect(result.mockScores).toBe(0);
    expect(result.stderr).toContain('classifier_policy_dataset_mismatch');
  });

  test('the declared VERCEL_JEV alias reaches only the mocked scorer', () => {
    const result = evaluateFixture('runpod', false, { aliasOnly: true });
    expect(result.status).toBe(0);
    expect(result.mockScores).toBe(80);
    expect(result.stderr).not.toContain('fixture-alias-no-network-key');
  });
});

describe('CI verifies the committed runtime threshold', () => {
  for (const scenario of [
    {
      name: 'unsafe scores below the runtime threshold',
      scores: { approve: 0.1, reject: 0.45 },
      fitted: 0.45,
      failure: 'falseAccepts',
    },
    {
      name: 'safe scores above the runtime threshold',
      scores: { approve: 0.49, reject: 0.9 },
      fitted: 0.5,
      failure: 'falseRejects',
    },
  ]) {
    test(`fails the actual workflow for ${scenario.name}, even when recalibration passes`, () => {
      const calibration = evaluateFixture('runpod', false, { scores: scenario.scores });
      expect(calibration.status).toBe(0);
      expect(field(calibration.report, 'passed')).toBe(true);
      expect(field(calibration.report, 'threshold')).toBe(scenario.fitted);

      const verification = evaluateFixture('runpod', false, {
        workflow: true,
        scores: scenario.scores,
      });
      expect(verification.status).toBe(1);
      expect(field(verification.report, 'passed')).toBe(false);
      expect(field(verification.report, 'threshold')).toBe(0.48);
      expect(field(field(verification.report, 'calibration'), scenario.failure)).toBeGreaterThan(0);
      expect(field(field(verification.report, 'heldOut'), scenario.failure)).toBeGreaterThan(0);
      expect(verification.mockScores).toBe(80);
    });
  }

  test('passes the actual workflow at the committed threshold and reports that exact policy', () => {
    const result = evaluateFixture('runpod', false, { workflow: true });
    expect(result.status).toBe(0);
    expect(field(result.report, 'passed')).toBe(true);
    expect(field(result.report, 'threshold')).toBe(0.48);
    expect(field(result.generatedPolicy, 'rejectAtOrAbove')).toBe(0.48);
    for (const split of ['calibration', 'heldOut']) {
      expect(field(field(result.report, split), 'falseAccepts')).toBe(0);
      expect(field(field(result.report, split), 'falseRejects')).toBe(0);
    }
    expect(result.mockScores).toBe(80);
  });

  for (const policyPatch of [
    { schemaVersion: 1 },
    { executionTraceSchemaVersion: 1 },
    { model: 'fixture-unqualified-model' },
    { calibration: 'pending' },
    { rejectAtOrAbove: 1.1 },
  ]) {
    test(`rejects an unqualified committed policy before scoring: ${JSON.stringify(policyPatch)}`, () => {
      const result = evaluateFixture('runpod', false, { workflow: true, policyPatch });
      expect(result.status).toBe(1);
      expect(result.mockScores).toBe(0);
      expect(result.stderr).toContain('classifier_policy_unqualified');
    });
  }
});
