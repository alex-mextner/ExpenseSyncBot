// Operational message events retain correlation without copying private message content.
import { beforeEach, expect, test } from 'bun:test';
import {
  fakeBotWithReactions,
  fakeMessageCtx,
  logMock,
  makeGroup,
  mockCategories,
  mockGroups,
  resetAllMocks,
} from './message.test-support';

const { handleExpenseMessage } = await import('./message.handler');
beforeEach(resetAllMocks);

test('incoming text stays out of operational logs while message correlation remains', async () => {
  const privateText = 'PRIVATE_INCOMING_MESSAGE_SENTINEL';
  await handleExpenseMessage(fakeMessageCtx(privateText), fakeBotWithReactions().bot);
  expect(JSON.stringify(logMock.info.mock.calls)).not.toContain(privateText);
  expect(logMock.info).toHaveBeenCalledWith(
    expect.objectContaining({ event: 'message.received', textLength: privateText.length }),
    expect.any(String),
  );
});

test('expense processing logs line numbers and lengths without the original line', async () => {
  const privateLine = '321 EUR groceries';
  mockGroups.findByTelegramGroupId.mockReturnValue(makeGroup());
  mockCategories.exists.mockReturnValue(true);
  await handleExpenseMessage(fakeMessageCtx(privateLine), fakeBotWithReactions().bot);
  expect(JSON.stringify(logMock.info.mock.calls)).not.toContain(privateLine);
  expect(logMock.info).toHaveBeenCalledWith(
    expect.objectContaining({
      event: 'message.expense_line',
      lineNumber: 1,
      lineCount: 1,
      textLength: privateLine.length,
    }),
    expect.any(String),
  );
});
