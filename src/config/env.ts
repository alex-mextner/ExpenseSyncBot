/**
 * Environment variables configuration
 */

import type { Role } from '../services/ai/model-presets';
import { DEFAULT_PROVIDER_IDS, PROVIDER_IDS, type ProviderId } from '../services/ai/provider-ids';
import {
  parseRoleChain,
  parseRoutingMode,
  parseRoutingUserIds,
  type RoleChainEntry,
  type RoutingMode,
} from '../services/ai/role-routing';
import { parseToolSchemaMode, type ToolSchemaMode } from '../services/ai/tool-schema-mode';
import { parseUserIdList } from '../services/ai/user-id-list';
import { createLogger } from '../utils/logger';

const logger = createLogger('env');

/** Default order of the smart chain: Claude → z.ai → HF. Overridden by AI_SMART_CHAIN. */
export const DEFAULT_SMART_CHAIN: ProviderId[] = [...DEFAULT_PROVIDER_IDS];
/** Default order of the fast chain: Claude → z.ai → HF. Overridden by AI_FAST_CHAIN. */
export const DEFAULT_FAST_CHAIN: ProviderId[] = [...DEFAULT_PROVIDER_IDS];

/**
 * A chain order together with where it came from. The source is carried rather than inferred,
 * because the two cases warrant different noise: a provider the operator named and did not
 * configure deserves a warning, while one that is merely absent from the default order is the
 * documented minimal deployment.
 */
export interface ChainOrder {
  readonly order: ProviderId[];
  readonly fromEnv: boolean;
  /** Where to fall back when nothing in `order` turns out to be configured. */
  readonly fallback: ProviderId[];
}

function parseChain(name: string, fallback: ProviderId[]): ChainOrder {
  const raw = process.env[name];
  if (!raw) return { order: fallback, fromEnv: false, fallback };
  const parsed: ProviderId[] = [];
  for (const part of raw.split(',')) {
    const id = part.trim();
    if (!id) continue;
    const known = PROVIDER_IDS.find((candidate): candidate is ProviderId => candidate === id);
    if (!known) {
      logger.warn(
        { name, id, known: PROVIDER_IDS },
        'Unknown provider in chain order — ignoring it',
      );
      continue;
    }
    if (!parsed.includes(known)) parsed.push(known);
  }
  if (parsed.length === 0) {
    logger.warn(
      { name, raw, fallback },
      'Chain order named no known provider — using the default order',
    );
    return { order: fallback, fromEnv: false, fallback };
  }
  return { order: parsed, fromEnv: true, fallback };
}

/** Parses one role chain, logging every dropped entry. */
function parseRoleChainEnv(name: string): RoleChainEntry[] {
  const { entries, problems } = parseRoleChain(process.env[name]);
  for (const problem of problems)
    logger.warn({ name, problem }, 'Bad role chain entry — dropping it');
  return entries;
}

interface EnvConfig {
  BOT_TOKEN: string;
  BOT_USERNAME: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  GOOGLE_REDIRECT_URI: string;
  GOOGLE_LEGACY_CLIENT_ID: string;
  GOOGLE_LEGACY_CLIENT_SECRET: string;
  OAUTH_SERVER_PORT: number;
  DATABASE_PATH: string;
  ENCRYPTION_KEY: string; // empty string when not set — encryption features deactivate gracefully

  // z.ai provider (kept ANTHROPIC_API_KEY name — it's the z.ai key); fallback after Claude
  ANTHROPIC_API_KEY: string;
  AI_BASE_URL: string;
  AI_MODEL: string;
  AI_FAST_MODEL: string;

  // Provider order of the text chains (AI_SMART_CHAIN / AI_FAST_CHAIN: comma-separated provider ids).
  AI_SMART_CHAIN: ChainOrder;
  AI_FAST_CHAIN: ChainOrder;

  // Anthropic Claude (OpenAI-compat endpoint; optional key — primary in smart/fast/OCR).
  // Without either key every Claude slot is skipped and OCR runs on HF vision alone.
  CLAUDE_API_TOKEN: string;
  CLAUDE_API_TOKEN2: string;
  CLAUDE_BASE_URL: string;
  AI_CLAUDE_TRANSPORT?: 'native' | 'openai';
  CLAUDE_MODEL: string;
  CLAUDE_FAST_MODEL: string;
  CLAUDE_VISION_MODEL: string;

  // HuggingFace Router (fallback + vision)
  HF_TOKEN: string;
  HF_BASE_URL: string;
  HF_MODEL: string;
  HF_FAST_MODEL: string;
  HF_VISION_MODEL: string;

  // Role routing (stage B3). `legacy` (default) keeps AI_SMART_CHAIN / AI_FAST_CHAIN for everything;
  // `roles` runs agent rounds on the per-role chains, for the AI_ROUTING_USER_IDS canary if set.
  AI_ROUTING: RoutingMode;
  AI_ROUTING_USER_IDS: number[] | undefined;
  AI_ROLE_CHAINS: Record<Role, RoleChainEntry[]>;

  // Hybrid tool catalog (#203 step B). `full` (default) sends every tool schema each request;
  // `hybrid` sends a core + an index, `lazy` only the calculator + an index. The USER_IDS canary
  // limits a non-full mode to those Telegram user ids.
  AI_TOOL_SCHEMA_MODE: ToolSchemaMode;
  AI_TOOL_SCHEMA_USER_IDS: number[] | undefined;

  // OpenRouter (optional; named in a chain order to be used, skipped without key and model).
  // One key fronts DeepSeek / GLM / Claude; the model id is the OpenRouter one, e.g. `deepseek/deepseek-v4.1-flash-1017`.
  OPENROUTER_API_KEY: string;
  OPENROUTER_BASE_URL: string;
  OPENROUTER_MODEL: string;
  OPENROUTER_FAST_MODEL: string;

  GITHUB_TOKEN: string;
  BOT_ADMIN_CHAT_ID: number | null;
  LARGE_TX_THRESHOLD_EUR: number;
  AI_DEBUG_LOGS: boolean;
  AUTO_ADVICE_ENABLED: boolean;
  NODE_ENV: 'development' | 'production';
  MINIAPP_URL: string | undefined;
  MINIAPP_SHORTNAME: string | undefined;
}

function getEnvVariable(name: string, required = true): string {
  const value = process.env[name];

  if (!value && required) {
    throw new Error(`Missing required environment variable: ${name}`);
  }

  return value || '';
}

function claudeTransport(): 'native' | 'openai' {
  const value = getEnvVariable('AI_CLAUDE_TRANSPORT', false) || 'native';
  if (value !== 'native' && value !== 'openai')
    throw new Error('AI_CLAUDE_TRANSPORT must be native or openai');
  return value;
}

/** A deliberately limited stage never needs production provider credentials. */
function limitedStageEnabled(): boolean {
  if (process.env['RIG_STAGE_LIMITED'] !== 'true') return false;
  const username = process.env['BOT_USERNAME'] ?? '';
  if (
    !/^[a-z][a-z0-9_]{4,31}$/i.test(username) ||
    !/bot$/i.test(username) ||
    !/stage|stg|test/i.test(username)
  ) {
    throw new Error('RIG_STAGE_LIMITED requires a dedicated stage bot username');
  }
  return true;
}

function validateEnv(): EnvConfig {
  const requiredExternal = !limitedStageEnabled();
  return {
    BOT_TOKEN: getEnvVariable('BOT_TOKEN'),
    BOT_USERNAME: getEnvVariable('BOT_USERNAME', false) || 'ExpenseSyncBot',
    GOOGLE_CLIENT_ID: getEnvVariable('GOOGLE_CLIENT_ID', requiredExternal),
    GOOGLE_CLIENT_SECRET: getEnvVariable('GOOGLE_CLIENT_SECRET', requiredExternal),
    GOOGLE_REDIRECT_URI: getEnvVariable('GOOGLE_REDIRECT_URI', requiredExternal),
    GOOGLE_LEGACY_CLIENT_ID: getEnvVariable('GOOGLE_LEGACY_CLIENT_ID', false),
    GOOGLE_LEGACY_CLIENT_SECRET: getEnvVariable('GOOGLE_LEGACY_CLIENT_SECRET', false),
    OAUTH_SERVER_PORT: parseInt(getEnvVariable('OAUTH_SERVER_PORT', false) || '3000', 10),
    DATABASE_PATH: getEnvVariable('DATABASE_PATH', false) || './data/expenses.db',
    ENCRYPTION_KEY: getEnvVariable('ENCRYPTION_KEY', false),

    ANTHROPIC_API_KEY: getEnvVariable('ANTHROPIC_API_KEY', requiredExternal),
    AI_BASE_URL: getEnvVariable('AI_BASE_URL', requiredExternal),
    AI_MODEL: getEnvVariable('AI_MODEL', requiredExternal),
    AI_FAST_MODEL: getEnvVariable('AI_FAST_MODEL', requiredExternal),

    AI_SMART_CHAIN: parseChain('AI_SMART_CHAIN', DEFAULT_SMART_CHAIN),
    AI_FAST_CHAIN: parseChain('AI_FAST_CHAIN', DEFAULT_FAST_CHAIN),

    AI_CLAUDE_TRANSPORT: claudeTransport(),
    CLAUDE_API_TOKEN: getEnvVariable('CLAUDE_API_TOKEN', false),
    CLAUDE_API_TOKEN2: getEnvVariable('CLAUDE_API_TOKEN2', false),
    CLAUDE_BASE_URL: getEnvVariable('CLAUDE_BASE_URL', false) || 'https://api.anthropic.com/v1/',
    CLAUDE_MODEL: getEnvVariable('CLAUDE_MODEL', false) || 'claude-sonnet-5-5',
    CLAUDE_FAST_MODEL: getEnvVariable('CLAUDE_FAST_MODEL', false) || 'claude-haiku-5-5',
    // Sonnet, not Haiku: on degraded receipt photos Haiku returned a wrong yet sum-verified receipt.
    CLAUDE_VISION_MODEL: getEnvVariable('CLAUDE_VISION_MODEL', false) || 'claude-sonnet-5-5',

    HF_TOKEN: getEnvVariable('HF_TOKEN', requiredExternal),
    HF_BASE_URL: getEnvVariable('HF_BASE_URL', requiredExternal),
    HF_MODEL: getEnvVariable('HF_MODEL', requiredExternal),
    HF_FAST_MODEL: getEnvVariable('HF_FAST_MODEL', requiredExternal),
    HF_VISION_MODEL: getEnvVariable('HF_VISION_MODEL', requiredExternal),

    AI_ROUTING: parseRoutingMode(process.env['AI_ROUTING']),
    AI_ROUTING_USER_IDS: parseRoutingUserIds(process.env['AI_ROUTING_USER_IDS']),
    AI_TOOL_SCHEMA_MODE: parseToolSchemaMode(process.env['AI_TOOL_SCHEMA_MODE']),
    AI_TOOL_SCHEMA_USER_IDS: parseUserIdList(
      'AI_TOOL_SCHEMA_USER_IDS',
      process.env['AI_TOOL_SCHEMA_USER_IDS'],
    ),
    AI_ROLE_CHAINS: {
      planner: parseRoleChainEnv('AI_PLANNER_CHAIN'),
      executor: parseRoleChainEnv('AI_EXECUTOR_CHAIN'),
      repair: parseRoleChainEnv('AI_REPAIR_CHAIN'),
    },

    OPENROUTER_API_KEY: getEnvVariable('OPENROUTER_API_KEY', false),
    OPENROUTER_BASE_URL:
      getEnvVariable('OPENROUTER_BASE_URL', false) || 'https://openrouter.ai/api/v1',
    OPENROUTER_MODEL: getEnvVariable('OPENROUTER_MODEL', false),
    OPENROUTER_FAST_MODEL: getEnvVariable('OPENROUTER_FAST_MODEL', false),

    GITHUB_TOKEN: getEnvVariable('GITHUB_TOKEN', false),
    BOT_ADMIN_CHAT_ID: process.env['BOT_ADMIN_CHAT_ID']
      ? parseInt(process.env['BOT_ADMIN_CHAT_ID'], 10)
      : null,
    LARGE_TX_THRESHOLD_EUR: parseInt(process.env['LARGE_TX_THRESHOLD_EUR'] || '100', 10),
    AI_DEBUG_LOGS: process.env['AI_DEBUG_LOGS'] === 'true',
    AUTO_ADVICE_ENABLED: process.env['AUTO_ADVICE_ENABLED'] === 'true',
    NODE_ENV: (process.env.NODE_ENV as 'development' | 'production') || 'development',
    MINIAPP_URL: getEnvVariable('MINIAPP_URL', false) || undefined,
    MINIAPP_SHORTNAME: getEnvVariable('MINIAPP_SHORTNAME', false) || undefined,
  };
}

export const env = validateEnv();
