/** A partial delivery preserves acknowledged final text and never claims the full answer arrived. */
import { beforeEach, expect, mock, test } from 'bun:test';
import type { Bot } from 'gramio';
import { AgentError } from '../../errors';
import {
  createMockBotHooks,
  ExpenseBotAgent,
  makeCtx,
  mockAiStreamRound,
  mockClassifyAiError,
  mockExecuteTool,
  mockReportAiFailureToAdmin,
  mockStreamReturn,
  mockToolCallsRound,
  resetAgentMocks,
  trajectories,
} from './agent-test-harness';
import { FinancialEvidence } from './financial-evidence';

beforeEach(() => {
  resetAgentMocks();
  mockAiStreamRound.mockReset();
  mockClassifyAiError.mockReturnValue(null);
});

const writeRequest = 'Запиши Coffee 200 RSD, Taxi 300 RSD и Train 400 RSD.';
const inputs = [
  { amount: 200, currency: 'RSD', category: 'Coffee' },
  { amount: 300, currency: 'RSD', category: 'Taxi' },
  { amount: 400, currency: 'RSD', category: 'Train' },
];
const receipts = [
  `Expense added: 200.00 RSD in Coffee. ID: 811\nComment: ${'А'.repeat(1600)}`,
  `Expense added: 300.00 RSD in Taxi. ID: 812\nComment: ${'Б'.repeat(1600)}`,
  `Expense added: 400.00 RSD in Train. ID: 813\nComment: LAST_RECEIPT ${'В'.repeat(1600)}`,
];

function prepareWriteReceipts(request: string, candidate: string): void {
  const evidence = new FinancialEvidence(request, 'RSD');
  for (const [index, input] of inputs.entries()) {
    const output = receipts[index];
    if (!output) throw new Error('Missing receipt fixture');
    const result = { success: true, output };
    evidence.record('add_expense', JSON.stringify(input), result);
    mockExecuteTool.mockResolvedValueOnce(result);
  }
  expect(evidence.checkResponse(candidate).approved).toBe(true);
  expect(receipts.every((receipt) => receipt.length < 1800)).toBe(true);
  mockToolCallsRound(inputs.map((input) => ['add_expense', JSON.stringify(input)] as const));
}

test.each([
  ['no writes', false, false],
  ['writes', true, false],
  ['no writes', false, true],
  ['writes', true, true],
] as const)('acknowledged chunks survive a later delivery error: %s, writes=%s, failure=%s', async (_label, writes, failContinuation) => {
  const request = writes ? writeRequest : 'Расскажи длинную добрую историю без чисел.';
  const marker = writes ? 'LAST_RECEIPT' : 'LAST_STORY';
  const candidate = writes
    ? receipts.join('\n\n')
    : `Начало истории. ${'Тихий ветер шелестит листвой, а путник идёт домой. '.repeat(110)}\n\nLAST_STORY ${'Дома горит свет и ждут друзья. '.repeat(110)}`;
  if (writes) prepareWriteReceipts(request, candidate);
  expect(candidate.length).toBeGreaterThan(4096);
  mockStreamReturn([candidate]);

  let markStarted = () => {};
  let release = () => {};
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;
  let nextId = 1;
  const visible = new Map<number, string>();
  const failure = new Error('Synthetic message delivery failure');
  const hooks = createMockBotHooks();
  const bot = {
    preRequest: hooks.preRequest,
    api: {
      sendMessage: mock(async (input: { chat_id: number; text: string }) => {
        await hooks.apply({ method: 'sendMessage', params: input });
        const { text } = input;
        if (text.includes(marker)) {
          if (!held) {
            held = true;
            markStarted();
            await pending;
          }
          if (failContinuation) throw failure;
        }
        const message_id = nextId++;
        visible.set(message_id, text);
        return { message_id };
      }),
      editMessageText: mock(
        async (input: { chat_id: number; message_id: number; text: string }) => {
          await hooks.apply({ method: 'editMessageText', params: input });
          const { message_id, text } = input;
          visible.set(message_id, text);
          return true;
        },
      ),
      deleteMessage: mock(async ({ message_id }: { message_id: number }) => {
        visible.delete(message_id);
        return true;
      }),
      sendChatAction: mock(async () => true),
    },
  };
  const agent = new ExpenseBotAgent('synthetic-key', makeCtx({ isMention: true }));
  const running = agent.run(request, [], bot as unknown as Bot).then(
    (response) => ({ response, error: null }),
    (error: unknown) => ({ response: null, error }),
  );
  await Promise.race([
    started,
    running.then(() => {
      throw new Error('Fixture never reached the required continuation');
    }),
  ]);
  const acknowledged = new Map(visible);
  const acknowledgedEdits = bot.api.editMessageText.mock.calls.length;
  expect(
    [...acknowledged.values()].some((text) =>
      text.includes(writes ? 'Expense added: 200.00 RSD' : 'Начало истории.'),
    ),
  ).toBe(true);
  const whilePending = {
    outcome: agent.getRunOutcome(),
    trajectories: trajectories().map((row) => row.outcome),
  };
  release();
  const result = await running;

  expect(whilePending).toEqual({ outcome: null, trajectories: [] });
  const expected = failContinuation ? 'error' : 'answered';
  expect(agent.getRunOutcome()).toBe(expected);
  expect(trajectories().map((row) => row.outcome)).toEqual([expected]);
  expect(mockExecuteTool).toHaveBeenCalledTimes(writes ? 3 : 0);
  expect(mockAiStreamRound).toHaveBeenCalledTimes(writes ? 2 : 1);
  for (const [id, text] of acknowledged) {
    expect(visible.get(id) === text).toBe(true);
    expect([...visible.values()].filter((value) => value === text)).toHaveLength(1);
  }
  expect(bot.api.editMessageText).toHaveBeenCalledTimes(acknowledgedEdits);
  expect(mockReportAiFailureToAdmin).not.toHaveBeenCalled();
  if (failContinuation) {
    expect(result.error).toBeInstanceOf(AgentError);
    expect(result.response).toBeNull();
    expect(mockClassifyAiError).not.toHaveBeenCalled();
    expect([...visible.values()].some((text) => text.includes('Часть ответа доставлена'))).toBe(
      true,
    );
    expect([...visible.values()].some((text) => text.includes(marker))).toBe(false);
    return;
  }
  expect(result.error).toBeNull();
  if (writes) {
    for (const receipt of receipts) expect(result.response).toContain(receipt);
  } else {
    expect(result.response).toBe(candidate.trim());
  }
  expect([...visible.values()].filter((text) => text.includes(marker))).toHaveLength(1);
});
