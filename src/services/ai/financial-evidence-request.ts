/** Finite authored clarification and operation-acknowledgment boundaries. */
import { CURRENCY_TOKEN_PATTERN, normalizeCurrencyAlias } from '../currency/tokens';
import { parseToolInput } from './agent-helpers';
import { clarificationReply, financialClarification } from './financial-conversation';
import {
  claims,
  FINANCIAL_TOOLS,
  type FinancialToolEvidence,
  mentionedCategories,
  plain,
  providedNumbers,
} from './financial-evidence-facts';
import { READ_ONLY_TOOL_NAMES } from './tools';

export const DERIVED_WORDS =
  /остал|остат|потрачен|итог|всего|лимит|бюджет|процент|прогноз|хватит|запас|разниц|меньше|больше|remaining|total|spent|limit|projected|runway|forecast|percent|difference/iu;
export const CAUSE_WORDS =
  /из-за|потому|обусловлен|поэтому|вследствие|because|due to|owing to|therefore/iu;
export const FORECAST_WORDS = /хватит|прогноз|исчерпа|runway|forecast|projected/iu;
export const NUMBER_WORDS =
  /(?<!\p{L})(?:один|одна|одно|одну|одного|одной|одному|одним|одном|два|две|двух|двум|двумя|три|тр[её]х|тр[её]м|тремя|четыр(?:е|[её]х|[её]м|ьмя)|(?:пят|шест|девят|десят)(?:ь|и|ью|еро|ерых)|сем(?:ь|и|ью|еро|ерых)|восемь|восьми|восемью|восьмью|(?:один|две|три|четыр|пят|шест|сем|восем|девят)надцат(?:ь|и|ью)|двадцат(?:ь|и|ью)|тридцат(?:ь|и|ью)|сорок|сорока|пятьдесят|шестьдесят|семьдесят|восемьдесят|девяносто|полтысячи|полсотни|полмиллиона|миллиард(?:а|ов|у|ом|е|ы|ам|ами|ах)?|ноль|нуль|сто|ста|сот(?:ня|ни|ню|ен|нями)|двести|двухсот|тр[её]хсот|триста|четыреста|четыр[её]хсот|пятьсот|пятисот|шестьсот|шестисот|семьсот|семисот|восемьсот|восьмисот|девятьсот|девятисот|тысяч(?:а|и|у|е|ей|ам|ами|ах)?|миллион(?:а|ов|у|ом|е|ы|ам|ами|ах)?|половин(?:а|ы|у|е|ой)|полтора|полторы|полутора|вдвое|втрое|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|zero|hundred|thousand|million|half|double)(?!\p{L})/iu;
export const UNKNOWN =
  /неизвест|нет данных|не удалось|не получилось|не подтвержден|не подтверждён|недостаточно данных|unknown|unavailable|cannot verify|not enough data/iu;
/** Only a currency-choice question may echo an unconfirmed user amount. */
export function isCurrencyClarification(response: string, userMessage: string): boolean {
  const text = plain(response).trim();
  if (financialClarification(text) !== 'currency') return false;
  const supplied = providedNumbers(plain(userMessage));
  return providedNumbers(text).every((value) =>
    supplied.some((given) => given.value === value.value),
  );
}

function amountReplyCurrency(previousContent: string): {
  currency: string | null;
  required: boolean;
} {
  // An explicitly marked trailing comment is metadata, never another amount/unit.
  const previousText = plain(previousContent).replace(
    /(?:[;,\n]\s*|\s+(?:и|and)\s+)(?:комментарий|comment)(?![\p{L}\p{N}_])\s*:?\s*[^;\n]*$/iu,
    '',
  );
  const currencies = new Set(
    [
      ...previousText.matchAll(
        new RegExp(
          `(?<![\\p{L}\\p{M}\\p{N}_])(?:${CURRENCY_TOKEN_PATTERN})(?![\\p{L}\\p{M}\\p{N}_])`,
          'giu',
        ),
      ),
    ].flatMap((match) => {
      const code = normalizeCurrencyAlias(match[0]);
      return code ? [code] : [];
    }),
  );
  const currencyOnly = new RegExp(`^(?:(?:в|in)\\s+)?(?:${CURRENCY_TOKEN_PATTERN})[.!]?$`, 'iu');
  const requestClauses = previousText
    .split(/[;\n]+/u)
    .map((clause) => clause.trim())
    .filter((clause) => clause && !currencyOnly.test(clause));
  if (
    currencies.size === 1 &&
    providedNumbers(previousText).length <= 1 &&
    requestClauses.length <= 1 &&
    !/(?<!\p{L})(?:и|and)(?!\p{L})/iu.test(previousText)
  ) {
    return { currency: [...currencies][0] ?? null, required: false };
  } else if (currencies.size > 0) {
    // Declining an ambiguous inheritance cannot silently authorize the group default.
    return { currency: null, required: true };
  }
  return { currency: null, required: false };
}

function clarificationStep(
  reply: string,
  history: readonly { role: string; content: string }[],
  index: number,
) {
  const question = history[index];
  const previous = history[index - 1];
  if (question?.role !== 'assistant' || previous?.role !== 'user' || !previous.content.trim())
    return null;
  const kind = financialClarification(plain(question.content));
  if (!kind) return null;
  const canonical = clarificationReply(reply, kind);
  if (canonical === null) return null;
  return { previous, kind, canonical };
}

/** Follow only recognized adjacent replies, retaining denomination but never old amounts. */
function amountCurrencyThroughClarifications(
  content: string,
  history: readonly { role: string; content: string }[],
  index: number,
): ReturnType<typeof amountReplyCurrency> {
  let request = content;
  for (; index >= 1; index -= 2) {
    const step = clarificationStep(plain(request), history, index);
    if (!step) break;
    if (step.kind === 'currency')
      return { currency: normalizeCurrencyAlias(step.canonical), required: false };
    if (step.kind === 'amount') {
      const explicit = amountReplyCurrency(step.canonical);
      if (explicit.currency || explicit.required) return explicit;
    }
    request = step.previous.content;
  }
  return amountReplyCurrency(request);
}

/** A clarification continues the immediately preceding user request, never an assistant's numbers. */
export function monetaryRequestContext(
  current: string,
  history: readonly { role: string; content: string }[],
): { text: string; currency: string | null; currencyRequired?: boolean } {
  const requests = [current];
  let currency: string | null = null;
  let currencyRequired = false;
  let reply = plain(current);
  for (let index = history.length - 1; index >= 1; index -= 2) {
    const step = clarificationStep(reply, history, index);
    if (!step) break;
    const { previous, kind, canonical } = step;
    if (requests.length === 1) {
      requests[0] = canonical;
      // Only this separate reply to an adjacent currency question confirms a currency.
      if (kind === 'currency') currency = canonical;
    }
    // Retain an unambiguous authored denomination, never the replaced amount or a sibling's.
    if (kind === 'amount') {
      if (!currency && !claims(canonical).some((claim) => claim.unit)) {
        const inherited = amountCurrencyThroughClarifications(previous.content, history, index - 2);
        currency = inherited.currency;
        currencyRequired = inherited.required;
      }
      break;
    }
    requests.unshift(previous.content);
    reply = plain(previous.content);
  }
  return { text: requests.join('\n'), currency, ...(currencyRequired ? { currencyRequired } : {}) };
}

/** Compatibility wrapper for callers that only need the resumed user-authored text. */
export function monetaryRequestText(
  current: string,
  history: readonly { role: string; content: string }[],
): string {
  return monetaryRequestContext(current, history).text;
}

const WRITE_REQUEST =
  /(?<!\p{L})(?:запиши|добавь|удали|измени|установи|сохрани|поставь|создай|отключи|обнули|внеси|save|record|delete|remove|set|add|create|disable)(?!\p{L})/iu;

export const FINANCIAL_SUBJECT =
  /(?<![\p{L}\p{N}_])(?:бюджет\p{L}*|расход\p{L}*|потрат\p{L}*|трат\p{L}*|заплат\p{L}*|остат\p{L}*|сумм(?:а|ы|е|у|ой|ам|ами|ах)|денег|деньг\p{L}*|валют\p{L}*|доллар\p{L}*|евро|динар\p{L}*|рубл\p{L}*|EUR|RSD|USD|budget\p{L}*|expense\p{L}*|balance\p{L}*|spend\p{L}*|spent|paid)(?![\p{L}\p{N}_])/iu;

/** Bare amounts and clarification replies retain financial context without becoming write receipts. */
export function financialRequest(userMessage: string): boolean {
  return (
    WRITE_REQUEST.test(userMessage) ||
    /(?<![\p{L}\p{N}_])\p{N}/u.test(userMessage) ||
    NUMBER_WORDS.test(userMessage) ||
    FINANCIAL_SUBJECT.test(userMessage)
  );
}

interface RequestedAction {
  name: string;
  clause: string;
  categoryAction?: 'create' | 'delete';
}

function requestedCategoryAction(clause: string): 'create' | 'delete' | undefined {
  if (/(?<!\p{L})(?:удали|delete|remove)(?!\p{L})/iu.test(clause)) return 'delete';
  if (/(?<!\p{L})(?:создай|добавь|create|add)(?!\p{L})/iu.test(clause)) return 'create';
  return undefined;
}

function actionFamily(clause: string): string | null {
  const removal = /(?<!\p{L})(?:удали|delete|remove)(?!\p{L})/iu.test(clause);
  if (/бюджет|лимит|budget|limit/iu.test(clause)) {
    return removal ? 'delete_budget' : 'set_budget';
  } else if (/промпт|инструкци|prompt/iu.test(clause)) {
    return 'set_custom_prompt';
  } else if (/настройк|валют\p{L}*\s+групп|setting|group\s+currency/iu.test(clause)) {
    return 'update_group_setting';
  } else if (
    /категор|categor/iu.test(clause) &&
    !/расход|покуп|expense|запиши|внеси|record|save/iu.test(clause)
  ) {
    return 'manage_category';
  } else if (removal) {
    return 'delete_expense';
  } else if (/расход|покуп|expense|запиши|добавь|сохрани|внеси|record|save|add/iu.test(clause)) {
    return 'add_expense';
  }
  return null;
}

/** Only an adjacent category conjunction inherits the preceding action's target family. */
function categoryContinuation(
  clause: string,
  previous: RequestedAction | null,
): RequestedAction | false | null {
  if (previous?.name !== 'manage_category') return null;
  const target = clause.trim();
  if (/^(?:спасибо|пожалуйста|благодарю|thanks|please|thank you)$/iu.test(target)) return null;
  // Other unfinished continuations stay unresolved; do not silently acknowledge them.
  if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u.test(target)) return false;
  return { ...previous, clause: target };
}

function requestedWriteAction(clause: string): RequestedAction | null {
  const name = actionFamily(clause);
  if (!name) return null;
  const categoryAction = name === 'manage_category' ? requestedCategoryAction(clause) : undefined;
  return { name, clause, ...(categoryAction ? { categoryAction } : {}) };
}

function requestedAction(
  clause: string,
  onlyNonMonetary: boolean,
  hasPrevious: boolean,
  continuation: RequestedAction | null,
): RequestedAction | false | null {
  if (WRITE_REQUEST.test(clause)) return requestedWriteAction(clause);
  if (onlyNonMonetary) {
    if (
      /^\s*(?:покажи|выведи|отобрази|show|display|render)(?!\p{L})/iu.test(clause) &&
      /таблиц|table/iu.test(clause)
    )
      return { name: 'render_table', clause };
    if (financialRequest(clause)) return false;
  }
  const categoryTarget = categoryContinuation(clause, continuation);
  if (categoryTarget !== null) return categoryTarget;
  // An omitted verb leaves another financial target unproven by a generic completion.
  if (
    hasPrevious &&
    /(?<!\p{L})(?:бюджет\p{L}*|лимит\p{L}*|расход\p{L}*|покуп\p{L}*|budget\p{L}*|limit\p{L}*|expense\p{L}*)(?!\p{L})/iu.test(
      clause,
    )
  )
    return false;
  return null;
}

function categoryOperationMatchesRequest(
  request: RequestedAction,
  action: unknown,
  name: unknown,
): boolean {
  if (!request.categoryAction || action !== request.categoryAction || typeof name !== 'string')
    return false;
  if (mentionedCategories(request.clause, [name]).length > 0) return true;
  // A fully specified other category cannot be acknowledged by this receipt.
  return /^(?:\s*)(?:создай|добавь|create|add)\s+(?:новую\s+)?(?:категорию|category)\s*$/iu.test(
    request.clause,
  );
}

function operationMatchesRequest(request: RequestedAction, source: FinancialToolEvidence): boolean {
  if (source.name !== request.name) return false;
  const input = parseToolInput(source.input);
  if (source.name === 'manage_category')
    return categoryOperationMatchesRequest(request, input?.['action'], input?.['name']);
  if (source.name === 'update_group_setting' && input?.['setting'] === 'default_currency') {
    const units = [
      ...request.clause.matchAll(
        new RegExp(
          `(?<![\\p{L}\\p{M}\\p{N}_])(?:${CURRENCY_TOKEN_PATTERN})(?![\\p{L}\\p{M}\\p{N}_])`,
          'giu',
        ),
      ),
    ].flatMap((match) => {
      const code = normalizeCurrencyAlias(match[0]);
      return code ? [code] : [];
    });
    const selected = new Set(units);
    if (selected.size > 0) {
      const value = normalizeCurrencyAlias(String(input['value']));
      return selected.size === 1 && value !== null && selected.has(value);
    }
  }
  return true;
}

function coversRequestedActions(
  required: readonly RequestedAction[],
  sources: readonly FinancialToolEvidence[],
): boolean {
  const used = new Set<number>();
  return required.every((request) => {
    const index = sources.findIndex(
      (source, candidate) => !used.has(candidate) && operationMatchesRequest(request, source),
    );
    if (index < 0) return false;
    used.add(index);
    return true;
  });
}

/** A generic completion covers each explicitly requested action occurrence and target. */
export function completedRequestedWrites(
  userMessage: string,
  evidence: readonly FinancialToolEvidence[],
  onlyNonMonetary = false,
): boolean {
  const required: RequestedAction[] = [];
  // Treat separating commas as request boundaries while retaining decimal commas.
  const clauses = userMessage.split(
    onlyNonMonetary
      ? /([.!?;\n]+|(?<!\d),|,(?!\d)|(?<!\p{L})(?:и|and)(?!\p{L}))/iu
      : /([.!?;\n]+|(?<!\p{L})(?:и|and)(?!\p{L}))/iu,
  );
  let previous: RequestedAction | null = null;
  for (let index = 0; index < clauses.length; index += 2) {
    const conjoined = /^(?:и|and|,)$/iu.test(clauses[index - 1] ?? '');
    const action = requestedAction(
      clauses[index] ?? '',
      onlyNonMonetary,
      required.length > 0,
      conjoined ? previous : null,
    );
    if (action === false) return false;
    if (action) required.push(action);
    previous = action;
  }
  if (
    onlyNonMonetary &&
    (required.length === 0 ||
      required.some(
        ({ name }) =>
          ![
            'render_table',
            'manage_category',
            'update_group_setting',
            'set_custom_prompt',
          ].includes(name),
      ))
  )
    return false;
  const successful = evidence.filter(
    (source) => source.success && FINANCIAL_TOOLS.has(source.name),
  );
  return required.length > 0
    ? coversRequestedActions(required, successful)
    : !WRITE_REQUEST.test(userMessage) ||
        successful.some((source) => READ_ONLY_TOOL_NAMES[source.name] !== true);
}

function positiveWriteClause(clause: string): string {
  return (
    clause
      .replace(
        /(?<!\p{L})(?:не\s+(?:запис|сохран|добав|вн[её]с|уч[её]л|учл|учт|созда|постав|отключ|удал|установ|обнов|измен)\p{L}*|not\s+(?:recorded|saved|added|entered|created|disabled|deleted|removed|set|updated|changed))/giu,
        '',
      )
      .replace(
        /(?<!\p{L})не\s+(?:зан[её]с(?:л[аои])?|занес[её]н(?:а|о|ы)?|зафиксирова(?:л(?:а|и)?|н(?:а|о|ы)?)|обнул(?:ил(?:а|и)?|[её]н(?:а|о|ы)?))(?!\p{L})/giu,
        '',
      )
      // Remove only the producer's complete display labels from mutation detection.
      // Monetary claims still need their matching source facts below.
      .replace(/^\s*Recorded spending in disabled budget categories:/u, '')
      .replace(/^(\s*Total )recorded(?= spending for all listed categories:)/u, '$1')
      .replace(
        /^(\s*[^:\n]+: )recorded( spending: [^\n]*)\[DISABLED\]( \| no active limit)$/u,
        '$1$2$3',
      )
      .replace(/(\| forecast unavailable: future-dated )recorded(?= spending$)/u, '$1')
      .replace(/^(\s*No budgets )set(?=(?: for \d{4}-\d{2})?\.$)/u, '$1')
  );
}

function namedWriteClaims(positive: string, removed: boolean): string[] {
  const required = new Set<string>();
  let named = false;
  if (/расход|трат|expense/iu.test(positive)) {
    required.add(removed ? 'delete_expense' : 'add_expense');
    named = true;
  }
  if (/бюджет|лимит|budget/iu.test(positive)) {
    required.add(removed ? 'delete_budget' : 'set_budget');
    named = true;
  }
  if (/настройк|setting|валют\p{L}*\s+групп|group\s+currency/iu.test(positive)) {
    required.add('update_group_setting');
    named = true;
  }
  if (/промпт|инструкци|prompt/iu.test(positive)) {
    required.add('set_custom_prompt');
    named = true;
  }
  if (!named && /категор|categor/iu.test(positive)) {
    required.add('manage_category');
    named = true;
  }

  return [...required];
}

function fallbackWriteClaim(userMessage: string, removed: boolean): string[] {
  const required = new Set<string>();

  if (/бюджет|лимит|budget/iu.test(userMessage))
    required.add(removed ? 'delete_budget' : 'set_budget');
  else if (/настройк|setting/iu.test(userMessage)) required.add('update_group_setting');
  else required.add(removed ? 'delete_expense' : 'write');

  return [...required];
}

function clauseWriteClaims(positive: string, userMessage: string): string[] {
  const saved =
    /(?<!\p{L})(?:запис(?:ал(?:а|и)?|ан(?:а|о|ы)?)|сохран(?:ил(?:а|и)?|[её]н(?:а|о|ы)?)|добав(?:ил(?:а|и)?|лен(?:а|о|ы)?)|вн[её]с(?:л[аои])?|внес[её]н(?:а|о|ы)?|зан[её]с(?:л[аои])?|занес[её]н(?:а|о|ы)?|зафиксирова(?:л(?:а|и)?|н(?:а|о|ы)?)|уч[её]л|учл[аои]|учт[её]н(?:а|о|ы)?|созда(?:л(?:а|и)?|н(?:а|о|ы)?)|recorded|saved|added|entered|created)(?!\p{L})/iu.test(
      positive,
    );
  const removed =
    /(?<!\p{L})(?:удал(?:ил(?:а|и)?|[её]н(?:а|о|ы)?)|deleted|removed)(?!\p{L})/iu.test(positive);
  const changed =
    /(?<!\p{L})(?:установ(?:ил(?:а|и)?|лен(?:а|о|ы)?)|постав(?:ил(?:а|и)?|лен(?:а|о|ы)?)|отключ(?:ил(?:а|и)?|[её]н(?:а|о|ы)?)|обнул(?:ил(?:а|и)?|[её]н(?:а|о|ы)?)|обнов(?:ил(?:а|и)?|л[её]н(?:а|о|ы)?)|измен(?:ил(?:а|и)?|[её]н(?:а|о|ы)?)|set|updated|changed|disabled)(?!\p{L})/iu.test(
      positive,
    );
  if (!saved && !removed && !changed) return [];
  const named = namedWriteClaims(positive, removed);
  return named.length > 0 ? named : fallbackWriteClaim(userMessage, removed);
}

export function assertedWrites(text: string, userMessage: string): string[] {
  if (/^(?:готово|done)[!. ]*$/iu.test(text.trim())) return ['write'];
  const required = new Set<string>();
  for (const clause of text.split(/(?<=[.!?])\s+|[\n;,]+|\s+(?:и|and|а также)\s+/iu)) {
    if (clause.includes('?')) continue;
    for (const name of clauseWriteClaims(positiveWriteClause(clause), userMessage))
      required.add(name);
  }
  return [...required];
}

/** Finite nonfinancial paths; free prose in a financial/action context needs source rendering. */
export function safeConversation(
  text: string,
  userMessage: string,
  evidence: readonly FinancialToolEvidence[],
): boolean {
  if (/\p{N}/u.test(text) || claims(text).length > 0) return false;
  if (!text.trim()) return true;
  const normalized = text.trim().replace(/^[^\p{L}]+/u, '');
  if (
    /^(?:спасибо|пожалуйста|всего доброго|до свидания|пока|thanks|thank you)[!., ]*$/iu.test(
      normalized,
    )
  )
    return true;
  if (/^(?:готово|хорошо|ок|okay|ok|done)[!. ]*$/iu.test(normalized)) {
    // Completed display/settings actions keep their acknowledgments. Monetary writes need
    // receipts because a generic completion cannot establish every requested occurrence.
    return completedRequestedWrites(userMessage, evidence, financialRequest(userMessage));
  }
  // Complete questions and general topic descriptions do not assert a financial result.
  if (
    /^(?:расход\s+(?:записан|сохран[её]н)|бюджет\s+(?:установлен|отключ[её]н)|операция\s+выполнена)\s*\?$/iu.test(
      normalized,
    ) ||
    /^(?:я веду (?:(?:личный|семейный) )?бюджет|(?:понедельник|вторник|среда|четверг|пятница|суббота|воскресенье) [—–-] (?:удобный|подходящий) день для проверки бюджета|(?:сотовая|мобильная) связь [—–-] категория расходов)[!. ]*$/iu.test(
      normalized,
    )
  )
    return true;
  const deniedOrUnknown = knownOutcomeReply(normalized, userMessage, evidence);
  if (deniedOrUnknown !== null) return deniedOrUnknown;
  if (
    /^(?:(?:нет данных|недостаточно данных)(?: для ответа о (?:расходах|бюджете))?|не удалось подтвердить расч[её]ты|cannot verify|not enough data)[!. ]*$/iu.test(
      normalized,
    )
  )
    return true;
  return safeHelpConversation(text, userMessage);
}

function safeHelpConversation(text: string, userMessage: string): boolean {
  const asksForHelp = /пример|помощ|как\s|умеешь|example|how\s|help/iu.test(userMessage);
  return (
    asksForHelp &&
    !CAUSE_WORDS.test(text) &&
    !NUMBER_WORDS.test(text) &&
    assertedWrites(text, userMessage).length === 0 &&
    text
      .split(/(?<=[.!?])\s+|\n+/u)
      .every((sentence) =>
        /^(?:(?:открой|выбери|используй)\s+(?:меню|настройки|валюту|категорию|команду\s+\/[a-z_]+)|напиши\s+(?:расход|сумму|категорию)|затем\s+подтверди\s+(?:категорию|валюту|запись)|я\s+умею\s+(?:вести\s+бюджет|записывать\s+расходы(?:\s+и\s+строить\s+прогнозы)?)|если\s+нужно\s+больше\s+деталей,\s+спроси|пример(?:\s+сообщения)?|например(?:,?\s+напиши)?|example(?:\s+message)?|(?:open|choose|use)\s+(?:the\s+)?(?:menu|settings|currency|category|\/[a-z_]+))[!., :]*$/iu.test(
          sentence.trim(),
        ),
      )
  );
}

function deniedOperation(denied: RegExpMatchArray): string | null {
  const subject = denied[1]?.toLowerCase();
  const removal = /^удал/iu.test(denied[2] ?? '');
  return subject === 'расход'
    ? removal
      ? 'delete_expense'
      : 'add_expense'
    : subject === 'бюджет'
      ? removal
        ? 'delete_budget'
        : 'set_budget'
      : null;
}

function knownOutcomeReply(
  normalized: string,
  userMessage: string,
  evidence: readonly FinancialToolEvidence[],
): boolean | null {
  const denied = normalized.match(
    /^(?:(расход|бюджет|операция)\s+)?не\s+(сохран[её]н[ао]?|сохранил[аи]?|записан[ао]?|записал[аи]?|вн[её]с(?:л[аои])?|внес[её]н[ао]?|уч[её]л|учл[аои]|учт[её]н[ао]?|зан[её]с(?:л[аои])?|занес[её]н[ао]?|зафиксирова(?:л[аи]?|н[ао]?)|обнул(?:ил[аи]?|[её]н[ао]?)|установлен[ао]?|установил[аи]?|поставлен[ао]?|поставил[аи]?|отключ[её]н[ао]?|отключил[аи]?|удал[её]н[ао]?|удалил[аи]?|выполнен[ао]?|выполнил[аи]?)[!. ]*$/iu,
  );
  const completed = evidence.filter(
    (source) =>
      source.success &&
      FINANCIAL_TOOLS.has(source.name) &&
      READ_ONLY_TOOL_NAMES[source.name] !== true,
  );
  if (denied) {
    const operation = deniedOperation(denied);
    // A different operation's receipt does not settle this explicitly named outcome.
    return operation
      ? !completed.some((source) => source.name === operation)
      : !(completed.length > 0 && completedRequestedWrites(userMessage, evidence));
  }
  if (
    /^(?:(?:остаток|результат|исход операции|сумма|remaining|result)\s+)?(?:пока\s+)?(?:неизвест(?:ен|на|но)?|не подтвержд[её]н[ао]?|недоступ(?:ен|на|но)|unknown|unavailable)[!. ]*$/iu.test(
      normalized,
    )
  ) {
    return !(
      /^исход операции\s/iu.test(normalized) &&
      completed.length > 0 &&
      completedRequestedWrites(userMessage, evidence)
    );
  }

  return null;
}
