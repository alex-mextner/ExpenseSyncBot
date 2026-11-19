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
): boolean {
  const condition = field(evaluation, 'if');
  if (typeof condition !== 'string') throw new Error('Missing evaluation job condition');
  const expression = new Parser(new Lexer(condition).lex().tokens, ['github'], []).parse();
  const context: unknown = JSON.parse(
    JSON.stringify({
      github: {
        repository: SLUG,
        event_name: eventName,
        event:
          eventName === 'workflow_dispatch'
            ? {}
            : { pull_request: { draft, head: { repo: { full_name: headRepo } } } },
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
      return typeof run === 'string' && run.includes('scripts/evaluate-financial-classifier.ts');
    });
    expect(invocation).toBeDefined();
    expect(field(evaluation, 'continue-on-error')).toBeUndefined();
    expect(field(invocation, 'continue-on-error')).toBeUndefined();
  });
});
