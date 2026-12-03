// Failed private trace writes must be observable without crashing the caller or flooding logs.
import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMockLogger } from '../../test-utils/mocks/logger';

const logMock = createMockLogger();
mock.module('../../utils/logger', () => ({ createLogger: () => logMock, logger: logMock }));
const { AiDebugLogger, AiDebugRunContext } = await import('./debug-logger');
const directories: string[] = [];

afterEach(() => {
  mock.restore();
  logMock.warn.mockClear();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function directory(): string {
  const dir = mkdtempSync(join(tmpdir(), 'esb-trace-failure-'));
  directories.push(dir);
  return dir;
}

describe('trace failure diagnostics', () => {
  test('warns once per minute and counts suppressed write failures without logging the trace payload', () => {
    const clock = spyOn(Date, 'now').mockReturnValue(100000);
    const context = new AiDebugRunContext(
      join(directory(), 'missing', 'trace.log'),
      1,
      -2,
      undefined,
      'Synthetic',
      'PRIVATE_TRACE_SENTINEL',
    );
    expect(() => context.flush()).not.toThrow();
    expect(() => context.flush()).not.toThrow();
    expect(logMock.warn).toHaveBeenCalledTimes(1);
    expect(logMock.warn.mock.calls[0]?.[0]).toMatchObject({
      event: 'ai_debug.write_failed',
      suppressed: 0,
    });
    expect(JSON.stringify(logMock.warn.mock.calls)).not.toContain('PRIVATE_TRACE_SENTINEL');
    clock.mockReturnValue(160001);
    context.flush();
    expect(logMock.warn).toHaveBeenCalledTimes(2);
    expect(logMock.warn.mock.calls[1]?.[0]).toMatchObject({
      event: 'ai_debug.write_failed',
      suppressed: 1,
    });
  });

  test('reports a directory creation failure without crashing conversation handling', () => {
    spyOn(Date, 'now').mockReturnValue(220002);
    const root = join(directory(), 'not-a-directory');
    writeFileSync(root, 'fixture');
    const logger = new AiDebugLogger(true, root);
    expect(() =>
      logger.createRunContext(1, -2, undefined, 'Synthetic', 'PRIVATE_TRACE_SENTINEL'),
    ).not.toThrow();
    expect(logMock.warn).toHaveBeenCalledTimes(1);
    expect(logMock.warn.mock.calls[0]?.[0]).toMatchObject({ event: 'ai_debug.directory_failed' });
  });
});
