// Real dedicated-chat QA is owned by the installed Rig receiver, outside PR workflows.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

interface SmokeCase {
  name: string;
  send: string;
  expect?: string[];
  forbid?: string[];
  timeout_s: number;
}
const root = join(import.meta.dir, '../..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const cases = JSON.parse(read('scripts/stage-smoke-cases.json')) as SmokeCase[];
const ship = read('.claude/scripts/pr-ship.sh');
const policy = JSON.parse(read('.rig/bot-stage.json'));

describe('shared functional stage QA contract', () => {
  test('a real dedicated stage conversation remains mandatory for shipping', () => {
    expect(policy.qa).toBe(true);
    expect(policy.telegram_username).toBe('ExpenseSyncStageBot');
    expect(ship).toContain('rig bot-stage gate --repository "$name" --pr "$pr"');
    expect(ship.indexOf('rig bot-stage gate')).toBeLessThan(
      ship.lastIndexOf('exec "$shared" "$@"'),
    );
    expect(ship).not.toMatch(/NOT enforced|stage-qa-gate\.py|gate_rc/);
  });

  test('the established command, validation and intent scenarios are preserved', () => {
    expect(cases.length).toBeGreaterThanOrEqual(7);
    for (const name of [
      'start',
      'ping',
      'help-lists-commands',
      'categories-read-only-listing',
      'validation-connect-rejected-outside-group',
      'simple-intent-phrase',
      'expense-phrase-redirect',
    ]) {
      expect(cases.some((item) => item.name === name)).toBe(true);
    }
    for (const item of cases) {
      expect(item.send.length).toBeGreaterThan(0);
      expect((item.expect?.length ?? 0) + (item.forbid?.length ?? 0)).toBeGreaterThan(0);
      expect(item.timeout_s).toBeGreaterThan(0);
      expect(item.timeout_s).toBeLessThanOrEqual(120);
    }
  });

  test('PR artifact jobs cannot read QA credentials, post a verdict or execute the browser', () => {
    const workflow = read('.github/workflows/rig-stage-build.yml');
    expect(workflow).not.toMatch(
      /stage-qa-driver|qa-cli|ssh |secrets\.|statuses: write|self-hosted/,
    );
    expect(workflow).toContain('path: stage-artifact/image.tar.gz');
  });
});
