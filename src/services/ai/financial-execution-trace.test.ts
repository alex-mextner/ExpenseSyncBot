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
    expect(trace.snapshot()).toEqual({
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
    expect(trace.snapshot().entries).toEqual([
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
    trace.record('add_expense', '{}', saved, 'executed');
    trace.record('add_expense', '{}', saved, 'replayed');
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
