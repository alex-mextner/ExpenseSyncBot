import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '../..');
const read = (name: string) => readFileSync(join(root, name), 'utf8');

test('deployment announcements have a scoped migration quiet control', () => {
  const deploy = read('.github/workflows/deploy.yml');
  expect(deploy.includes("vars.RIG_BOT_MIGRATION_QUIET != 'true'")).toBe(true);
  const stage = read('.github/workflows/stage-bot.yml');
  expect(stage).toContain('RIG_BOT_MIGRATION_QUIET:');
  expect(stage).toMatch(/\$\{RIG_BOT_MIGRATION_QUIET:-false\}/);
  const follow = read('scripts/stage-follow-main.sh');
  expect(follow).toMatch(/\$\{RIG_BOT_MIGRATION_QUIET:-false\}/);
  expect(follow).toContain('sendMessage');
});
