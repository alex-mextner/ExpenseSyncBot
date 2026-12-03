/** Finite financial clarification and syntax contracts. */
import { CURRENCY_TOKEN_PATTERN, normalizeCurrencyAlias } from '../currency/tokens';

export const FINANCIAL_NUMBER_PATTERN =
  '[+-]?(?:\\d{1,3}(?:[ \\u00a0\\u202f]\\d{3})+|\\d+)(?:[.,]\\d+)?';
/** Shared metadata marker; NFKC turns the numero symbol into No. */
export const FINANCIAL_RECORD_ID_PREFIX = '(?:\\b(?:ID|No)\\.?\\s*:?\\s*|№\\s*|#\\s*)';
const CURRENCY = `(?:${CURRENCY_TOKEN_PATTERN})`;
const CHOICE = new RegExp(
  `^(?:(?:уточни(?:те)?|подскажи(?:те)?)(?:\\s+валюту)?[: ,]*)?${FINANCIAL_NUMBER_PATTERN}\\s*${CURRENCY}(?:\\s*(?:или|or|/)\\s*${CURRENCY})+\\s*\\?$`,
  'iu',
);
type FinancialClarification = 'currency' | 'category' | 'amount' | 'period';

/** An arbitrary financial assertion ending in ? is not a clarification. */
export function financialClarification(text: string): FinancialClarification | null {
  const question = text.trim();
  if (
    CHOICE.test(question) ||
    /^(?:(?:уточни(?:те)?|подскажи(?:те)?)[, ]*)?(?:в какой валюте(?: записать| поставить| считать)?|какая валюта|уточни(?:те)? валюту|which currency)\s*\?$/iu.test(
      question,
    )
  )
    return 'currency';
  if (
    /^(?:в какую категорию(?: записать| добавить| отнести)?|какую категорию(?: выбрать| использовать)?|какой бюджет удалить|уточни(?:те)? категорию|which category)\s*\?$/iu.test(
      question,
    )
  )
    return 'category';
  if (
    /^(?:какой (?:лимит|бюджет)(?: поставить| установить)?|какую сумму(?: записать| поставить| установить)?|сколько (?:записать|поставить)|сколько стоил[ао]? [\p{L}][\p{L}\p{M} _-]{0,79}|уточни(?:те)? сумму|what amount)\s*\?$/iu.test(
      question,
    )
  )
    return 'amount';
  if (
    /^(?:(?:за|на) какой месяц(?: установить бюджет)?|какую дату(?: поставить| записать)?|уточни(?:те)? (?:дату|месяц))\s*\?$/iu.test(
      question,
    )
  )
    return 'period';
  return null;
}

/** Return a canonical reply only for a narrow answer to the preceding question. */
export function clarificationReply(text: string, kind: FinancialClarification): string | null {
  // Replies are exact user content; a colon does not imply sender metadata.
  const reply = text.trim().replace(/[.!]$/u, '').trim();
  if (kind === 'currency')
    return normalizeCurrencyAlias(
      reply.replace(/^(?:да|yes)[, ]+/iu, '').replace(/^(?:в|in)\s+/iu, ''),
    );
  if (kind === 'category') {
    return /^[\p{L}][\p{L}\p{M} _&-]{0,79}$/u.test(reply) &&
      !/^(?:(?:нет|не +(?:надо|записывай|сохраняй|добавляй|нужно)|стоп|забудь|вместо|запиши|добавь|удали|измени|no|stop|do +not|cancel|instead|save|add|delete)(?![\p{L}\p{M}\p{N}_@])|отмен)/iu.test(
        reply,
      )
      ? reply
      : null;
  }
  if (kind === 'amount')
    return new RegExp(`^${FINANCIAL_NUMBER_PATTERN}(?:\\s*${CURRENCY})?$`, 'iu').test(reply)
      ? reply
      : null;
  const month =
    '(?:январ[ьяе]|феврал[ьяе]|март[ае]?|апрел[ьяе]|ма[йяе]|июн[ьяе]|июл[ьяе]|август[ае]?|сентябр[ьяе]|октябр[ьяе]|ноябр[ьяе]|декабр[ьяе])';
  const datedMonth =
    '(?:января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря)';
  const period = new RegExp(
    '^(?:\\d{4}-\\d{2}(?:-\\d{2})?|сегодня|вчера|(?:(?:за|на|в)\\s+)?(?:текущий месяц|прошлый месяц|' +
      month +
      ')|(?:0?[1-9]|[12]\\d|3[01])\\s+' +
      datedMonth +
      '(?:\\s+\\d{4})?)$',
    'iu',
  );
  return period.test(reply) ? reply : null;
}

export function isCurrentDateReply(text: string, request: string): boolean {
  if (
    !/какое сегодня число|какая сегодня дата|what(?:'s| is) (?:the )?(?:date|today's date)|what date is (?:it )?today/iu.test(
      request,
    )
  )
    return false;
  const now = new Date();
  const month = [
    'января',
    'февраля',
    'марта',
    'апреля',
    'мая',
    'июня',
    'июля',
    'августа',
    'сентября',
    'октября',
    'ноября',
    'декабря',
  ][now.getMonth()];
  return new RegExp(
    `^Сегодня ${now.getDate()} ${month}(?: ${now.getFullYear()}(?: года)?)?[.!]?$`,
    'iu',
  ).test(text.trim());
}

export function isBudgetSyntaxExample(text: string, request: string): boolean {
  if (!/как.*(?:бюджет|команд)|how.*(?:budget|command)/iu.test(request)) return false;
  return (
    new RegExp(
      `^(?:напиши|используй|например[:,]?|use)\\s+/budget\\s+[\\p{L}][\\p{L} _-]{0,79}\\s+${FINANCIAL_NUMBER_PATTERN}(?:\\s+${CURRENCY})?\\.?$`,
      'iu',
    ).test(text.trim()) ||
    new RegExp(
      `^Например,?\\s+(?:поставь|установи) (?:лимит|бюджет)\\s+${FINANCIAL_NUMBER_PATTERN}\\s+${CURRENCY}[.]?$`,
      'iu',
    ).test(text.trim())
  );
}

/** Disabling a named budget is the tool's explicit zero state, not model arithmetic. */
export function requestsBudgetDisable(text: string, category: unknown): boolean {
  if (typeof category !== 'string' || !category.trim()) return false;
  const request = text.trim().replace(/[.!]$/u, '').trim();
  const escaped = category.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    `^(?:обнули(?:ть)?|отключи(?:ть)?)(?:\\s+бюджет)?(?:\\s+на|\\s+для)?\\s+[«"“]?${escaped}[»"”]?$`,
    'iu',
  ).test(request);
}
