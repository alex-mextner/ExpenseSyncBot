/** A table tool waits for its real delivery outcome and refuses an absent publication guard. */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { createMockLogger } from '../../test-utils/mocks/logger';
import type { TableMessageInput } from '../render/table-message';

const logMock = createMockLogger();
mock.module('../../utils/logger.ts', () => ({ createLogger: () => logMock, logger: logMock }));
const { ctx, executeTool, resetAllMocks } = await import('./tool-executor.test-support');
const input = { title: 'Expenses', markdown: '| ID | Amount EUR |\n|---|---|\n| 42 | 10.00 |' };
beforeEach(() => {
  resetAllMocks();
  logMock.error.mockClear();
  logMock.warn.mockClear();
});
afterEach(() => {
  expect(logMock.error).not.toHaveBeenCalled();
  expect(logMock.warn).not.toHaveBeenCalled();
});

test.each([
  false,
  true,
])('table result waits for acknowledgment: delivered=%s', async (acknowledged) => {
  let release = (value: boolean) => {
    void value;
  };
  let markStarted = () => {};
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const delivery = new Promise<boolean>((resolve) => {
    release = resolve;
  });
  let observedGuard: (() => boolean) | undefined;
  const sendTable = mock((table: TableMessageInput, isCurrent?: () => boolean) => {
    expect(table).toEqual(input);
    observedGuard = isCurrent;
    markStarted();
    return delivery;
  });
  let settled = false;
  const context = { ...ctx, tablePublicationGuard: () => true, sendTable };
  const running = executeTool('render_table', input, context).then((result) => {
    settled = true;
    return result;
  });
  await started;
  await Promise.resolve();
  await Promise.resolve();
  const settledWhilePending = settled;
  release(acknowledged);
  const result = await running;
  expect(settledWhilePending).toBe(false);
  expect(sendTable).toHaveBeenCalledTimes(1);
  expect(observedGuard?.()).toBe(true);
  expect(result.success).toBe(acknowledged);
  if (acknowledged) expect(result.output).toBe('Таблица отправлена в чат.');
  else {
    expect(result.output).toBeUndefined();
    expect(result.error).toContain('not fully acknowledged');
    expect(result.operationNotRun).not.toBe(true);
  }
});

test('a missing evidence guard refuses before invoking the sender', async () => {
  const sendTable = mock(async () => true);
  const result = await executeTool('render_table', input, { ...ctx, sendTable });
  expect(result).toMatchObject({ success: false, operationNotRun: true, dataChanged: false });
  expect(sendTable).not.toHaveBeenCalled();
});
