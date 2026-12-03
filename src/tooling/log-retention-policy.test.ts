// Legacy app entrypoints must never prune; the machine timer owns archive deletion.
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const wrapper = join(import.meta.dir, '../../scripts/run-log-retention.sh');
const direct = join(import.meta.dir, '../../scripts/log-retention.py');
const directories: string[] = [];
const runLogDirectories = new Set<string>();

function fixture(): { root: string; logs: string; archive: string } {
  const root = mkdtempSync(join(tmpdir(), 'esb-retention-policy-'));
  directories.push(root);
  const logs = join(root, 'logs');
  mkdirSync(logs);
  const archive = join(logs, 'out_2026-03-29_12-56-59.log.gz');
  writeFileSync(archive, gzipSync('preserved synthetic history'));
  const old = Date.now() / 1000 - 240 * 86400;
  utimesSync(archive, old, old);
  return { root, logs, archive };
}

afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
  for (const path of runLogDirectories) rmSync(path, { recursive: true, force: true });
  runLogDirectories.clear();
});

function run(
  box: { root: string; logs: string },
  directEntry = false,
  extraEnv: { [key: string]: string } = {},
  completeSnapshot = false,
) {
  const argumentsForRun = ['--root', box.logs, '--max-files', '0', '--min-free-mb', '999999999'];
  // These fixtures own newly created files. Inject a complete empty descriptor snapshot
  // only for compression behavior; CLI preservation tests use actual /proc visibility.
  const isolatedArchive = [
    'import importlib.util,sys',
    'spec=importlib.util.spec_from_file_location("retention_fixture",sys.argv[1])',
    'module=importlib.util.module_from_spec(spec);sys.modules[spec.name]=module;spec.loader.exec_module(module)',
    'module.open_file_identities=lambda:set()',
    'raise SystemExit(module.main(sys.argv[2:]))',
  ].join('\n');
  const result = spawnSync(
    completeSnapshot || directEntry ? 'python3' : 'bash',
    completeSnapshot
      ? ['-c', isolatedArchive, direct, ...argumentsForRun]
      : directEntry
        ? [direct, ...argumentsForRun]
        : [wrapper, ...argumentsForRun.slice(2)],
    {
      encoding: 'utf8',
      env: {
        PATH: process.env['PATH'],
        LOGS_ROOT: box.logs,
        ENV_FILE: join(box.root, 'absent.env'),
        BOT_LOG_RETENTION_CONFIG: join(box.root, 'absent.json'),
        ...extraEnv,
      },
    },
  );
  for (const match of result.stderr.matchAll(
    /LOG_PATH=(\/tmp\/esb-log-retention-[^/\s]+)\/run.log/g,
  )) {
    if (match[1]) runLogDirectories.add(match[1]);
  }
  return result;
}

describe('non-destructive legacy retention compatibility', () => {
  test('file count and low disk flags cannot delete even old small archives', () => {
    const box = fixture();
    const before = readFileSync(box.archive);
    const result = run(box);
    expect(existsSync(box.archive)).toBe(true);
    expect(result.status).toBe(0);
    expect(readFileSync(box.archive)).toEqual(before);
  });

  test('direct Python entrypoint also cannot reactivate obsolete pruning', () => {
    const box = fixture();
    const result = run(box, true);
    expect(existsSync(box.archive)).toBe(true);
    expect(result.status).toBe(0);
  });

  test('archive-only fallback compresses closed rotated logs without losing evidence', () => {
    const box = fixture();
    const plain = join(box.logs, 'out_2026-04-01_12-00-00.log');
    writeFileSync(plain, 'closed synthetic log\n');
    const old = Date.now() / 1000 - 60 * 86400;
    utimesSync(plain, old, old);
    const result = run(box, false, {}, true);
    expect(existsSync(box.archive)).toBe(true);
    expect(result.status).toBe(0);
    expect(existsSync(`${plain}.gz`)).toBe(true);
  });
});

describe('installed shared retention marker', () => {
  function marker(box: { root: string }, content: string): { [key: string]: string } {
    const config = join(box.root, 'shared.json');
    const executable = join(box.root, 'shared-helper');
    const timer = join(box.root, 'shared.timer');
    writeFileSync(timer, '[Timer]\nOnCalendar=hourly\n');
    writeFileSync(config, content);
    writeFileSync(executable, '#!/bin/sh\nexit 99\n', { mode: 0o700 });
    return {
      BOT_LOG_RETENTION_CONFIG: config,
      BOT_LOG_RETENTION_BIN: executable,
      BOT_LOG_RETENTION_TIMER: timer,
    };
  }

  test('valid common-service marker delegates authority without calling the privileged helper', () => {
    const box = fixture();
    const plain = join(box.logs, 'out_2026-04-01_12-00-00.log');
    writeFileSync(plain, 'private fixture');
    const old = Date.now() / 1000 - 60 * 86400;
    utimesSync(plain, old, old);
    const result = run(
      box,
      false,
      marker(box, JSON.stringify({ version: 1, managed_by: 'bot-log-retention' })),
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('MANAGED_BY bot-log-retention.timer');
    expect(existsSync(plain)).toBe(true);
    expect(existsSync(`${plain}.gz`)).toBe(false);
  });

  test('unrelated JSON file cannot suppress archive-only fallback', () => {
    const box = fixture();
    const plain = join(box.logs, 'out_2026-04-01_12-00-00.log');
    writeFileSync(plain, 'private fixture');
    const old = Date.now() / 1000 - 60 * 86400;
    utimesSync(plain, old, old);
    const result = run(box, false, marker(box, '{}'), true);
    expect(result.status).toBe(0);
    expect(existsSync(`${plain}.gz`)).toBe(true);
    expect(result.stdout).toContain('archive-only');
  });
});

test('an old rotated filename is preserved while a writer still holds it open', () => {
  const box = fixture();
  const plain = join(box.logs, 'out_2026-04-01_12-00-00.log');
  writeFileSync(plain, 'writer still owns this file');
  const handle = openSync(plain, 'a');
  try {
    const old = Date.now() / 1000 - 60 * 86400;
    utimesSync(plain, old, old);
    const result = run(box);
    expect(result.status).toBe(0);
    expect(existsSync(plain)).toBe(true);
    expect(existsSync(`${plain}.gz`)).toBe(false);
  } finally {
    closeSync(handle);
  }
});
