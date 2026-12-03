// Redact credentials and operational payloads at the final log boundary.
const REDACTED = '[REDACTED]';
const PRIVATE_FIELDS = new Set([
  'body',
  'requestbody',
  'responsebody',
  'rawbody',
  'prompt',
  'systemprompt',
  'messages',
  'content',
  'transcript',
  'rawresponse',
  'text',
  'preview',
  'messagepreview',
  'textpreview',
  'usertext',
  'userinput',
]);

function secretField(key: string): boolean {
  const normalized = key.replace(/[^a-z0-9]/gi, '').toLowerCase();
  return /(?:authorization|cookie|token|password|passwd|secret|apikey|apihash|privatekey|accesskey|encryptionkey|signingkey|masterkey|credential|credentials|sessionstring|sessionid|session|signature)(?:[0-9]+)?$/.test(
    normalized,
  );
}

function configuredSecrets(environment: { [key: string]: string | undefined }): string[] {
  const values = new Set<string>();
  for (const [key, value] of Object.entries(environment)) {
    // Short credentials are masked by field/pattern; global substring replacement would erase normal words.
    if (!value || value.length < 4 || !secretField(key)) continue;
    values.add(value);
    values.add(encodeURIComponent(value));
    values.add(encodeURIComponent(encodeURIComponent(value)));
    values.add(JSON.stringify(value).slice(1, -1));
  }
  return [...values].sort((left, right) => right.length - left.length);
}

function redactQuery(match: string, prefix: string, key: string): string {
  try {
    const decoded = decodeURIComponent(key.replace(/\+/g, ' '));
    return secretField(decoded) || decoded.toLowerCase() === 'key'
      ? `${prefix + key}=${REDACTED}`
      : match;
  } catch {
    // A malformed credential parameter is not safe to preserve verbatim.
    return `${prefix + key}=${REDACTED}`;
  }
}

function redactText(text: string, secrets: string[]): string {
  let clean = text;
  for (const secret of secrets) clean = clean.replaceAll(secret, REDACTED);
  return clean
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
      REDACTED,
    )
    .replace(/(?:bot)?\d{5,}:[A-Za-z0-9_-]{20,}/g, REDACTED)
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
      REDACTED,
    )
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`)
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/?#\s]+@/gi, `$1${REDACTED}@`)
    .replace(/([?&])([^=&#\s]+)=[^&#\s]*/g, redactQuery)
    .replace(/((?:set-cookie|cookie)\s*:\s*)[^\r\n]+/gi, `$1${REDACTED}`)
    .replace(
      /(["']?\b(?:[a-z0-9_.-]*(?:authorization|cookie|token|password|passwd|secret|api[-_]?key|api[-_]?hash|private[-_]?key|access[-_]?key|encryption[-_]?key|signing[-_]?key|master[-_]?key|credentials?|session(?:[-_]?string|[-_]?id)?|signature)[0-9]*)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&#]+)/gi,
      `$1${REDACTED}`,
    );
}

function redactValue(
  value: unknown,
  secrets: string[],
  hidePayloads: boolean,
  seen = new WeakSet(),
): unknown {
  if (typeof value === 'string') return redactText(value, secrets);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  let clean: unknown;
  if (Array.isArray(value)) {
    clean = value.map((item) => redactValue(item, secrets, hidePayloads, seen));
  } else {
    const fields =
      value instanceof Error
        ? {
            ...value,
            type: value.name,
            message: value.message,
            stack: value.stack,
            ...(value.cause !== undefined && { cause: value.cause }),
            ...(value instanceof AggregateError && { errors: value.errors }),
          }
        : value instanceof Date
          ? value.toISOString()
          : value;
    if (typeof fields === 'string') return redactText(fields, secrets);
    clean = Object.fromEntries(
      Object.entries(fields).map(([key, item]) => {
        const privateField =
          hidePayloads && PRIVATE_FIELDS.has(key.replace(/[^a-z0-9]/gi, '').toLowerCase());
        return [
          redactText(key, secrets),
          secretField(key) || privateField
            ? REDACTED
            : redactValue(item, secrets, hidePayloads, seen),
        ];
      }),
    );
  }
  seen.delete(value);
  return clean;
}

/** Sanitizes the serialized Pino boundary, including child bindings, messages and error causes. */
export function createLogSanitizer(
  parse: (line: string) => unknown,
  service: string,
  environment: { [key: string]: string | undefined } = process.env,
) {
  const secrets = configuredSecrets(environment);
  return {
    text: (text: string) => redactText(text, secrets),
    value: (value: unknown, hidePayloads = true): unknown => {
      try {
        return redactValue(value, secrets, hidePayloads);
      } catch {
        // Secondary sinks receive an explicit safe marker, never a raw object or thrown secret.
        return { event: 'logging.sanitization_failed' };
      }
    },
    line: (line: string): string => {
      try {
        const record = parse(line);
        if (record === null || typeof record !== 'object' || Array.isArray(record))
          throw new Error('Invalid log record');
        return `${JSON.stringify(redactValue(record, secrets, true))}\n`;
      } catch {
        // Logging failures must never fall back to the original potentially secret-bearing record.
        return `${JSON.stringify({
          level: 50,
          time: Date.now(),
          service,
          environment: environment['NODE_ENV'] ?? 'production',
          event: 'logging.sanitization_failed',
          msg: 'Log record could not be safely sanitized',
        })}\n`;
      }
    },
  };
}
