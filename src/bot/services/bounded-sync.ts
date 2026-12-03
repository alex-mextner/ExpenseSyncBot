/** Bound auto-sync waiting; operations must check cancellation before applying source data. */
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
    // Both source-sync callers check this abort after every await before synchronous DB writes.
    // A transport that never settles must not prevent retry after the caller's cooldown.
    if (pending.get(groupId) === result) pending.delete(groupId);
    expire(undefined);
  }, AUTO_SYNC_TIMEOUT_MS);
  const running = operation(controller.signal);
  const result = Promise.race([running, deadline]);
  pending.set(groupId, result);
  const settled = () => {
    clearTimeout(timer);
    // A late aborted source must not release a newer attempt's ownership.
    if (pending.get(groupId) === result) pending.delete(groupId);
  };
  void running.then(settled, settled);
  return result;
}
