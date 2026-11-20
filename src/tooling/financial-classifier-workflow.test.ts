/** Paid classifier evaluation runs only for ready owner PRs or an explicit manual dispatch. */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { data, Evaluator, Lexer, Parser } from '@actions/expressions';
import { truthy } from '@actions/expressions/result';

const SLUG = 'alex-mextner/ExpenseSyncBot';
const workflow: unknown = Bun.YAML.parse(
  readFileSync(
    join(import.meta.dir, '../../.github/workflows/financial-classifier-eval.yml'),
    'utf8',
  ),
);

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === 'object' && key in value
    ? Reflect.get(value, key)
    : undefined;
}

const evaluation = field(field(workflow, 'jobs'), 'evaluate');

function runsFor(
  eventName: 'pull_request' | 'workflow_dispatch',
  draft = false,
  headRepo = SLUG,
  authorType: 'User' | 'Bot' = 'User',
  senderType: 'User' | 'Bot' = 'User',
): boolean {
  const condition = field(evaluation, 'if');
  if (typeof condition !== 'string') throw new Error('Missing evaluation job condition');
  const expression = new Parser(new Lexer(condition).lex().tokens, ['github'], []).parse();
  const context: unknown = JSON.parse(
    JSON.stringify({
      github: {
        repository: SLUG,
        event_name: eventName,
        actor: senderType === 'Bot' ? 'dependabot[bot]' : 'alex-mextner',
        event:
          eventName === 'workflow_dispatch'
            ? {}
            : {
                sender: { type: senderType },
                pull_request: {
                  draft,
                  user: { type: authorType },
                  head: { repo: { full_name: headRepo } },
                },
              },
      },
    }),
    data.reviver,
  );
  if (!(context instanceof data.Dictionary)) throw new Error('Invalid expression context');
  return truthy(new Evaluator(expression, context).evaluate());
}

describe('financial classifier workflow', () => {
  test('does not spend gateway credits when a same-repository PR is a draft', () => {
    expect(runsFor('pull_request', true)).toBe(false);
  });

  test('evaluates a ready same-repository PR', () => {
    expect(runsFor('pull_request')).toBe(true);
  });

  test('keeps the repository gateway credential out of fork PR execution', () => {
    expect(runsFor('pull_request', false, 'another-owner/ExpenseSyncBot')).toBe(false);
  });

  test('retains explicit manual evaluation without a pull-request payload', () => {
    expect(runsFor('workflow_dispatch')).toBe(true);
  });

  test('starts evaluation when a PR becomes ready and on relevant ready-PR updates', () => {
    const triggers = field(workflow, 'on');
    expect(field(field(triggers, 'pull_request'), 'types')).toEqual([
      'opened',
      'synchronize',
      'reopened',
      'ready_for_review',
    ]);
    expect(field(triggers, 'workflow_dispatch')).toBeNull();
  });

  test('preserves evaluation failure instead of converting a 403 or failed held-out result to success', () => {
    const steps = field(evaluation, 'steps');
    if (!Array.isArray(steps)) throw new Error('Missing evaluation steps');
    const invocation = steps.find((step) => {
      const run = field(step, 'run');
      return (
        typeof run === 'string' &&
        run.includes('scripts/evaluate-financial-classifier.ts') &&
        !run.includes('--dry-run')
      );
    });
    expect(invocation).toBeDefined();
    expect(field(evaluation, 'continue-on-error')).toBeUndefined();
    expect(field(invocation, 'continue-on-error')).toBeUndefined();
  });
});

describe('classifier workflow release boundaries', () => {
  test('rejects a bot-authored PR even when a human updates it', () => {
    expect(runsFor('pull_request', false, SLUG, 'Bot', 'User')).toBe(false);
  });
  test('rejects a bot update of a human PR', () => {
    expect(runsFor('pull_request', false, SLUG, 'User', 'Bot')).toBe(false);
  });
  test('covers actual transitive imports and installed dependency inputs', () => {
    const paths = field(field(field(workflow, 'on'), 'pull_request'), 'paths');
    if (!Array.isArray(paths) || !paths.every((entry) => typeof entry === 'string')) {
      throw new Error('Expected actual workflow path filters');
    }
    for (const path of [
      'src/services/ai/agent-helpers.ts',
      'src/services/ai/claude-native-content.ts',
      'src/config/constants.ts',
      'src/services/currency/tokens.ts',
      'package.json',
      'bun.lock',
    ]) {
      expect(paths.some((pattern) => new Bun.Glob(pattern).match(path))).toBe(true);
    }
  });
  test('cancels superseded runs and leaves no checkout credential for PR code', () => {
    const concurrency = field(workflow, 'concurrency');
    expect(field(concurrency, 'cancel-in-progress')).toBe(true);
    expect(field(concurrency, 'group')).toContain('github.event.pull_request.number');
    const steps = field(evaluation, 'steps');
    if (!Array.isArray(steps)) throw new Error('Missing workflow steps');
    const checkout = steps.find((step) =>
      String(field(step, 'uses')).startsWith('actions/checkout@'),
    );
    expect(field(checkout, 'uses')).toMatch(/^actions\/checkout@[a-f0-9]{40}$/);
    expect(field(field(checkout, 'with'), 'persist-credentials')).toBe(false);
    expect(field(field(checkout, 'with'), 'submodules')).toBe(false);
    expect(field(field(checkout, 'with'), 'ref')).toContain('github.event.pull_request.head.sha');
  });
  test('checks qualification pins without a secret before required live evaluation', () => {
    const steps = field(evaluation, 'steps');
    if (!Array.isArray(steps)) throw new Error('Missing workflow steps');
    const free = steps.findIndex((step) => String(field(step, 'run')).includes('--dry-run'));
    const paid = steps.findIndex((step) => field(field(step, 'env'), 'JEV_API_KEY') !== undefined);
    expect(free).toBeGreaterThan(-1);
    expect(paid).toBeGreaterThan(free);
    expect(field(steps[free], 'env')).toBeUndefined();
    expect(field(steps[free], 'continue-on-error')).toBeUndefined();
    expect(field(steps[paid], 'run')).toContain('--output-dir evaluation/financial-classifier');
  });
});
