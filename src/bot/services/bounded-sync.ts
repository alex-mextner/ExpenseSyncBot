/** Bound auto-sync waiting without abandoning a still-running source operation. */
import { createLogger } from '../../utils/logger.ts';

const logger = createLogger('bounded-sync');
// A freshness read must leave time for the agent to finish its response.
const AUTO_SYNC_TIMEOUT_MS = 30_000;

export function runBoundedSync(
  pending: Map<number, Promise<boolean | undefined>>,
  groupId: number,
  operation: (signal: AbortSignal) => Promise<boolean | undefined>,
): Promise<boolean | undefined> {
  const controller = new AbortController();
  let expire: (value: undefined) => void = () => {};
  const deadline = new Promise<undefined>((resolve) => {
    expire = resolve;
  });
  const timer = setTimeout(() => {
    controller.abort(new Error('Auto-sync read deadline exceeded'));
    logger.warn({ groupId }, '[AUTO-SYNC] Read timed out; outcome remains unknown');
    expire(undefined);
  }, AUTO_SYNC_TIMEOUT_MS);
  const running = operation(controller.signal);
  const result = Promise.race([running, deadline]);
  pending.set(groupId, result);
  const settled = () => {
    clearTimeout(timer);
    // A transport may ignore abort. Keep ownership until it actually settles;
    // sync callers also check the signal before any local database mutation.
    if (pending.get(groupId) === result) pending.delete(groupId);
  };
  void running.then(settled, settled);
  return result;
}
