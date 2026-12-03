/** The public agent preserves durable targets, approved units and requested source identity. */
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from 'bun:test';
import type { Bot } from 'gramio';
import {
  database,
  ExpenseBotAgent,
  env,
  logMock,
  makeCtx,
  makeMockBot,
  makeTextResult,
  mockAiStreamRound,
  mockExecuteTool,
  mockGetBackoffDelay,
  mockIsRetryableError,
  mockToolCallRound,
  resetAgentMocks,
} from './agent-test-harness';
import * as financialRevision from './financial-revision';
import type { ToolResult } from './types';

const originalMode = env.AI_TOOL_SCHEMA_MODE;
const originalUsers = env.AI_TOOL_SCHEMA_USER_IDS;
let currentCurrency: 'EUR' | 'RSD' = 'EUR';
let restoreGroupLookup = () => {};
let currentRevision = 'initial';
let restoreRevisionReader = () => {};

beforeEach(() => {
  setSystemTime(new Date('2026-11-15T12:00:00Z'));
  resetAgentMocks();
  mockAiStreamRound.mockReset();
  logMock.error.mockClear();
  logMock.warn.mockClear();
  env.AI_TOOL_SCHEMA_MODE = 'full';
  env.AI_TOOL_SCHEMA_USER_IDS = undefined;
  currentCurrency = 'EUR';
  currentRevision = 'initial';
  const revisionReader = spyOn(financialRevision, 'financialRevisionReader').mockImplementation(
    () => () => currentRevision,
  );
  restoreRevisionReader = () => revisionReader.mockRestore();
  const fixtureGroup = database.groups.findById(1);
  if (!fixtureGroup) throw new Error('Expected the isolated agent harness group');
  const lookup = spyOn(database.groups, 'findById').mockImplementation(() => ({
    ...fixtureGroup,
    default_currency: currentCurrency,
  }));
  restoreGroupLookup = () => lookup.mockRestore();
});

afterEach(() => {
  restoreGroupLookup();
  restoreRevisionReader();
  env.AI_TOOL_SCHEMA_MODE = originalMode;
  env.AI_TOOL_SCHEMA_USER_IDS = originalUsers;
  setSystemTime();
  expect(logMock.error).not.toHaveBeenCalled();
});

async function run(request: string, response: () => string) {
  mockAiStreamRound.mockImplementation(async (_options, callbacks) => {
    const text = response();
    callbacks.onTextDelta?.(text);
    return makeTextResult(text);
  });
  return new ExpenseBotAgent('synthetic-key', makeCtx({ isMention: true })).run(
    request,
    [],
    makeMockBot() as unknown as Bot,
  );
}

for (const [name, field] of [
  ['delete_expense', 'expense_id'],
  ['manage_recurring_pattern', 'pattern_id'],
] as const) {
  test.each([
    ['same numeric target', 41, 1],
    ['same canonical text target', '41', 1],
    ['same padded text target', '041', 1],
    ['same spaced text target', ' 41 ', 1],
    ['different target', 42, 2],
  ] as const)(`an uncertain ${name} target retains its identity: %s`, async (_label, nextId, expectedAttempts) => {
    // Only the dispatch boundary is modeled: no repository or remote deletion occurs.
    mockExecuteTool.mockImplementation(async (tool) => {
      expect(tool).toBe(name);
      return { success: false, error: 'Synthetic operation outcome is unknown.' };
    });
    const action = name === 'manage_recurring_pattern' ? { action: 'delete' } : {};
    mockToolCallRound(name, JSON.stringify({ ...action, [field]: 41 }));
    mockToolCallRound(name, JSON.stringify({ ...action, [field]: nextId }));
    const answer = await run(
      name === 'delete_expense'
        ? 'Удали записи ID 41 и ID 42.'
        : 'Удали повторяющиеся операции ID 41 и ID 42.',
      () => 'Не удалось подтвердить удаление.',
    );
    expect(mockExecuteTool.mock.calls.filter(([tool]) => tool === name)).toHaveLength(
      expectedAttempts,
    );
    expect(answer).toContain('Исход операции не подтверждён');
  });
}

test.each([
  ['add_expense', 'omitted currency', false],
  ['add_expense', 'explicit currency', true],
  ['set_budget', 'omitted currency', false],
  ['set_budget', 'explicit currency', true],
] as const)('the approved currency survives the executor await: %s, %s', async (name, _label, explicit) => {
  const recorded: Array<{ amount: unknown; currency: string }> = [];
  let receipt = '';
  mockExecuteTool.mockImplementation(async (tool, raw) => {
    expect(tool).toBe(name);
    if (!raw || typeof raw !== 'object' || !('amount' in raw))
      throw new Error('Expected a synthetic monetary input');
    // This models the existing pre-dispatch sync await and the subsequent group lookup.
    // No group row, expense, budget or external service is mutated by this fixture.
    await Promise.resolve();
    currentCurrency = 'RSD';
    const currency =
      'currency' in raw && typeof raw.currency === 'string' ? raw.currency : currentCurrency;
    recorded.push({ amount: raw.amount, currency });
    receipt =
      name === 'add_expense'
        ? `Expense added: 20.00 ${currency} in Taxi on 2026-11-15. ID: 711`
        : `Budget set: Taxi = 20.00 ${currency} (2026-11).`;
    return { success: true, output: receipt };
  });
  mockToolCallRound(
    name,
    JSON.stringify({
      amount: 20,
      category: 'Taxi',
      ...(explicit ? { currency: 'EUR' } : {}),
    }),
  );
  const answer = await run(
    name === 'add_expense' ? 'Запиши такси 20 EUR.' : 'Поставь бюджет Taxi 20 EUR.',
    () => receipt,
  );
  expect(recorded).toEqual([{ amount: 20, currency: 'EUR' }]);
  expect(mockExecuteTool).toHaveBeenCalledTimes(1);
  expect(answer).toContain('20.00 EUR');
});

const report: ToolResult = {
  success: true,
  dataChanged: false,
  output:
    '[id:41] 2026-11-15 | Taxi | 20.00 RSD | morning trip\n' +
    '[id:42] 2026-11-15 | Taxi | 30.00 RSD | evening trip',
  financialFacts: [
    {
      value: '20.00',
      currency: 'RSD',
      role: 'record',
      categories: ['Taxi'],
      periods: ['2026-11'],
      row: '[id:41] 2026-11-15 | Taxi | 20.00 RSD | morning trip',
      recordId: 41,
      recordDate: '2026-11-15',
    },
    {
      value: '30.00',
      currency: 'RSD',
      role: 'record',
      categories: ['Taxi'],
      periods: ['2026-11'],
      row: '[id:42] 2026-11-15 | Taxi | 30.00 RSD | evening trip',
      recordId: 42,
      recordDate: '2026-11-15',
    },
  ],
};

test.each([
  ['direct requested amount', false, '20 RSD', '20 RSD', 20, true],
  ['direct other record amount', false, '30 RSD', '30 RSD', 30, false],
  ['derived requested amount', true, '20 RSD * 2', '40 RSD', 40, true],
  ['derived other record amount', true, '30 RSD * 2', '60 RSD', 60, false],
] as const)('the public write boundary retains the requested record: %s', async (_label, derived, expression, calculation, amount, allowed) => {
  const writes: unknown[] = [];
  let receipt = '';
  mockExecuteTool.mockImplementation(async (name, input) => {
    if (name === 'get_expenses') return report;
    if (name === 'calculate') return { success: true, output: calculation };
    if (name !== 'add_expense') throw new Error('Unexpected synthetic tool');
    writes.push(input);
    receipt = `Expense added: ${amount.toFixed(2)} RSD in Taxi on 2026-11-15. ID: 721`;
    return { success: true, output: receipt };
  });
  mockToolCallRound('get_expenses', '{"period":"2026-11"}');
  if (derived)
    mockToolCallRound('calculate', JSON.stringify({ expression, target_currency: 'RSD' }));
  mockToolCallRound('add_expense', JSON.stringify({ amount, currency: 'RSD', category: 'Taxi' }));
  const answer = await run(
    derived
      ? 'Скопируй сумму из записи ID 41, умноженную на 2, в новый расход.'
      : 'Скопируй сумму из записи ID 41 в новый расход.',
    () => receipt || 'Не удалось подтвердить запись.',
  );
  expect(writes).toHaveLength(allowed ? 1 : 0);
  if (allowed) expect(answer).toContain(receipt);
  else {
    expect(answer).toContain('Операция не выполнена');
    expect(answer).not.toContain('Expense added:');
  }
});

function providerInterruption(update: () => void) {
  mockIsRetryableError.mockReturnValue(true);
  mockGetBackoffDelay.mockReturnValue(0);
  mockAiStreamRound.mockImplementationOnce(async () => {
    update();
    throw Object.assign(new Error('Synthetic provider interruption'), { status: 503 });
  });
}

test.each([
  ['omitted new currency', false],
  ['explicit new currency', true],
] as const)('recovery keeps the changed effective setter currency: %s', async (_label, explicit) => {
  const currencies: string[] = [];
  const receipts: string[] = [];
  mockExecuteTool.mockImplementation(async (name, raw) => {
    if (!raw || typeof raw !== 'object') throw new Error('Expected a synthetic tool input');
    if (name === 'update_group_setting') {
      currentCurrency = 'RSD';
      currentRevision = 'currency-changed';
      return { success: true, output: 'Валюта группы: RSD.' };
    }
    if (name !== 'set_budget') throw new Error('Unexpected synthetic tool');
    const currency =
      'currency' in raw && typeof raw.currency === 'string' ? raw.currency : currentCurrency;
    currencies.push(currency);
    const output = `Budget set: Food = 100.00 ${currency} for 2026-11`;
    receipts.push(output);
    return { success: true, output };
  });
  const input = { category: 'Food', amount: 100, month: '2026-11' };
  mockToolCallRound('set_budget', JSON.stringify(input));
  providerInterruption(() => {});
  mockToolCallRound('update_group_setting', '{"setting":"default_currency","value":"RSD"}');
  mockToolCallRound(
    'set_budget',
    JSON.stringify({ ...input, ...(explicit ? { currency: 'RSD' } : {}) }),
  );
  const answer = await run(
    'Установи бюджет Food 100; затем измени валюту группы на RSD; ' +
      'затем установи тот же лимит Food в новой валюте группы.',
    () => receipts.join('\n\n'),
  );
  expect(currencies).toEqual(['EUR', 'RSD']);
  expect(answer).toContain('100.00 EUR');
  expect(answer).toContain('100.00 RSD');
});

test.each([
  ['unchanged target', false],
  ['target changed by another request', true],
] as const)('recovery distinguishes a current setter receipt from historical work: %s', async (_label, changed) => {
  const originalReceipt = 'Budget set: Food = 100.00 EUR for 2026-11';
  let currentLimit = 100;
  let writeCount = 0;
  let lastToolReply = '';
  const reportText = () => `Food: 0.00 EUR/${currentLimit.toFixed(2)} EUR`;
  mockExecuteTool.mockImplementation(async (name) => {
    if (name === 'set_budget') {
      writeCount++;
      currentLimit = 100;
      currentRevision = 'setter-completed';
      return { success: true, output: originalReceipt };
    }
    if (name !== 'get_budgets') throw new Error('Unexpected synthetic tool');
    const row = reportText();
    return {
      success: true,
      dataChanged: false,
      output: row,
      financialFacts: [
        {
          value: currentLimit.toFixed(2),
          currency: 'EUR',
          role: 'limit',
          categories: ['Food'],
          periods: ['2026-11'],
          row,
        },
      ],
    } satisfies ToolResult;
  });
  const input = { amount: 100, currency: 'EUR', category: 'Food', month: '2026-11' };
  mockToolCallRound('set_budget', JSON.stringify(input));
  providerInterruption(() => {
    if (changed) {
      // Only synthetic target state and its revision change; no database write is performed.
      currentLimit = 200;
      currentRevision = 'outside-mutation';
    }
  });
  mockToolCallRound('get_budgets', '{"category":"Food","month":"2026-11"}');
  mockToolCallRound('set_budget', JSON.stringify(input));
  mockAiStreamRound.mockImplementationOnce(async (options, callbacks) => {
    const last = options.messages.filter((message) => message.role === 'tool').at(-1);
    lastToolReply = typeof last?.content === 'string' ? last.content : '';
    const text = reportText();
    callbacks.onTextDelta?.(text);
    return makeTextResult(text);
  });
  const answer = await run(
    'Установи бюджет Food 100 EUR и проверь текущее состояние. ' +
      'Не меняй его повторно без отдельного подтверждения.',
    reportText,
  );
  expect(writeCount).toBe(1);
  expect(currentLimit).toBe(changed ? 200 : 100);
  expect(answer).toContain(originalReceipt);
  if (changed) expect(lastToolReply.startsWith('Error:')).toBe(true);
  else expect(lastToolReply).toContain(originalReceipt);
});
