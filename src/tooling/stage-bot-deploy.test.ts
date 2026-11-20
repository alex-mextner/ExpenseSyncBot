// The shared Rig runtime replaces inline PM2 deploy scripts; these tests pin its app inputs.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '../..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const policy = JSON.parse(read('.rig/bot-stage.json'));
const dockerfile = read('.rig/stage.Dockerfile');
const ignored = read('.dockerignore').split('\n');

describe('ExpenseSyncBot input to the isolated Rig runtime', () => {
  test('the image excludes host state and runs as the fixed unprivileged identity', () => {
    expect(dockerfile).toContain('USER 65532:65532');
    expect(dockerfile).toContain('--no-env-file');
    expect(read('.github/workflows/deploy.yml')).not.toContain('stage-follow-main.sh');
    expect(dockerfile).not.toMatch(/COPY\s+\.|VOLUME|\.env|docker\.sock|privileged/);
    for (const entry of ['.git', '.env*', 'data', 'logs', '**/*.db', '**/*.session']) {
      expect(ignored).toContain(entry);
    }
  });

  test('dependencies come from the frozen lockfile and the base image is immutable', () => {
    expect(dockerfile).toMatch(/FROM oven\/bun:1\.4\.2@sha256:[a-f0-9]{64}/);
    expect(dockerfile).toContain('bun install --frozen-lockfile --ignore-scripts');
  });

  test('PR runtime cannot ask for production credentials or paths', () => {
    expect(policy.env_allowlist).toEqual(['BOT_TOKEN']);
    expect(policy.defaults.RIG_STAGE_LIMITED).toBe('true');
    expect(Object.keys(policy.defaults)).not.toContain('BOT_TOKEN');
    expect(JSON.stringify(policy)).not.toMatch(
      /\/var\/www|\/opt\/hypercal|\.env|API_KEY|API_TOKEN|CLIENT_SECRET/,
    );
    expect(policy.telegram_username).toBe('ExpenseSyncStageBot');
  });

  test('only Telegram and the public currency-rate service are reachable', () => {
    expect(policy.network_hosts).toEqual(['api.telegram.org', 'open.er-api.com']);
    expect(policy.redis).toBe(false);
    expect(policy.memory_mb).toBe(384);
    expect(policy.cpus).toBe(0.5);
    expect(policy.ttl_seconds).toBe(1800);
  });
});
