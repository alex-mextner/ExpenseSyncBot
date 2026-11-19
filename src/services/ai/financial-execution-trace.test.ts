/** Ordinary unit tests for the separate bounded execution journal. No model or network calls. */
import { describe, expect, test } from 'bun:test';
import { FinancialEvidence } from './financial-evidence';
import { FinancialExecutionTrace } from './financial-execution-trace';
import type { ToolResult } from './types';

describe('FinancialExecutionTrace', () => {
  test('preserves a blocked attempt, prior calculation and actual save as distinct ordered events', () => {
    const trace = new FinancialExecutionTrace();
    const ledger = new FinancialEvidence();
    const args = '{"amount":120,"currency":"RSD","category":"groceries"}';
    const blocked = {
      success: false,
      error: 'Not run: calculate before saving.',
      dataChanged: false,
    };
    const calculated = { success: true, output: '120.00 RSD' };
    const saved = { success: true, output: 'Expense added: 120.00 RSD. ID: 121' };
    trace.record('add_expense', args, blocked, 'blocked');
    trace.record('calculate', '{"expression":"40 RSD * 3"}', calculated, 'executed');
    ledger.record('calculate', '{"expression":"40 RSD * 3"}', calculated);
    trace.record('add_expense', args, saved, 'executed');
    ledger.record('add_expense', args, saved);
    expect(trace.snapshot()).toMatchObject({
      complete: true,
      entries: [
        {
          name: 'add_expense',
          input: args,
          output: `Error: ${blocked.error}`,
          success: false,
          execution: 'blocked',
        },
        {
          name: 'calculate',
          input: '{"expression":"40 RSD * 3"}',
          output: calculated.output,
          success: true,
          execution: 'executed',
        },
        {
          name: 'add_expense',
          input: args,
          output: saved.output,
          success: true,
          execution: 'executed',
        },
      ],
    });
    expect(ledger.current().map((entry) => entry.name)).toEqual(['add_expense']);
  });

  test('retains actual partial batch children without inventing an all-success result', () => {
    const trace = new FinancialExecutionTrace();
    const result: ToolResult = {
      success: true,
      output: 'Shortened batch summary',
      items: [
        {
          input: { amount: 260, currency: 'RSD' },
          result: { success: true, output: 'Saved: 260 RSD, ID: 81' },
        },
        {
          input: { amount: 90, currency: 'RSD' },
          result: { success: false, error: 'Category unavailable; not saved.' },
        },
      ],
    };
    expect(trace.record('add_expense', '{}', result, 'executed')).toBe(result);
    expect(trace.snapshot().entries).toMatchObject([
      {
        name: 'add_expense',
        input: '{"amount":260,"currency":"RSD"}',
        output: 'Saved: 260 RSD, ID: 81',
        success: true,
        execution: 'executed',
      },
      {
        name: 'add_expense',
        input: '{"amount":90,"currency":"RSD"}',
        output: 'Error: Category unavailable; not saved.',
        success: false,
        execution: 'executed',
      },
    ]);
  });

  test('marks a replay without creating another actual execution', () => {
    const trace = new FinancialExecutionTrace();
    const saved = { success: true, output: 'Saved: 120 RSD, ID: 121' };
    const origin = { occurrence: {} };
    trace.record('add_expense', '{}', saved, 'executed', origin);
    trace.record('add_expense', '{}', saved, 'replayed', origin);
    expect(trace.snapshot().entries.map((entry) => entry.execution)).toEqual([
      'executed',
      'replayed',
    ]);
  });

  test('retains an unknown execution outcome as unconfirmed, never a successful result', () => {
    const trace = new FinancialExecutionTrace();
    trace.record(
      'add_expense',
      '{}',
      { success: false, error: 'Operation outcome unknown.' },
      'unknown',
    );
    expect(trace.snapshot().entries).toMatchObject([{ execution: 'unknown', success: false }]);
  });

  test('flags an oversized outcome and never presents a shortened trace as complete', () => {
    const trace = new FinancialExecutionTrace();
    const result = { success: true, output: 'x'.repeat(16_001) };
    expect(trace.record('get_expenses', '{}', result, 'executed')).toBe(result);
    trace.record('calculate', '{}', { success: true, output: '10 EUR' }, 'executed');
    expect(trace.snapshot()).toEqual({ entries: [], complete: false });
  });

  test('marks serialization failure incomplete while preserving the original tool result', () => {
    const trace = new FinancialExecutionTrace();
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    const result: ToolResult = {
      success: true,
      items: [{ input: circular, result: { success: true, output: 'Saved.' } }],
    };
    expect(trace.record('add_expense', '{}', result, 'executed')).toBe(result);
    expect(trace.snapshot().complete).toBe(false);
  });

  test('isolates snapshots and resets both history and completeness for the next run', () => {
    const trace = new FinancialExecutionTrace();
    trace.record('calculate', '{}', { success: true, output: '10 EUR' }, 'executed');
    const snapshot = trace.snapshot();
    const entry = snapshot.entries[0];
    if (entry) entry.output = 'Changed outside the collector';
    expect(trace.snapshot().entries[0]?.output).toBe('10 EUR');
    trace.record('get_expenses', '{}', { success: true, output: 'x'.repeat(16_001) }, 'executed');
    trace.clear();
    expect(trace.snapshot()).toEqual({ entries: [], complete: true });
  });
});

describe('occurrence-aware execution provenance', () => {
  test('identical writes remain distinct and a replay identifies its actual origin', () => {
    const trace = new FinancialExecutionTrace();
    const first = { occurrence: {} };
    const second = { occurrence: {} };
    const args = '{"amount":120,"currency":"RSD","category":"groceries"}';
    const saved = { success: true, output: 'Saved: 120 RSD.' };
    trace.record('add_expense', args, saved, 'executed', first);
    trace.record('add_expense', args, saved, 'executed', second);
    trace.record('add_expense', args, saved, 'replayed', second);
    const [one, two, replay] = trace.snapshot().entries;
    expect(one?.occurrenceId).toBeString();
    expect(two?.occurrenceId).toBeString();
    expect(one?.occurrenceId).not.toBe(two?.occurrenceId);
    expect(replay?.occurrenceId).toBe(two?.occurrenceId);
    expect(replay?.originEventId).toBe(two?.eventId);
    expect(replay?.eventId).not.toBe(two?.eventId);
    expect(trace.snapshot().complete).toBe(true);
  });

  test('executor invocation, target rejection and preceding data change are independent', () => {
    const trace = new FinancialExecutionTrace();
    trace.record(
      'delete_budget',
      '{"category":"Coffee","month":"2026-11"}',
      {
        success: false,
        error: 'Budget not found after synchronization.',
        operationNotRun: true,
        dataChanged: true,
      },
      'executed',
      { occurrence: {} },
    );
    expect(trace.snapshot().entries).toMatchObject([
      { execution: 'executed', success: false, operationNotRun: true, dataChanged: true },
    ]);
  });

  test('primitive batch children retain parent scope and distinct child occurrences', () => {
    const trace = new FinancialExecutionTrace();
    const origin = {
      occurrence: {},
      children: [{ occurrence: {} }, { occurrence: {} }],
    };
    const result: ToolResult = {
      success: true,
      items: [
        { input: 'Coffee', result: { success: true, output: 'Budget deleted: Coffee.' } },
        {
          input: 'Travel',
          result: {
            success: false,
            error: 'Budget not found.',
            operationNotRun: true,
            dataChanged: false,
          },
        },
      ],
    };
    trace.record(
      'delete_budget',
      '{"category":["Coffee","Travel"],"month":"2026-11"}',
      result,
      'executed',
      origin,
    );
    const entries = trace.snapshot().entries;
    expect(entries).toHaveLength(2);
    expect(entries.map((entry) => JSON.parse(entry.input))).toEqual([
      { category: 'Coffee', month: '2026-11' },
      { category: 'Travel', month: '2026-11' },
    ]);
    expect(entries[0]?.parentOccurrenceId).toBeString();
    expect(entries[0]?.parentOccurrenceId).toBe(entries[1]?.parentOccurrenceId);
    expect(entries[0]?.occurrenceId).not.toBe(entries[1]?.occurrenceId);
    expect(entries[1]).toMatchObject({
      execution: 'executed',
      success: false,
      operationNotRun: true,
      dataChanged: false,
    });
    const savedChild = result.items?.[0];
    if (!savedChild) throw new Error('Missing synthetic saved child');
    trace.record(
      'delete_budget',
      '{"category":"Coffee","month":"2026-11"}',
      savedChild.result,
      'replayed',
      origin.children[0],
    );
    expect(trace.snapshot().entries[2]?.originEventId).toBe(entries[0]?.eventId);
  });

  test('a blocked retry preserves the earlier unknown outcome as its origin', () => {
    const trace = new FinancialExecutionTrace();
    const origin = { occurrence: {} };
    trace.record(
      'add_expense',
      '{}',
      { success: false, error: 'Operation outcome unknown.' },
      'unknown',
      origin,
    );
    trace.record(
      'add_expense',
      '{}',
      {
        success: false,
        error: 'Not repeated: original outcome unknown.',
        operationNotRun: true,
        dataChanged: false,
      },
      'blocked',
      origin,
    );
    const [original, retry] = trace.snapshot().entries;
    expect(original).toMatchObject({ execution: 'unknown', success: false });
    expect(original?.eventId).toBeString();
    expect(retry).toMatchObject({
      execution: 'blocked',
      operationNotRun: true,
      dataChanged: false,
      originEventId: original?.eventId,
      occurrenceId: original?.occurrenceId,
    });
  });

  test('a replay without an observed origin cannot be presented as a complete trace', () => {
    const trace = new FinancialExecutionTrace();
    trace.record('get_expenses', '{}', { success: true, output: 'Total: 120 RSD.' }, 'replayed', {
      occurrence: {},
    });
    expect(trace.snapshot().complete).toBe(false);
  });
});

test('a blocked child of an opaque thrown batch cannot invent a specific original event', () => {
  const trace = new FinancialExecutionTrace();
  const child = { occurrence: {} };
  trace.record(
    'delete_budget',
    '{"category":["Coffee"],"month":"2026-11"}',
    { success: false, error: 'Batch completion unknown; no child outcomes returned.' },
    'unknown',
    { occurrence: {}, children: [child] },
  );
  trace.record(
    'delete_budget',
    '{"category":"Coffee","month":"2026-11"}',
    { success: false, error: 'Not repeated.', operationNotRun: true, dataChanged: false },
    'blocked',
    child,
  );
  expect(trace.snapshot().complete).toBe(false);
  expect(trace.snapshot().entries[0]?.execution).toBe('unknown');
});
