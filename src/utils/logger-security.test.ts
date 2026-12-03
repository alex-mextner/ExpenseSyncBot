// Exercise real Pino output with synthetic credentials and private payloads.
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const configuredSecret = 'synthetic-configured-credential-q7x9z2';
const telegramToken = '1234567890:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi';
const loggerPath = join(import.meta.dir, 'logger.ts');

function emittedRecord(nodeEnvironment = 'production'): {
  output: string;
  record: { [key: string]: unknown };
} {
  const directory = mkdtempSync(join(tmpdir(), 'esb-logger-security-'));
  try {
    const script = [
      `import { createLogger } from ${JSON.stringify(loggerPath)};`,
      `const cause = new Error('synthetic root cause Bearer ${configuredSecret}');`,
      `const err = Object.assign(new Error('provider request failed', { cause }), { status: 429, httpRequest: { headers: { authorization: 'Bearer ${configuredSecret}' }, body: { messages: [{ role: 'user', content: 'PRIVATE_BODY_SENTINEL' }] } } });`,
      `createLogger('security-test').child({ requestId: 'request-123', nested: { password: 'NESTED_PASSWORD_SENTINEL' } }).error({ err, provider: 'synthetic', durationMs: 12, url: 'https://example.invalid/bot${telegramToken}/sendMessage?access_token=${configuredSecret}' }, 'provider failed %s', '${configuredSecret}');`,
    ].join('\n');
    const result = spawnSync(process.execPath, ['--eval', script], {
      cwd: directory,
      env: {
        ...(!nodeEnvironment ? {} : { NODE_ENV: nodeEnvironment }),
        LOG_LEVEL: 'debug',
        LOG_TEST_API_KEY: configuredSecret,
      },
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    return { output: result.stdout, record: JSON.parse(result.stdout.trim()) };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe('central log privacy boundary', () => {
  test('removes credentials from child bindings, URL, message arguments, and nested error cause', () => {
    const { output } = emittedRecord();
    for (const secret of [configuredSecret, telegramToken, 'NESTED_PASSWORD_SENTINEL']) {
      expect(output).not.toContain(secret);
    }
  });

  test('removes provider request bodies while preserving structured diagnosis and correlation', () => {
    const { output, record } = emittedRecord();
    expect(output).not.toContain('PRIVATE_BODY_SENTINEL');
    expect(record['level']).toBe(50);
    expect(typeof record['time']).toBe('number');
    expect(record['module']).toBe('security-test');
    expect(record['requestId']).toBe('request-123');
    expect(record['provider']).toBe('synthetic');
    expect(record['durationMs']).toBe(12);
    expect(record['err']).toMatchObject({ type: 'Error', status: 429 });
    expect(output).toContain('provider request failed');
    expect(output).toContain('synthetic root cause');
    expect(output).toContain('stack');
  });

  test('adds common service and environment fields to emitted JSON', () => {
    const { record } = emittedRecord();
    expect(record['service']).toBe('expense-sync-bot');
    expect(record['environment']).toBe('production');
  });
  test('emits production JSON when NODE_ENV is absent', () => {
    const { record } = emittedRecord('');
    expect(record['environment']).toBe('production');
    expect(record['level']).toBe(50);
    expect(typeof record['time']).toBe('number');
  });
});
