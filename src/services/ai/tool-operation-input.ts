/** Canonical atomic inputs for the batch shapes implemented by the tool executor. */
const BATCH_FIELDS: Readonly<Record<string, string>> = {
  add_expense: 'items',
  set_budget: 'items',
  delete_expense: 'expense_id',
  delete_budget: 'category',
  manage_category: 'name',
  manage_recurring_pattern: 'pattern_id',
};

/** Primitive batch fields retain the parent action/month when represented as a single call. */
export function operationItemInput(
  name: string,
  parent: Record<string, unknown>,
  item: unknown,
): Record<string, unknown> {
  const field = BATCH_FIELDS[name];
  if (field && field !== 'items') return { ...parent, [field]: item };
  return item && typeof item === 'object' && !Array.isArray(item)
    ? { ...(item as Record<string, unknown>) }
    : {};
}

export function operationItems(
  name: string,
  input: Record<string, unknown>,
): Record<string, unknown>[] | null {
  const field = BATCH_FIELDS[name];
  const values = field ? input[field] : undefined;
  return Array.isArray(values) && values.length > 0
    ? values.map((item) => operationItemInput(name, input, item))
    : null;
}
