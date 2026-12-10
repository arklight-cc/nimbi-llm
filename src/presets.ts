import type { LlmProviderConfig } from './config.ts';

type Preset = { baseUrl: string; jsonMode: 'schema' | 'object' | 'prompt'; label: string };

export const PRESETS: Record<LlmProviderConfig['preset'], Preset> = {
  lmstudio: { baseUrl: 'http://127.0.0.1:1234/v1', jsonMode: 'schema', label: 'LM Studio' },
  ollama: { baseUrl: 'http://127.0.0.1:11434/v1', jsonMode: 'schema', label: 'Ollama' },
  // The endpoint is unknown, so default to the method every model can follow
  custom: { baseUrl: '', jsonMode: 'prompt', label: 'OpenAI-compatible' },
};

export type ResolvedProvider = {
  name: string;
  label: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  jsonMode: 'schema' | 'object' | 'prompt';
  maxTokensParam: 'max_tokens' | 'max_completion_tokens';
  extraBody: Record<string, unknown>;
  /** Values added to the body to switch thinking. Empty when the endpoint is unknown. */
  thinkingBody: Record<string, unknown>;
  /** Whether the thinking setting can be passed to this endpoint. */
  thinkingControl: boolean;
  timeoutMs: number;
  isLocal: boolean;
};

export function resolveProvider(
  name: string,
  cfg: LlmProviderConfig,
  env: Record<string, string | undefined>,
): ResolvedProvider {
  const preset = PRESETS[cfg.preset];
  const baseUrl = (cfg.baseUrl || preset.baseUrl).replace(/\/+$/, '');
  return {
    name,
    label: preset.label,
    baseUrl,
    apiKey: cfg.apiKeyEnv ? (env[cfg.apiKeyEnv] ?? '') : '',
    model: cfg.model,
    jsonMode: cfg.jsonMode ?? preset.jsonMode,
    maxTokensParam: cfg.maxTokensParam,
    extraBody: cfg.temperature === undefined ? cfg.extraBody : { temperature: cfg.temperature, ...cfg.extraBody },
    ...thinkingParams(baseUrl, cfg.thinking),
    timeoutMs: cfg.timeoutMs,
    isLocal: /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/.test(baseUrl),
  };
}

/**
 * The OpenAI-compatible API has no standard thinking switch; each endpoint differs.
 * Guessing can fail with 400 on unknown endpoints, so values are sent only where known.
 */
export function thinkingParams(
  baseUrl: string,
  thinking: LlmProviderConfig['thinking'],
): { thinkingBody: Record<string, unknown>; thinkingControl: boolean } {
  let host = '';
  try {
    host = new URL(baseUrl).hostname;
  } catch {
    // baseUrl not set. Connecting fails later with a clear message
  }
  if (thinking === 'model') return { thinkingBody: {}, thinkingControl: true };
  if (host === 'openrouter.ai') {
    // OpenRouter's common switch. Ignored by models without thinking
    return { thinkingBody: { reasoning: { enabled: thinking === 'on' } }, thinkingControl: true };
  }
  if (host === 'generativelanguage.googleapis.com') {
    // Gemini's OpenAI-compatible API
    return { thinkingBody: thinking === 'off' ? { reasoning_effort: 'none' } : {}, thinkingControl: true };
  }
  return { thinkingBody: {}, thinkingControl: false };
}
