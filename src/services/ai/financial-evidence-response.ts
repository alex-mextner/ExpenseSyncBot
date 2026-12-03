/** Deterministic response claims must retain current source meaning and units. */
import {
  financialClarification,
  isBudgetSyntaxExample,
  isCurrentDateReply,
  FINANCIAL_NUMBER_PATTERN as NUMBER,
} from './financial-conversation';
import { groundedCalculations } from './financial-evidence-calculations';
import {
  CURRENCY_NAMES,
  claims,
  type Fact,
  FINANCIAL_TOOLS,
  type FinancialEvidenceVerdict,
  type FinancialToolEvidence,
  factsFor,
  identifiers,
  isDirectQuote,
  type NumberClaim,
  numberValue,
  periodsFor,
  plain,
  roleAt,
  scopeMatches,
} from './financial-evidence-facts';
import {
  assertedWrites,
  CAUSE_WORDS,
  completedRequestedWrites,
  DERIVED_WORDS,
  FINANCIAL_SUBJECT,
  FORECAST_WORDS,
  financialRequest,
  isCurrencyClarification,
  NUMBER_WORDS,
  safeConversation,
  UNKNOWN,
} from './financial-evidence-request';
import { READ_ONLY_TOOL_NAMES } from './tools';

function withoutSourceMetadata(text: string, sources: readonly FinancialToolEvidence[]): string {
  const counts = new Set(
    sources.flatMap((source) =>
      [
        ...source.output.matchAll(
          /(?:Count:\s*(?<count>\d+)\b|all\s+(?<all>\d+)\s+expenses?\b|\((?<parenthesized>\d+)\s+(?:expenses?|ops)\))/giu,
        ),
      ].map(
        (match) =>
          match.groups?.['count'] ?? match.groups?.['all'] ?? match.groups?.['parenthesized'],
      ),
    ),
  );
  return text.replace(
    /(\d+)\s*(?:расход(?:а|ов)?|операци(?:я|и|й)|expenses?|ops)(?!\p{L})/giu,
    (whole, count: string) => (counts.has(count) ? '' : whole),
  );
}

function normalizeConversationText(
  text: string,
  userMessage: string,
  evidence: readonly FinancialToolEvidence[],
): string {
  // Only a complete, sequential help list may omit its same-line numbering from prose checks.
  // A standalone monetary line or an arbitrary prefix remains part of the visible claim.
  const list = text
    .trim()
    .split('\n')
    .map((line) => line.match(/^[\t ]*(\d+)[.)][\t ]+(\S.*)$/u));
  if (list.every((line, index) => line && line[1] === String(index + 1))) {
    const help = list.map((line) => line?.[2] || '').join('\n');
    if (safeConversation(help, userMessage, evidence)) text = help;
  }
  return normalizeExampleText(text, userMessage);
}

function normalizeExampleText(text: string, userMessage: string): string {
  // A requested, quoted input template describes syntax, not the user's actual finances.
  if (
    /^(?:покажи пример,? как записать расход|покажи пример записи расхода|как записать расход|show an example of (?:recording|adding) an expense|how to (?:record|add) an expense)[.?!]*$/iu.test(
      userMessage.trim(),
    ) &&
    /^(?:пример(?: сообщения)?|например,? напиши|example(?: message)?)[\s:]/iu.test(text.trim())
  ) {
    const templates = [...text.matchAll(/«[^»]*»|“[^”]*”|"[^"\n]*"/gu)];
    const outside = text.replace(/«[^»]*»|“[^”]*”|"[^"\n]*"/gu, '');
    if (
      templates.length > 0 &&
      templates.every(
        ([template]) =>
          new RegExp(
            `^[«“"]${NUMBER}(?:\\s+${CURRENCY_NAMES})?\\s+[\\p{L}][\\p{L}\\p{M} _-]{0,79}[»”"]$`,
            'iu',
          ).test(template) &&
          !DERIVED_WORDS.test(template) &&
          !/[+*/=×÷]/u.test(template),
      ) &&
      !DERIVED_WORDS.test(outside) &&
      !claims(outside).length &&
      !/\p{N}/u.test(outside)
    )
      text = outside;
  }

  return text;
}

function supportedClaim(
  claim: NumberClaim,
  sentence: string,
  facts: readonly Fact[],
  allCategories: readonly string[],
  partialData: boolean,
): boolean {
  const role = roleAt(sentence, claim);
  const matching = facts.filter(
    (fact) =>
      claim.value === fact.value &&
      claim.unit === fact.unit &&
      scopeMatches(fact, sentence, allCategories),
  );
  return matching.some((fact) =>
    role === 'record'
      ? fact.role === 'record' && fact.source === 'add_expense'
      : role === 'copy'
        ? true
        : fact.role === role ||
          (role === 'spent' && fact.role === 'total' && fact.source === 'get_expenses') ||
          (fact.role === 'calculated' && !(partialData && role === 'total')),
  );
}

function bareArithmetic(
  sentence: string,
  sentenceClaims: readonly NumberClaim[],
  sources: readonly FinancialToolEvidence[],
  facts: readonly Fact[],
  direct: boolean,
): { valid: boolean; ambiguous: boolean } {
  let withoutAmounts = sentence;
  for (const claim of [...sentenceClaims].reverse()) {
    withoutAmounts = withoutAmounts.slice(0, claim.start) + withoutAmounts.slice(claim.end);
  }
  const withoutIdentifiers = withoutAmounts
    .replace(/\b\d{4}-\d{2}(?:-\d{2})?\b/gu, '')
    .replace(/(?:\bID\s*:?\s*|#)\d+/giu, '');
  const withoutMetadata = withoutSourceMetadata(withoutIdentifiers, sources);
  if (/\p{N}/u.test(withoutMetadata)) {
    const bare = [
      ...withoutMetadata.matchAll(
        new RegExp(`(?<![\\p{L}\\p{N}_+.,-])${NUMBER}(?![\\p{L}\\p{N}_])`, 'gu'),
      ),
    ];
    if (
      bare.length === 0 ||
      bare.some(
        ([value]) =>
          !facts.some(
            (fact) =>
              fact.role === 'calculated' && fact.value === numberValue(value) && fact.unit === '',
          ),
      )
    ) {
      return { valid: false, ambiguous: false };
    }
    return { valid: true, ambiguous: !direct };
  }

  return { valid: true, ambiguous: false };
}

interface ResponseFacts {
  sources: readonly FinancialToolEvidence[];
  facts: readonly Fact[];
  allCategories: readonly string[];
  partialData: boolean;
}
function checkSentence(
  sentence: string,
  context: ResponseFacts,
): { error: string | null; ambiguous: boolean } {
  const { sources, facts, allCategories, partialData } = context;
  let ambiguous = false;
  const fail = (error: string) => ({ error, ambiguous: true });
  if (!sentence.trim()) return { error: null, ambiguous: false };
  const sentenceClaims = claims(sentence);
  // A direct quote keeps its complete context. Unquoted financial rewrites remain ambiguous.
  const direct = sources.some((source) => isDirectQuote(source, sentence));
  if (CAUSE_WORDS.test(sentence) && !direct)
    return fail('A financial causal explanation is not established by calculation results.');
  if (NUMBER_WORDS.test(sentence) && !direct) {
    return fail('A numerical claim written in words must be quoted from an authoritative result.');
  }
  if (
    FORECAST_WORDS.test(sentence) &&
    sentenceClaims.length === 0 &&
    !UNKNOWN.test(sentence) &&
    !direct
  ) {
    return fail('A forecast has no authoritative numerical result.');
  }
  if (
    sentenceClaims.some(
      (claim) => !supportedClaim(claim, sentence, facts, allCategories, partialData),
    )
  )
    return fail(
      'A value, currency, calculation role or total scope lacks successful current-run evidence.',
    );
  if (sentenceClaims.length > 0 && !direct) ambiguous = true;
  const arithmetic = bareArithmetic(sentence, sentenceClaims, sources, facts, direct);
  if (!arithmetic.valid) return fail('Unit-free arithmetic has no successful calculator result.');
  if (arithmetic.ambiguous) ambiguous = true;
  if (
    sentenceClaims.length === 0 &&
    DERIVED_WORDS.test(sentence) &&
    !UNKNOWN.test(sentence) &&
    !direct
  )
    ambiguous = true;
  return { error: null, ambiguous };
}

function operationClaimError(
  text: string,
  userMessage: string,
  sources: readonly FinancialToolEvidence[],
  writeClaims: readonly string[],
): string | null {
  const sourceIdentifiers = new Set(sources.flatMap((source) => identifiers(plain(source.output))));
  if (identifiers(text).some((identifier) => !sourceIdentifiers.has(identifier))) {
    return 'An identifier or record date is not present in successful current-run results.';
  }
  // A finite completion claim is an operation acknowledgment even without monetary digits.
  if (
    /^(?:готово|хорошо|ок|okay|ok|done)[!. ]*$/iu.test(text.trim()) &&
    (!completedRequestedWrites(userMessage, sources, financialRequest(userMessage)) ||
      (/^(?:готово|done)[!. ]*$/iu.test(text.trim()) &&
        !sources.some((source) => READ_ONLY_TOOL_NAMES[source.name] !== true)))
  ) {
    return 'A generic acknowledgment cannot establish completion of the requested operation.';
  }
  if (
    writeClaims.some(
      (claim) =>
        !sources.some((source) =>
          claim === 'write'
            ? READ_ONLY_TOOL_NAMES[source.name] !== true &&
              completedRequestedWrites(userMessage, sources)
            : source.name === claim,
        ),
    )
  ) {
    return 'A completed operation is claimed without a successful current-run write.';
  }

  return null;
}

function isFinancialResponse(
  text: string,
  financialContext: boolean,
  conversational: boolean,
  writeClaims: readonly string[],
): boolean {
  return (
    (financialContext && !conversational) ||
    writeClaims.length > 0 ||
    /\p{N}/u.test(text) ||
    claims(text).length > 0 ||
    (NUMBER_WORDS.test(text) &&
      (DERIVED_WORDS.test(text) ||
        /трат|расход|динар|рубл|евро|доллар|подорож|подешев|раза|RSD|EUR|USD|spent|cost/iu.test(
          text,
        ))) ||
    (FORECAST_WORDS.test(text) && !UNKNOWN.test(text) && !conversational) ||
    /\d\s*[+*/=−-]\s*\d/u.test(text) ||
    (CAUSE_WORDS.test(text) &&
      (financialContext || /EUR|RSD|USD|расход|бюджет|курс|округл/iu.test(text)))
  );
}

function supportedClarification(text: string, userMessage: string): boolean {
  const clarification = financialClarification(text);
  return Boolean(
    (clarification &&
      (clarification !== 'currency' || isCurrencyClarification(text, userMessage))) ||
      isBudgetSyntaxExample(text, userMessage) ||
      isCurrentDateReply(text, userMessage),
  );
}

/** Equal numbers cannot establish equal meaning: only a complete direct quote is unambiguous. */
export function checkFinancialResponse(
  response: string,
  evidence: readonly FinancialToolEvidence[],
  userMessage = '',
  defaultCurrency = 'EUR',
): FinancialEvidenceVerdict {
  let text = plain(response);
  text = normalizeConversationText(text, userMessage, evidence);
  if (supportedClarification(text, userMessage))
    return { approved: true, financial: false, ambiguous: false, reason: '' };
  const grounded = groundedCalculations(userMessage, evidence, defaultCurrency);
  const sources = evidence.filter(
    (item) =>
      item.success &&
      FINANCIAL_TOOLS.has(item.name) &&
      (item.name !== 'calculate' || grounded.has(item)),
  );
  // Preserve pure arithmetic authority as well as its verified inherited currency.
  const facts = sources.flatMap((source) => [
    ...factsFor(source),
    ...(source.name === 'calculate' ? grounded.get(source) || [] : []),
  ]);
  const writeClaims = assertedWrites(text, userMessage);
  const conversational = safeConversation(text, userMessage, evidence);
  const financialContext =
    financialRequest(userMessage) ||
    FINANCIAL_SUBJECT.test(text) ||
    sources.some((source) => !['get_categories', 'get_group_settings'].includes(source.name));
  const financial = isFinancialResponse(text, financialContext, conversational, writeClaims);
  const reject = (reason: string): FinancialEvidenceVerdict => ({
    approved: false,
    financial,
    ambiguous: true,
    reason,
  });
  if (!financial) return { approved: true, financial: false, ambiguous: false, reason: '' };
  const operationError = operationClaimError(text, userMessage, sources, writeClaims);
  if (operationError) return reject(operationError);
  // A complete literal result keeps its scope, units and qualifiers without model arithmetic.
  if (sources.some((source) => isDirectQuote(source, text))) {
    return { approved: true, financial, ambiguous: false, reason: '' };
  }
  if (financialContext && !conversational && !/\p{N}/u.test(text) && claims(text).length === 0) {
    return reject('Free financial or action prose needs an authoritative source rendering.');
  }
  const sourcePeriods = new Set(sources.flatMap(periodsFor));
  const claimedPeriods = [...text.matchAll(/\b(\d{4}-\d{2})(?:-\d{2})?\b/gu)];
  if (claimedPeriods.some((match) => !sourcePeriods.has(match[1] ?? ''))) {
    return reject('The stated period is not present in the current-run source.');
  }
  // Matching identifiers, counts or dates alone cannot establish the action or row binding.
  // Every financial rewrite outside the finite conversational paths needs source rendering.
  let ambiguous = !conversational;
  const allCategories = [...new Set(facts.flatMap((fact) => fact.categories))];
  const partialData = sources.some(
    (item) =>
      item.name === 'get_expenses' &&
      /More pages|page\s+\d+\s+of\s+(?:[2-9]\b|\d{2,})/iu.test(item.output),
  );
  for (const sentence of text.split(/(?<=[.!?])\s+|\n+/u)) {
    const checked = checkSentence(sentence, { sources, facts, allCategories, partialData });
    if (checked.error) return reject(checked.error);
    if (checked.ambiguous) ambiguous = true;
  }

  return { approved: true, financial, ambiguous, reason: '' };
}
