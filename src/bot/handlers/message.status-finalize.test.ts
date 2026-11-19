// Exercises bulk-correction failure delivery through the public handler and real StatusWriter.
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { TelegramMessage } from '@gramio/types';
import type { PhotoQueueItem, ReceiptItem } from '../../database/types';
import type { ReceiptSummary } from '../../services/receipt/receipt-summarizer';
import {
  fakeBotWithReactions,
  fakeMessageCtx,
  logMock,
  makeGroup,
  mockCategories,
  mockGroups,
  mockPendingExpenses,
  mockPhotoQueue,
  mockReceiptItems,
  resetAllMocks,
  saveReceiptExpensesMock,
  sendMessageMock,
} from './message.test-support';

const visible = new Map<number, string>();
let nextMessageId = 101;
let editFailure: Error | null = null;
let failSummaryDelivery = false;
const editMessageTextMock = mock<
  (id: number, text: string, options?: { throwOnError?: boolean }) => Promise<void>
>(async (id, text) => {
  if (editFailure) throw editFailure;
  visible.set(id, text);
});
const deleteMessageMock = mock(async (id: number) => {
  visible.delete(id);
});
mock.module('../../services/bank/telegram-sender', () => ({
  sendMessage: sendMessageMock,
  editMessageText: editMessageTextMock,
  deleteMessage: deleteMessageMock,
  sendChatAction: mock(async () => {}),
  createInviteLink: mock(async () => null),
  withChatContext: async <T>(_chat: number, _thread: number | null, fn: () => Promise<T>) => fn(),
  initSender: mock(),
  sendDirect: mock(async () => null),
  sendDocumentDirect: mock(async () => {}),
}));

const summary: ReceiptSummary = {
  categories: [{ name: 'Food', items: [{ name: 'Milk', total: 110 }] }],
  totalAmount: 110,
  currency: 'EUR',
};
const applyCorrectionWithAIMock = mock<() => Promise<ReceiptSummary>>(async () => summary);
const validateSummaryTotalsMock = mock<
  (candidate: ReceiptSummary, originalTotal: number) => boolean
>(() => false);
mock.module('../../services/receipt/receipt-summarizer', () => ({
  buildSummaryFromItems: mock(() => summary),
  formatSummaryMessage: mock(() => 'unused success summary'),
  applyCorrectionWithAI: applyCorrectionWithAIMock,
  validateSummaryTotals: validateSummaryTotalsMock,
}));
mock.module('../keyboards', () => ({
  createBulkEditKeyboard: mock(() => ({ inline_keyboard: [] })),
}));

// StatusWriter is deliberately real; only generation, persistence, and Telegram are boundaries.
const { handleExpenseMessage } = await import('./message.handler');

const queueItem: PhotoQueueItem = {
  id: 31,
  group_id: 1,
  user_id: 1,
  message_id: 50,
  message_thread_id: null,
  file_id: 'synthetic-receipt',
  status: 'done',
  error_message: null,
  created_at: '2026-01-15 12:00:00',
  summary_mode: 1,
  ai_summary: null,
  correction_history: null,
  waiting_for_bulk_correction: 1,
  summary_message_id: 50,
};
const item: ReceiptItem = {
  id: 801,
  photo_queue_id: queueItem.id,
  name_ru: 'Milk',
  name_original: null,
  quantity: 1,
  price: 100,
  total: 100,
  currency: 'EUR',
  suggested_category: 'Food',
  possible_categories: ['Food'],
  status: 'pending',
  confirmed_category: null,
  waiting_for_category_input: 0,
  created_at: '2026-01-15 12:00:00',
};

beforeEach(() => {
  resetAllMocks();
  visible.clear();
  nextMessageId = 101;
  editFailure = null;
  failSummaryDelivery = false;
  editMessageTextMock.mockClear();
  deleteMessageMock.mockClear();
  applyCorrectionWithAIMock.mockReset().mockResolvedValue(summary);
  validateSummaryTotalsMock.mockReset().mockReturnValue(false);
  mockGroups.findByTelegramGroupId.mockReturnValue(makeGroup());
  mockCategories.findByGroupId.mockReturnValue([{ name: 'Food' }]);
  mockPhotoQueue.findWaitingForBulkCorrection.mockReturnValue(queueItem);
  mockReceiptItems.findByPhotoQueueId.mockReturnValue([item]);
  sendMessageMock.mockImplementation(async (text) => {
    if (failSummaryDelivery && text.endsWith('✅ <i>Корректировка применена!</i>')) return null;
    const message: TelegramMessage = {
      message_id: nextMessageId++,
      date: 0,
      chat: { id: -100, type: 'supergroup', title: 'Synthetic group' },
      text,
    };
    visible.set(message.message_id, text);
    return message;
  });
});

function assertNoCorrectionSaved(): void {
  expect(mockPhotoQueue.update.mock.calls.some(([, patch]) => 'ai_summary' in patch)).toBe(false);
  expect(mockReceiptItems.update).not.toHaveBeenCalled();
  expect(mockPendingExpenses.create).not.toHaveBeenCalled();
  expect(saveReceiptExpensesMock).not.toHaveBeenCalled();
}

describe('bulk correction final status delivery', () => {
  test.each([
    false,
    true,
  ])('failed final edit leaves one explicit notice (generation failure: %s)', async (generationFails) => {
    const deliveryError = new Error('message to edit not found');
    editFailure = deliveryError;
    if (generationFails) {
      applyCorrectionWithAIMock.mockRejectedValue(new Error('synthetic provider failure'));
    }

    await expect(
      handleExpenseMessage(fakeMessageCtx('Move Milk to Food'), fakeBotWithReactions().bot),
    ).resolves.toBe(true);

    expect(applyCorrectionWithAIMock).toHaveBeenCalledTimes(1);
    if (!generationFails) {
      expect(validateSummaryTotalsMock).toHaveBeenCalledWith(summary, 100);
    }
    expect([...visible.values()]).toEqual([
      expect.stringContaining('❌ Не удалось применить корректировку.'),
    ]);
    expect(sendMessageMock).toHaveBeenCalledTimes(2);
    expect(deleteMessageMock).toHaveBeenCalledWith(101);
    expect(logMock.error).toHaveBeenCalledTimes(1);
    assertNoCorrectionSaved();
  });

  test('an acknowledged validation notice remains in place without a duplicate message', async () => {
    await expect(
      handleExpenseMessage(fakeMessageCtx('Move Milk to Food'), fakeBotWithReactions().bot),
    ).resolves.toBe(true);

    expect(validateSummaryTotalsMock).toHaveBeenCalledWith(summary, 100);
    expect([...visible.values()]).toEqual([expect.stringContaining('❌ Суммы не сходятся.')]);
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(editMessageTextMock).toHaveBeenCalledTimes(1);
    expect(deleteMessageMock).not.toHaveBeenCalled();
    expect(logMock.error).not.toHaveBeenCalled();
    expect(logMock.warn).not.toHaveBeenCalled();
    assertNoCorrectionSaved();
  });
  test('saved correction remains acknowledged when its success summary cannot be delivered', async () => {
    const correctedSummary: ReceiptSummary = {
      categories: [{ name: 'Food', items: [{ name: 'Milk', total: 100 }] }],
      totalAmount: 100,
      currency: 'EUR',
    };
    applyCorrectionWithAIMock.mockResolvedValue(correctedSummary);
    validateSummaryTotalsMock.mockReturnValue(true);
    failSummaryDelivery = true;

    await expect(
      handleExpenseMessage(fakeMessageCtx('Move Milk to Food'), fakeBotWithReactions().bot),
    ).resolves.toBe(true);

    expect(validateSummaryTotalsMock).toHaveBeenCalledWith(correctedSummary, 100);
    expect(mockPhotoQueue.update).toHaveBeenCalledWith(queueItem.id, {
      ai_summary: JSON.stringify(correctedSummary),
      correction_history: JSON.stringify([
        { user: 'Move Milk to Food', result: 'Применена корректировка' },
      ]),
    });
    expect([...visible.values()]).toEqual([expect.stringContaining('Корректировка сохранена')]);
    expect([...visible.values()][0]).not.toContain('Не удалось применить корректировку');
    expect(sendMessageMock).toHaveBeenCalledTimes(3);
    expect(deleteMessageMock).toHaveBeenCalledWith(101);
    expect(logMock.error).toHaveBeenCalledTimes(1);
    expect(mockReceiptItems.update).not.toHaveBeenCalled();
    expect(saveReceiptExpensesMock).not.toHaveBeenCalled();
  });
});
