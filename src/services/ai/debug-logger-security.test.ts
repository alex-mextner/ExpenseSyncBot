// Real-file regression checks for credential-safe, restricted private AI traces.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AiDebugLogger, AiDebugRunContext } from './debug-logger';

const token = '1234567890:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi';
const temporaryDirectories: string[] = [];

function directory(): string {
  const path = mkdtempSync(join(tmpdir(), 'esb-trace-security-'));
  temporaryDirectories.push(path);
  return path;
}

afterEach(() => {
  for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('private AI trace output', () => {
  test('redacts credentials in every external input before truncation', () => {
    const file = join(directory(), 'trace.log');
    const context = new AiDebugRunContext(
      file,
      1,
      -2,
      undefined,
      'Synthetic',
      'synthetic user message',
    );
    context.logSystemPrompt(`Use https://api.telegram.org/bot${token}/getMe`);
    context.logHistory([{ role: 'user', content: `${'x'.repeat(480)} ${token}` }]);
    context.logToolCall('synthetic_tool', {
      password: 'TRACE_PASSWORD_SENTINEL',
      nested: { access_token: token },
    });
    context.logToolResult('synthetic_tool', false, `${'x'.repeat(380)} ${token}`);
    context.logAiText(`${'x'.repeat(580)} ${token}`);
    context.logFinal(`${'x'.repeat(580)} ${token}`, 1);
    context.logError(`${'x'.repeat(580)} ${token}`);
    context.flush();
    const output = readFileSync(file, 'utf8');
    expect(output).not.toContain(token);
    expect(output).not.toContain(token.slice(0, 15));
    expect(output).not.toContain('TRACE_PASSWORD_SENTINEL');
    expect(output).toContain('synthetic user message');
    expect(output).toContain('synthetic_tool');
    expect(output).toContain('## FINAL');
  });

  test('creates new trace files and chat directories privately', () => {
    const previousUmask = process.umask(0o022);
    try {
      const root = directory();
      const logger = new AiDebugLogger(true, root);
      logger.createRunContext(1, -2, undefined, 'Synthetic', 'hello')?.flush();
      const chatDirectory = join(root, 'chats', '-2');
      const files = readdirSync(chatDirectory);
      expect(files).toHaveLength(1);
      expect(statSync(chatDirectory).mode & 0o777).toBe(0o700);
      expect(statSync(join(chatDirectory, files[0] ?? '')).mode & 0o777).toBe(0o600);
    } finally {
      process.umask(previousUmask);
    }
  });

  test('preserves existing trace content while restricting the file on append', () => {
    const previousUmask = process.umask(0o022);
    try {
      const file = join(directory(), 'trace.log');
      writeFileSync(file, 'prior forensic evidence\n', { mode: 0o644 });
      const context = new AiDebugRunContext(file, 1, -2, undefined, 'Synthetic', 'hello');
      context.flush();
      expect(readFileSync(file, 'utf8')).toStartWith('prior forensic evidence\n');
      expect(statSync(file).mode & 0o777).toBe(0o600);
    } finally {
      process.umask(previousUmask);
    }
  });
});
