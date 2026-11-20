import { beforeEach, expect, mock, spyOn, test } from 'bun:test';
import type { Bot } from 'gramio';

const storageError = new Error('Synthetic startup storage failure');
let revisionFails = false;
mock.module('./financial-revision', () => ({
  financialRevisionReader: () => () => {
    if (revisionFails) throw storageError;
    return '0:0';
  },
}));
const {
  database,
  ExpenseBotAgent,
  makeCtx,
  makeMockBot,
  mockAiStreamRound,
  mockClassifyAiError,
  mockExecuteTool,
  mockStreamReturn,
  mockToolCallRound,
  resetAgentMocks,
  trajectories,
} = await import('./agent-test-harness');

beforeEach(() => {
  resetAgentMocks();
  mockAiStreamRound.mockReset();
  mockClassifyAiError.mockReturnValue(null);
  revisionFails = false;
});

function observeTyping() {
  const scheduled = spyOn(globalThis, 'setInterval');
  const cleared = spyOn(globalThis, 'clearInterval');
  return {
    wasStopped() {
      const handle = scheduled.mock.results.find((result) => result.type === 'return');
      if (!handle || handle.type !== 'return') throw new Error('Expected real typing interval');
      return cleared.mock.calls.some(([value]) => value === handle.value);
    },
    restore() {
      for (const result of scheduled.mock.results) {
        if (result.type === 'return') clearInterval(result.value);
      }
      scheduled.mockRestore();
      cleared.mockRestore();
    },
  };
}

test.each([
  'revision',
  'group',
] as const)('startup %s failure closes the placeholder and typing lifecycle before rethrowing', async (boundary) => {
  const typing = observeTyping();
  const lookup =
    boundary === 'group'
      ? spyOn(database.groups, 'findById').mockImplementation(() => {
          throw storageError;
        })
      : null;
  revisionFails = boundary === 'revision';
  const bot = makeMockBot();
  const agent = new ExpenseBotAgent('synthetic-key', makeCtx({ isMention: true }));
  try {
    await expect(agent.run('Привет!', [], bot as unknown as Bot)).rejects.toBe(storageError);
    expect(mockAiStreamRound).not.toHaveBeenCalled();
    expect(mockExecuteTool).not.toHaveBeenCalled();
    expect(bot.api.sendMessage).toHaveBeenCalledTimes(1);
    expect({
      outcome: agent.getRunOutcome(),
      placeholderDeletes: bot.api.deleteMessage.mock.calls.length,
      typingStopped: typing.wasStopped(),
      trajectories: trajectories().map((row) => row.outcome),
    }).toEqual({
      outcome: 'error',
      placeholderDeletes: 1,
      typingStopped: true,
      trajectories: ['error'],
    });
  } finally {
    lookup?.mockRestore();
    typing.restore();
  }
});

test('a previous run receipt is not republished when the next run fails during startup', async () => {
  const receipt = 'Expense added: 100.00 EUR in Food. ID: 901';
  mockExecuteTool.mockResolvedValue({ success: true, output: receipt });
  mockToolCallRound('add_expense', '{"amount":100,"currency":"EUR","category":"Food"}');
  mockStreamReturn([receipt]);
  const agent = new ExpenseBotAgent('synthetic-key', makeCtx({ isMention: true }));
  expect(await agent.run('Запиши Food 100 EUR.', [], makeMockBot() as unknown as Bot)).toContain(
    receipt,
  );
  expect(agent.getRunOutcome()).toBe('answered');
  expect(mockExecuteTool).toHaveBeenCalledTimes(1);
  revisionFails = true;
  mockAiStreamRound.mockReset();
  mockExecuteTool.mockClear();
  const bot = makeMockBot();
  const typing = observeTyping();
  try {
    await expect(agent.run('Привет!', [], bot as unknown as Bot)).rejects.toBe(storageError);
    expect(mockAiStreamRound).not.toHaveBeenCalled();
    expect(mockExecuteTool).not.toHaveBeenCalled();
    expect(bot.api.editMessageText).not.toHaveBeenCalled();
    expect({
      outcome: agent.getRunOutcome(),
      placeholderDeletes: bot.api.deleteMessage.mock.calls.length,
      typingStopped: typing.wasStopped(),
      trajectories: trajectories().map((row) => row.outcome),
    }).toEqual({
      outcome: 'error',
      placeholderDeletes: 1,
      typingStopped: true,
      trajectories: ['answered', 'error'],
    });
  } finally {
    typing.restore();
  }
});

test('healthy initialization still delivers an ordinary answer and stops typing', async () => {
  mockStreamReturn(['Привет!']);
  const bot = makeMockBot();
  const typing = observeTyping();
  const agent = new ExpenseBotAgent('synthetic-key', makeCtx({ isMention: true }));
  try {
    expect(await agent.run('Привет!', [], bot as unknown as Bot)).toBe('Привет!');
    expect(agent.getRunOutcome()).toBe('answered');
    expect(typing.wasStopped()).toBe(true);
    expect(bot.api.deleteMessage).not.toHaveBeenCalled();
    expect(mockAiStreamRound).toHaveBeenCalledTimes(1);
    expect(mockExecuteTool).not.toHaveBeenCalled();
  } finally {
    typing.restore();
  }
});
