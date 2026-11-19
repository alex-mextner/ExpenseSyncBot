/** Managed cloud gates retain argument boundaries, resource defaults and private diagnostics. */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

const ROOT = join(import.meta.dir, '../..');
const SCRIPT = join(ROOT, 'scripts/run-heavy-check.sh');

function run(args: string[], { runner = true, exit = 0 } = {}) {
  const dir = mkdtempSync(join(ROOT, '.tmp-heavy-check-'));
  const bin = join(dir, 'mock binaries');
  mkdirSync(bin);
  for (const name of ['date', 'mktemp']) {
    const binary = Bun.which(name);
    if (!binary) throw new Error(`${name} is required for the shell fixture`);
    symlinkSync(binary, join(bin, name));
  }
  if (runner) {
    writeFileSync(join(bin, 'runpod-run'), `#!/bin/sh\nprintf '%s\\n' "$@"\nexit ${exit}\n`, {
      mode: 0o755,
    });
  }
  let logPath: string | undefined;
  try {
    const result = spawnSync('/bin/sh', [SCRIPT, ...args], {
      cwd: ROOT,
      // These flags never authorize running a heavy check on the calling machine.
      env: { PATH: bin, CI: '1', RUNPOD_RUN: '1' },
      encoding: 'utf8',
    });
    logPath = result.stderr.match(
      /^run-heavy-check log: (\/tmp\/esb-heavy-check\.[^\n]+\/run\.log)$/m,
    )?.[1];
    if (!logPath) throw new Error(`Missing automatic log: ${result.stderr}`);
    return {
      ...result,
      log: readFileSync(logPath, 'utf8'),
      logMode: statSync(logPath).mode & 0o777,
      logDirMode: statSync(dirname(logPath)).mode & 0o777,
    };
  } finally {
    if (logPath) rmSync(dirname(logPath), { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('managed heavy-check gate', () => {
  test('forwards argument boundaries and privately logs only safe diagnostics', () => {
    const result = run(['--', 'bun', 'run', 'test', 'argument with spaces']);
    expect(result.status).toBe(0);
    expect(result.stdout.split('\n').filter(Boolean)).toEqual([
      '--cpu',
      'cpu5c-4',
      '--',
      'env',
      'TEST_CONCURRENCY=4',
      'bun',
      'run',
      'test',
      'argument with spaces',
    ]);
    expect(result.log).toContain('stage=runpod check=test');
    expect(result.log).toContain('stage=complete exit=0 elapsed_seconds=');
    expect(result.log).not.toContain('argument with spaces');
    expect(result.logMode).toBe(0o600);
    expect(result.logDirMode).toBe(0o700);
    expect(result.stderr.match(/run-heavy-check log:/g)).toHaveLength(2);
  });

  test('preserves and records a failed remote gate exit status', () => {
    const result = run(['--', 'bun', 'run', 'type-check'], { exit: 23 });
    expect(result.status).toBe(23);
    expect(result.stdout).toBe(
      '--cpu\ncpu5c-4\n--\nenv\nTEST_CONCURRENCY=4\nbun\nrun\ntype-check\n',
    );
    expect(result.log).toContain('stage=complete exit=23');
  });

  test('fails closed and logs missing runner despite CI environment flags', () => {
    const result = run(['--', '/bin/sh', '-c', 'echo LOCAL_FALLBACK'], { runner: false });
    expect(result.status).toBe(127);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('runpod-run is required');
    expect(result.log).toContain('no local fallback');
    expect(result.log).toContain('stage=complete exit=127');
    expect(result.log).not.toContain('LOCAL_FALLBACK');
  });

  test('rejects and logs an empty command before invoking the runner', () => {
    const result = run(['--']);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.log).toContain('Usage:');
    expect(result.log).toContain('stage=complete exit=2');
  });
});

test('RunPod git exclusions keep dotenv variants and interrupted hook sandboxes local without hiding examples', () => {
  const dir = mkdtempSync(join(ROOT, '.tmp-heavy-check-privacy-'));
  // Git hooks export GIT_DIR/GIT_INDEX_FILE; never let this fixture touch the caller's index.
  const gitEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
  );
  gitEnv['GIT_CONFIG_GLOBAL'] = '/dev/null';
  gitEnv['GIT_CONFIG_NOSYSTEM'] = '1';
  const secrets = [
    '.env',
    '.env.staging',
    '.env.staging.local',
    '.env.production',
    '.envrc',
    '.env-prod',
    '.env_local',
    'miniapp/.env-prod',
    '.env.stage.bak-fixture',
    'miniapp/.env.staging.local',
    '.tmp-heavy-check-interrupted/runpod-run',
    '.tmp-hooks-guard-interrupted/runpod-run',
  ];
  const sources = ['.env.example', 'miniapp/.env.example', 'src/check.ts', 'README.md'];
  try {
    expect(spawnSync('git', ['init', '--quiet', dir], { env: gitEnv }).status).toBe(0);
    writeFileSync(join(dir, '.gitignore'), readFileSync(join(ROOT, '.gitignore')));
    for (const path of [...secrets, ...sources]) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), 'synthetic fixture only\n');
    }
    // The installed managed runner also excludes ignored tracked files.
    expect(spawnSync('git', ['-C', dir, 'add', '-f', '.env.staging'], { env: gitEnv }).status).toBe(
      0,
    );
    const ignored = spawnSync(
      'git',
      [
        '-C',
        dir,
        '-c',
        'core.excludesFile=/dev/null',
        'check-ignore',
        '--no-index',
        '-z',
        '--stdin',
      ],
      {
        input: [...secrets, ...sources].join('\0'),
        encoding: 'utf8',
        env: gitEnv,
      },
    );
    expect(ignored.status).toBe(0);
    const ignoredPaths = ignored.stdout.split('\0').filter(Boolean);
    for (const path of secrets) expect(ignoredPaths).toContain(path);
    for (const path of sources) expect(ignoredPaths).not.toContain(path);
    const trackedIgnored = spawnSync(
      'git',
      [
        '-C',
        dir,
        '-c',
        'core.excludesFile=/dev/null',
        'ls-files',
        '-z',
        '--cached',
        '--ignored',
        '--exclude-standard',
      ],
      { encoding: 'utf8', env: gitEnv },
    );
    expect(trackedIgnored.status).toBe(0);
    expect(trackedIgnored.stdout.split('\0')).toContain('.env.staging');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
