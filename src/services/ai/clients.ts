/**
 * OpenAI SDK client factories for all AI providers (z.ai, Claude, HF, OpenRouter).
 * Claude uses native Messages through the SDK HTTP/SSE primitives; other routes use chat completions.
 * Base URLs and keys are loaded from env — no hardcoded values.
 */

import OpenAI from 'openai';
import { env } from '../../config/env';
import { createClaudeClient } from './claude-client-pool';

const DEFAULT_TIMEOUT_MS = 60_000;

function makeFetchDelegate(): (
  url: string | URL | Request,
  init?: RequestInit,
) => Promise<Response> {
  return async (url, init) => globalThis.fetch(url, init);
}

let _zai: OpenAI | null = null;
let _claude: OpenAI | null = null;
let _hf: OpenAI | null = null;
let _openrouter: OpenAI | null = null;

export function zaiClient(): OpenAI {
  if (!_zai) {
    _zai = new OpenAI({
      apiKey: env.ANTHROPIC_API_KEY,
      baseURL: env.AI_BASE_URL,
      timeout: DEFAULT_TIMEOUT_MS,
      maxRetries: 0,
      fetch: makeFetchDelegate(),
    });
  }
  return _zai;
}

export function claudeClient(): OpenAI {
  if (!_claude) {
    _claude = createClaudeClient({
      tokens: [env.CLAUDE_API_TOKEN, env.CLAUDE_API_TOKEN2, env.CLAUDE_API_TOKEN3],
      transport: env.AI_CLAUDE_TRANSPORT ?? 'native',
      baseURL: env.CLAUDE_BASE_URL,
      timeout: DEFAULT_TIMEOUT_MS,
      fetch: makeFetchDelegate(),
    });
  }
  return _claude;
}

export function hfClient(): OpenAI {
  if (!_hf) {
    _hf = new OpenAI({
      apiKey: env.HF_TOKEN,
      baseURL: env.HF_BASE_URL,
      timeout: DEFAULT_TIMEOUT_MS,
      maxRetries: 0,
      fetch: makeFetchDelegate(),
    });
  }
  return _hf;
}

export function openrouterClient(): OpenAI {
  if (!_openrouter) {
    _openrouter = new OpenAI({
      apiKey: env.OPENROUTER_API_KEY,
      baseURL: env.OPENROUTER_BASE_URL,
      timeout: DEFAULT_TIMEOUT_MS,
      maxRetries: 0,
      fetch: makeFetchDelegate(),
    });
  }
  return _openrouter;
}

/** Reset cached clients (for tests). */
export function resetClients(): void {
  _zai = null;
  _claude = null;
  _hf = null;
  _openrouter = null;
}
