/** Batch execution helper for write tools — runs executor per item, collects results */
import type { ToolResult } from './types';

export const MAX_BATCH_SIZE = 20;

/** Check whether a value is a non-empty array (used to detect batch mode) */
export function isBatchInput(value: unknown): value is unknown[] {
  return Array.isArray(value) && value.length > 0;
}

interface BatchItemResult {
  success: boolean;
  message: string;
  input: unknown;
  result: ToolResult;
}

/**
 * Execute a function for each item in a batch, collect per-item results.
 * Returns a combined ToolResult with a formatted summary.
 *
 * The display aggregates output/error text; actual per-item results are also retained
 * so successful receipts and failed operations survive a shortened final display.
 *
 * Items execute sequentially (not Promise.all) to avoid rate limits
 * on Google Sheets and maintain DB consistency.
 */
export async function executeBatchItems<T>(
  items: T[],
  toolName: string,
  executor: (item: T) => Promise<ToolResult>,
): Promise<ToolResult> {
  if (items.length > MAX_BATCH_SIZE) {
    return {
      success: false,
      error: `Batch too large: ${items.length} items, max ${MAX_BATCH_SIZE}. Split into smaller batches.`,
      operationNotRun: true,
      dataChanged: false,
    };
  }

  const results: BatchItemResult[] = [];

  for (const item of items) {
    try {
      const result = await executor(item);
      results.push({
        input: item,
        result,
        success: result.success,
        message: result.success
          ? `✓ ${toolName}: ${result.output ?? 'OK'}`
          : `✗ ${toolName}: ${result.error ?? 'Unknown error'}`,
      });
    } catch (err) {
      const error = err instanceof Error ? err.message : 'Unknown error';
      results.push({
        input: item,
        result: { success: false, error },
        success: false,
        message: `✗ ${toolName}: ${error}`,
      });
    }
  }

  const succeeded = results.filter((r) => r.success).length;
  const total = results.length;
  const lines = [
    `=== Batch result (${succeeded}/${total} succeeded) ===`,
    ...results.map((r) => r.message),
  ];

  const output = lines.join('\n');
  return {
    success: succeeded > 0,
    output,
    ...(succeeded === 0 ? { error: output } : {}),
    items: results.map(({ input, result }) => ({ input, result })),
  };
}
