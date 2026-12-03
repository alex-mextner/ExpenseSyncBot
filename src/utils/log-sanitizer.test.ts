// Synthetic boundary checks for structured logs and private traces.
import { describe, expect, test } from 'bun:test';
import pino from 'pino';
import { createLogSanitizer } from './log-sanitizer';

describe('shared log sanitizer', () => {
  test('scrubs numbered provider tokens, encryption keys and serialized sessions in mixins', () => {
    const secrets = {
      CLAUDE_API_TOKEN2: 'fixture-second-provider-credential',
      ENCRYPTION_KEY: 'fixture-encryption-key-material',
      USERBOT_SESSION: 'fixture-session-material',
    };
    const sanitizer = createLogSanitizer(JSON.parse, 'fixture-service', secrets);
    const lines: string[] = [];
    const logger = pino(
      {
        hooks: { streamWrite: sanitizer.line },
        mixin: () => ({ diagnostic: Object.values(secrets).join(' ') }),
      },
      {
        write: (line) => {
          lines.push(line);
        },
      },
    );
    logger.info({ event: 'dependency.failed', durationMs: 3 }, 'request failed');
    for (const secret of Object.values(secrets))
      expect(lines.join('').includes(secret)).toBe(false);
    expect(lines.join('')).toContain('dependency.failed');
  });

  test('retains real Error details and causes when sanitizing a secondary sink', () => {
    const sanitizer = createLogSanitizer(JSON.parse, 'fixture-service', {
      API_KEY: 'fixture-error-credential',
    });
    const error = new Error('provider fixture-error-credential', {
      cause: new TypeError('connection failed'),
    });
    const safe = sanitizer.value(error);
    expect(safe).toMatchObject({
      type: 'Error',
      message: 'provider [REDACTED]',
      cause: { type: 'TypeError', message: 'connection failed' },
    });
    expect(JSON.stringify(safe)).toContain('stack');
    expect(JSON.stringify(safe)).not.toContain('fixture-error-credential');
  });

  test('never returns the raw record when parsing fails', () => {
    const sanitizer = createLogSanitizer(JSON.parse, 'fixture-service', {});
    const safe = JSON.parse(sanitizer.line('invalid fixture-private-data'));
    expect(safe.event).toBe('logging.sanitization_failed');
    expect(safe.service).toBe('fixture-service');
    expect(JSON.stringify(safe)).not.toContain('fixture-private-data');
  });

  test('keeps private diagnostic content only in the restricted trace mode', () => {
    const sanitizer = createLogSanitizer(JSON.parse, 'fixture-service', {});
    const value = {
      body: { text: 'fixture diagnostic context', password: 'fixture password' },
      requestId: 'fixture-request',
    };
    expect(sanitizer.value(value)).toMatchObject({
      body: '[REDACTED]',
      requestId: 'fixture-request',
    });
    expect(sanitizer.value(value, false)).toMatchObject({
      body: { text: 'fixture diagnostic context', password: '[REDACTED]' },
    });
  });
  test('redacts signed URLs and session identifiers while preserving safe context', () => {
    const sanitizer = createLogSanitizer(JSON.parse, 'fixture-service', {
      AWS_SECRET_ACCESS_KEY: 'fixture-aws-signing-material',
    });
    const safe = sanitizer.value({
      sessionId: 'fixture-session-id',
      requestId: 'fixture-request',
      url: 'https://example.invalid/path?X-Amz-Signature=fixture-signature&count=3',
      note: 'fixture-aws-signing-material',
    });
    const output = JSON.stringify(safe);
    for (const secret of [
      'fixture-session-id',
      'fixture-signature',
      'fixture-aws-signing-material',
    ])
      expect(output.includes(secret)).toBe(false);
    expect(output).toContain('fixture-request');
    expect(output).toContain('count=3');
  });

  test('redacts short credentials by field without destroying ordinary diagnostic text', () => {
    const sanitizer = createLogSanitizer(JSON.parse, 'fixture-service', { PASSWORD: 'on' });
    expect(sanitizer.value({ password: 'on', status: 'connection ongoing' })).toEqual({
      password: '[REDACTED]',
      status: 'connection ongoing',
    });
  });

  test('secondary sink failures never throw or return the raw object', () => {
    const sanitizer = createLogSanitizer(JSON.parse, 'fixture-service', {});
    const value = Object.defineProperty({}, 'broken', {
      enumerable: true,
      get() {
        throw new Error('fixture-secret-in-getter');
      },
    });
    expect(() => sanitizer.value(value)).not.toThrow();
    expect(JSON.stringify(sanitizer.value(value))).not.toContain('fixture-secret-in-getter');
    expect(JSON.stringify(sanitizer.value(value))).toContain('sanitization_failed');
  });
  test('scrubs unconfigured credential assignments in diagnostic strings', () => {
    const sanitizer = createLogSanitizer(JSON.parse, 'fixture-service', {});
    const names = [
      'CLAUDE_API_TOKEN2',
      'ENCRYPTION_KEY',
      'AWS_SECRET_ACCESS_KEY',
      'session_id',
      'X-Amz-Signature',
    ];
    for (const name of names) {
      const safe = sanitizer.text(
        `${name}=fixture-unconfigured-credential event=provider.failed count=3`,
      );
      expect(safe).not.toContain('fixture-unconfigured-credential');
      expect(safe).toContain('event=provider.failed count=3');
    }
  });
});
