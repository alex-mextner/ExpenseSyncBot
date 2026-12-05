// BANK_REGISTRY — auto-discovered from ZenPlugins preferences.xml at module load.
// No manual entries needed; adding a ZenPlugin subdirectory is enough.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Transaction as ZenPluginsTransaction } from './zenmoney-types';

export interface ZenAccount {
  id: string;
  title: string;
  balance?: number | null;
  currency?: string;
  // ZenPlugins convention: currency code is stored in 'instrument'
  instrument?: string;
  type?: 'checking' | 'savings' | 'credit';
  syncIds?: string[];
}

export interface ZenTransaction {
  id: string;
  date: string;
  /** Explicit bank authorization state; absence is unknown, not booked. */
  hold?: boolean;
  merchant_country?: string;
  sum: number; // negative = debit/outgoing, positive = credit/incoming (ZenMoney convention)
  currency: string;
  merchant?: string;
  mcc?: number;
  comment?: string;
  account?: string;
  // Present when the transaction was made in a different currency than the card account.
  // Example: USD card used in Serbia — sum=-68.30 USD, invoice_sum=6703.40 RSD.
  invoice_sum?: number;
  invoice_currency?: string;
}

export type ScrapeResult = {
  accounts: ZenAccount[];
  transactions: (ZenTransaction | ZenPluginsTransaction)[];
};

export type ScrapeFunction = (args: {
  preferences: Record<string, string>;
  fromDate: Date;
  toDate: Date;
}) => Promise<ScrapeResult>;

export type CredentialField = {
  name: string;
  type: 'text' | 'password' | 'otp';
  prompt: string;
};

export interface BankPlugin {
  name: string;
  plugin: () => Promise<{ scrape: ScrapeFunction }>;
  /** Fields the wizard will prompt the user to fill in. */
  fields: CredentialField[];
  /** Auto-filled credential values (date, checkbox, ListPreference defaults). */
  defaults?: Record<string, string>;
}

// ZenPlugins are loaded via dynamic import with a runtime-constructed path so that
// TypeScript does not traverse into the submodule (which has incompatible tsconfig settings).
const pluginPath = (rel: string): string => new URL(rel, import.meta.url).pathname;

function loadPlugin(rel: string): Promise<{ scrape: ScrapeFunction }> {
  return import(/* @vite-ignore */ pluginPath(rel)) as Promise<{ scrape: ScrapeFunction }>;
}

// ─── Auto-discovery ───────────────────────────────────────────────────────────

const PLUGINS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'ZenPlugins/src/plugins');

// Directories that are not real bank plugins (no preferences.xml or utility-only).
const SKIP_DIRS = new Set(['bootloader', 'example', 'faktura']);

// Two-letter ISO country codes used as suffixes in ZenPlugin directory names.
const COUNTRY_CODES = new Set([
  'ge',
  'by',
  'ua',
  'kz',
  'rs',
  'md',
  'tr',
  'ec',
  'am',
  'uz',
  'az',
  'vn',
]);

/** Converts a ZenPlugin directory name to a human-readable display name. */
function pluginDirToName(dir: string): string {
  const parts = dir.split('-');
  const last = parts[parts.length - 1] ?? '';
  const isCountryCode = last.length === 2 && COUNTRY_CODES.has(last) && parts.length > 1;

  const nameParts = isCountryCode ? parts.slice(0, -1) : parts;
  const country = isCountryCode ? last.toUpperCase() : null;

  // Short segments (≤4 chars) are treated as acronyms and uppercased.
  const name = nameParts
    .map((p) => (p.length <= 4 ? p.toUpperCase() : p.charAt(0).toUpperCase() + p.slice(1)))
    .join(' ');

  return country ? `${name} (${country})` : name;
}

interface ParsedPreferences {
  fields: CredentialField[];
  defaults: Record<string, string>;
}

interface PreferenceAttrs {
  key: string | undefined;
  title: string | undefined;
  inputType: string;
  defaultValue: string | undefined;
  obligatory: boolean;
}

function readPreferenceAttrs(attrs: string): PreferenceAttrs {
  return {
    key: /\bkey="([^"]+)"/.exec(attrs)?.[1],
    title: /\btitle="([^"]+)"/.exec(attrs)?.[1],
    inputType: /\binputType="([^"]+)"/.exec(attrs)?.[1] ?? 'text',
    defaultValue: /\bdefaultValue="([^"]+)"/.exec(attrs)?.[1],
    obligatory: /\bobligatory="true"/.test(attrs),
  };
}

/** Returns the silent default for an EditTextPreference, or undefined when the user must be prompted. */
function silentEditTextDefault(p: PreferenceAttrs): string | undefined {
  // Auto-fill types — store as defaults, no user prompt.
  if (p.inputType === 'date' || p.inputType === 'checkbox') {
    return p.defaultValue ?? (p.inputType === 'date' ? '2020-01-01T00:00:00.000Z' : 'false');
  }
  // Non-obligatory fields that have a default value — auto-fill silently.
  if (!p.obligatory && p.defaultValue !== undefined) return p.defaultValue;
  return undefined;
}

function parseEditTextPreferences(xml: string, out: ParsedPreferences): void {
  // Match EditTextPreference opening tags (attributes may span multiple lines).
  // [^>]* matches any char except >, including newlines, so no `s` flag needed.
  const editTextRe = /<EditTextPreference([^>]*?)(?:\/>|>)/g;

  for (const m of xml.matchAll(editTextRe)) {
    const p = readPreferenceAttrs(m[1] ?? '');
    if (!p.key) continue;

    const silentDefault = silentEditTextDefault(p);
    if (silentDefault !== undefined) {
      out.defaults[p.key] = silentDefault;
      continue;
    }

    const type: 'text' | 'password' =
      p.inputType === 'textPassword' || p.inputType === 'numberPassword' ? 'password' : 'text';
    out.fields.push({ name: p.key, type, prompt: p.title ?? p.key });
  }
}

function parseListPreferences(xml: string, out: ParsedPreferences): void {
  // ListPreference — always auto-fill with defaultValue.
  const listRe = /<ListPreference([^>]*?)(?:\/>|>)/g;
  for (const m of xml.matchAll(listRe)) {
    const { key, defaultValue } = readPreferenceAttrs(m[1] ?? '');
    if (key) out.defaults[key] = defaultValue ?? 'true';
  }
}

function parsePreferencesXml(xml: string): ParsedPreferences {
  const parsed: ParsedPreferences = { fields: [], defaults: {} };
  parseEditTextPreferences(xml, parsed);
  parseListPreferences(xml, parsed);
  return parsed;
}

function buildRegistry(): Record<string, BankPlugin> {
  const registry: Record<string, BankPlugin> = {};

  let dirs: string[];
  try {
    dirs = readdirSync(PLUGINS_DIR);
  } catch {
    return registry;
  }

  for (const dir of dirs.sort()) {
    if (SKIP_DIRS.has(dir)) continue;

    const pluginDir = join(PLUGINS_DIR, dir);
    const prefsPath = join(pluginDir, 'preferences.xml');
    if (!existsSync(prefsPath)) continue;

    const indexTs = join(pluginDir, 'index.ts');
    const indexJs = join(pluginDir, 'index.js');
    const hasTs = existsSync(indexTs);
    const hasJs = existsSync(indexJs);
    if (!hasTs && !hasJs) continue;

    const relPath = hasTs
      ? `./ZenPlugins/src/plugins/${dir}/index.ts`
      : `./ZenPlugins/src/plugins/${dir}/index.js`;

    let xml: string;
    try {
      xml = readFileSync(prefsPath, 'utf-8');
    } catch {
      continue;
    }

    const { fields, defaults } = parsePreferencesXml(xml);

    registry[dir] = {
      name: pluginDirToName(dir),
      plugin: () => loadPlugin(relPath),
      fields,
      ...(Object.keys(defaults).length > 0 ? { defaults } : {}),
    };
  }

  return registry;
}

export const BANK_REGISTRY: Record<string, BankPlugin> = buildRegistry();

export function getBankList(): { key: string; name: string }[] {
  return Object.entries(BANK_REGISTRY)
    .map(([key, plugin]) => ({ key, name: plugin.name }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Finds a bank plugin by key or display name. Tries in order:
 * 1. Exact key match ('tbc-ge')
 * 2. Key prefix match ('tbc' → 'tbc-ge')
 * 3. Display name starts with query ('tbc' → 'TBC (GE)')
 * 4. Display name contains query ('bank georgia' → 'TBC Bank Georgia...')
 * Returns [resolvedKey, plugin] or null.
 */
export function lookupBank(query: string): [string, BankPlugin] | null {
  const q = query.toLowerCase();
  const entries = Object.entries(BANK_REGISTRY);

  // 1. Exact key
  const exact = BANK_REGISTRY[q];
  if (exact) return [q, exact];

  // 2. Key prefix ('tbc' → 'tbc-ge')
  const byPrefix = entries.find(([k]) => k.startsWith(`${q}-`));
  if (byPrefix) return byPrefix;

  // 3. Display name starts with query
  const byNameStart = entries.find(([, p]) => p.name.toLowerCase().startsWith(q));
  if (byNameStart) return byNameStart;

  // 4. Display name contains query
  const byNameContains = entries.find(([, p]) => p.name.toLowerCase().includes(q));
  if (byNameContains) return byNameContains;

  return null;
}
