/** Run trajectory state and best-effort persistence; no tool or recovery authority. */
import { database } from '../../database';
import type { AgentRunOutcome } from '../../database/repositories/agent-trajectory.repository';
import { createLogger } from '../../utils/logger.ts';
import { type FinalizeReason, StallGuard } from './stall-guard';
import type { AgentContext } from './types';

const logger = createLogger('agent');

/** One agent run as the stall guard and the trajectory log see it. */
export interface RunTrajectory {
  startedAt: number;
  /** Seed of this run's feature hashes (hashFeature); never stored. */
  hashSeed: number;
  guard: StallGuard;
  /** Providers the run was handed away from; every later round skips them. */
  excludedProviders: string[];
  /** Providers that answered a round, in first-use order. */
  providers: string[];
  lastProvider: string | null;
  finalizeReason: FinalizeReason | null;
  /** The stall guard intervened (nudge or handoff): later rounds run on the repair role. */
  repairing: boolean;
}

export function newTrajectory(startedAt: number): RunTrajectory {
  return {
    startedAt,
    hashSeed: Math.floor(Math.random() * 2 ** 32),
    guard: new StallGuard(),
    excludedProviders: [],
    providers: [],
    lastProvider: null,
    finalizeReason: null,
    repairing: false,
  };
}

export function recordTrajectory(
  ctx: AgentContext,
  run: RunTrajectory,
  now: () => number,
  outcome: AgentRunOutcome,
  errorKind: string | null,
): void {
  try {
    database.agentTrajectories.create({
      groupId: ctx.groupId,
      startedAt: run.startedAt,
      finishedAt: now(),
      outcome,
      errorKind,
      isMention: ctx.isMention === true,
      // Every call the model made in a tool round, malformed ones included — the same calls
      // the round rows list.
      toolCalls: run.guard.entries.reduce((sum, entry) => sum + entry.calls.length, 0),
      nudges: run.guard.nudges,
      handoffs: run.guard.handoffs,
      providers: run.providers,
      answerProvider: outcome === 'error' ? null : run.lastProvider,
      finalizeReason: run.finalizeReason,
      rounds: run.guard.entries.map((entry) => ({
        round: entry.round,
        provider: entry.provider,
        elapsedMs: entry.elapsedMs,
        calls: entry.calls,
        decision: entry.decision.action,
        reason:
          'signal' in entry.decision
            ? entry.decision.signal
            : 'reason' in entry.decision
              ? entry.decision.reason
              : null,
      })),
    });
  } catch (err) {
    logger.error({ err }, '[AGENT] Failed to record the run trajectory');
  }
}
