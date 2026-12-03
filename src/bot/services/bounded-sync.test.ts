/** A deadline aborts stale sync work without letting its late result replace a newer attempt. */
import { beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { createMockLogger } from '../../test-utils/mocks/logger';

const logger = createMockLogger();
mock.module('../../utils/logger', () => ({ createLogger: () => logger }));
const { runBoundedSync } = await import('./bounded-sync');

beforeEach(() => {
  logger.warn.mockClear();
  logger.error.mockClear();
});

test.each([
  true,
  false,
])('returns the known source outcome and releases ownership', async (changed) => {
  const pending = new Map<number, Promise<boolean | undefined>>();
  expect(await runBoundedSync(pending, 7, async () => changed)).toBe(changed);
  expect(pending.size).toBe(0);
  expect(logger.warn).not.toHaveBeenCalled();
  expect(logger.error).not.toHaveBeenCalled();
});

test('preserves an actual source rejection and releases settled ownership', async () => {
  const pending = new Map<number, Promise<boolean | undefined>>();
  const failure = new Error('Source unavailable');
  await expect(
    runBoundedSync(pending, 7, async () => {
      throw failure;
    }),
  ).rejects.toBe(failure);
  expect(pending.size).toBe(0);
  expect(logger.warn).not.toHaveBeenCalled();
  expect(logger.error).not.toHaveBeenCalled();
});

test('an aborted deadline releases ownership and its late result cannot replace a newer attempt', async () => {
  const pending = new Map<number, Promise<boolean | undefined>>();
  let releaseOld: (changed: boolean) => void = () => {};
  const oldSource = new Promise<boolean>((resolve) => {
    releaseOld = resolve;
  });
  let releaseNew: (changed: boolean) => void = () => {};
  const newSource = new Promise<boolean>((resolve) => {
    releaseNew = resolve;
  });
  let signal: AbortSignal | undefined;
  let expire: (() => void) | undefined;
  const originalTimeout = globalThis.setTimeout;
  const timers: ReturnType<typeof setTimeout>[] = [];
  const timerSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
    ...[handler, , ...args]: Parameters<typeof setTimeout>
  ) => {
    if (typeof handler !== 'function') throw new Error('Expected deadline callback');
    expire = () => handler(...args);
    const timer = originalTimeout(() => {}, 60_000);
    timers.push(timer);
    return timer;
  }) as typeof setTimeout);
  try {
    const first = runBoundedSync(pending, 7, (abortSignal) => {
      signal = abortSignal;
      return oldSource;
    });
    expect(pending.get(7)).toBe(first);
    expect(expire).toBeDefined();
    expire?.();
    expect(await first).toBeUndefined();
    expect(signal?.aborted).toBe(true);
    expect(pending.has(7)).toBe(false);
    const second = runBoundedSync(pending, 7, () => newSource);
    releaseOld(true);
    await oldSource;
    expect(pending.get(7)).toBe(second);
    expect(await first).toBeUndefined();
    releaseNew(false);
    expect(await second).toBe(false);
    expect(pending.size).toBe(0);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.error).not.toHaveBeenCalled();
  } finally {
    releaseOld(true);
    releaseNew(false);
    await Promise.all([oldSource, newSource]);
    timerSpy.mockRestore();
    for (const timer of timers) clearTimeout(timer);
  }
});
