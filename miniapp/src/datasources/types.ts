// DataSource types: built-in keys, formula refs, and resolver interface
export type BuiltinKey =
  // Top-level
  | 'income'
  | 'expenses'
  | 'balance'
  | 'savings'
  // Per-category (prefix: expenses.)
  | `expenses.${string}`
  // Per-source income (prefix: income.)
  | `income.${string}`;

/** Resolved numeric value from a data source */
export interface ResolvedValue {
  value: number;
  currency: string;
}
