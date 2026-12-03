/** Request-local text preparation after GramIO's limiter and before serialization/HTTP. */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Bot, Hooks } from 'gramio';
import { sanitizeOutgoingMessages } from './sanitize-outgoing.hook';

export type PrepareMessageText = () => string | null;
export type TextMethod = 'sendMessage' | 'editMessageText';

interface PendingText {
  bot: Bot;
  method: TextMethod;
  prepareText: PrepareMessageText;
}

interface PendingRichMessage {
  bot: Bot;
  method: 'sendRichMessage';
  isCurrent: () => boolean;
}

const pendingText = new AsyncLocalStorage<PendingText | PendingRichMessage>();
const preparedBots = new WeakSet<Bot>();

export class TextDeliveryCancelledError extends Error {}

function prepareOutgoingText(bot: Bot): Hooks.PreRequest {
  return (context) => {
    const pending = pendingText.getStore();
    if (!pending || pending.bot !== bot || context.method !== pending.method) return context;
    if (pending.method === 'sendRichMessage') {
      if (!pending.isCurrent()) throw new TextDeliveryCancelledError('Table is no longer eligible');
      return context;
    }
    const text = pending.prepareText();
    if (text === null) throw new TextDeliveryCancelledError('Message is no longer eligible');
    const params: unknown = context.params;
    if (!params || typeof params !== 'object' || !('text' in params)) {
      throw new Error('Prepared text request has no text parameters');
    }
    params.text = text;
    return sanitizeOutgoingMessages(context);
  };
}

export function callWithPreparedText<T>(
  bot: Bot,
  method: TextMethod,
  prepareText: PrepareMessageText | undefined,
  call: () => Promise<T>,
): Promise<T> {
  if (!prepareText) return call();
  prepareBot(bot);
  return pendingText.run({ bot, method, prepareText }, call);
}

function prepareBot(bot: Bot): void {
  if (!preparedBots.has(bot)) {
    // The application has already registered its limiter, topic and sanitizer hooks.
    bot.preRequest(prepareOutgoingText(bot));
    preparedBots.add(bot);
  }
}

/** Rich tables retain the same request-local evidence guard after limiter waits and retries. */
export function callWithCurrentRichMessage<T>(
  bot: Bot,
  isCurrent: () => boolean,
  call: () => Promise<T>,
): Promise<T> {
  prepareBot(bot);
  return pendingText.run({ bot, method: 'sendRichMessage', isCurrent }, call);
}
