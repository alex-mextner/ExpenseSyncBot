// Preserves full-suite push gating while routing execution to the approved isolated runner.
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '../..');
const SCRIPT = join(ROOT, 'scripts/pre-push-tests.sh');
const SHA = 'a'.repeat(40);
const ZERO = '0'.repeat(40);

/** One `<local ref> <local sha> <remote ref> <remote sha>` line, as git feeds a pre-push hook. */
const refLine = (remoteRef: string, localSha = SHA) =>
  `refs/heads/x ${localSha} ${remoteRef} ${ZERO}\n`;

/**
 * Runs the pre-push test command with `stdin` as git's ref lines, in a throwaway HOME whose
 * server-run stand-in records its arguments instead of running the suite.
 */
function runHook(stdin: string) {
  const home = mkdtempSync(join(tmpdir(), 'esb-pre-push-'));
  try {
    const serverRun = join(home, '.agents/skills/server-offload/server-run');
    const calls = join(home, 'server-run.calls');
    mkdirSync(join(serverRun, '..'), { recursive: true });
    writeFileSync(serverRun, `#!/bin/sh\necho "$*" >> '${calls}'\n`, { mode: 0o755 });
    const result = spawnSync('sh', [SCRIPT], {
      env: { ...process.env, HOME: home },
      input: stdin,
      encoding: 'utf8',
    });
    const ran = existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter(Boolean) : [];
    return { status: result.status, stderr: result.stderr, ran };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

describe('pre-push test command', () => {
  test('a push of checkpoint refs only skips the suite', () => {
    const r = runHook(refLine('refs/wip/feat/x/20261203T000000Z'));
    expect(r.status).toBe(0);
    expect(r.ran).toEqual([]);
    expect(r.stderr).toContain('skipping the test run');
  });

  test('a push of archive branches and checkpoints, deletions included, skips the suite', () => {
    const r = runHook(
      refLine('refs/heads/archive/fix/y-1234567') +
        refLine('refs/wip/y/20261203T000000Z') +
        refLine('refs/heads/archive/old-7654321', ZERO),
    );
    expect(r.status).toBe(0);
    expect(r.ran).toEqual([]);
  });

  test('a preservation ref pushed together with a branch still runs the suite', () => {
    const mixed = refLine('refs/wip/y/20261203T000000Z') + refLine('refs/heads/fix/340-z');
    // A final line with no trailing newline is judged too, not dropped by read's end-of-input status.
    for (const input of [mixed, mixed.slice(0, -1)]) {
      const r = runHook(input);
      expect(r.status).toBe(0);
      expect(r.ran).toEqual(['--timeout 900 -- env TEST_CONCURRENCY=6 bun run test']);
    }
  });

  test('a branch whose name merely contains archive or wip still runs the suite', () => {
    const r = runHook(refLine('refs/heads/feat/archive/x') + refLine('refs/heads/wip/x'));
    expect(r.ran).toEqual(['--timeout 900 -- env TEST_CONCURRENCY=6 bun run test']);
  });

  test('a local ref with spaces naming a preservation ref is not read as the destination', () => {
    const r = runHook(`HEAD^{/fix refs/wip/x message} ${SHA} refs/heads/main ${ZERO}\n`);
    expect(r.ran).toEqual(['--timeout 900 -- env TEST_CONCURRENCY=6 bun run test']);
  });

  test('no ref lines (a manual `lefthook run pre-push`) runs the suite', () => {
    expect(runHook('').ran).toEqual(['--timeout 900 -- env TEST_CONCURRENCY=6 bun run test']);
  });

  test("the suite's failure fails the push", () => {
    const home = mkdtempSync(join(tmpdir(), 'esb-pre-push-'));
    try {
      const serverRun = join(home, '.agents/skills/server-offload/server-run');
      mkdirSync(join(serverRun, '..'), { recursive: true });
      writeFileSync(serverRun, '#!/bin/sh\nexit 3\n', { mode: 0o755 });
      const result = spawnSync('sh', [SCRIPT], {
        env: { ...process.env, HOME: home },
        input: refLine('refs/heads/main'),
        encoding: 'utf8',
      });
      expect(result.status).toBe(3);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

test('missing runner fails closed without a local full-suite fallback', () => {
  const taskHome = mkdtempSync(join(tmpdir(), 'esb-pre-push-no-runner-'));
  try {
    const result = spawnSync('/bin/sh', [SCRIPT], {
      env: { ...process.env, HOME: taskHome, PATH: taskHome },
      input: refLine('refs/heads/feature'),
      encoding: 'utf8',
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('no local fallback');
  } finally {
    rmSync(taskHome, { recursive: true, force: true });
  }
});
