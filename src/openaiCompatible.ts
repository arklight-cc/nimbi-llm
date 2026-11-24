import { extractJson } from './jsonText.ts';
import type { ResolvedProvider } from './presets.ts';
import { sseData } from './sse.ts';
import { LlmError, type LlmJsonRequest, type LlmProvider, type LlmRequest } from './types.ts';

/** Limit for reading the whole JSON answer (enough for long extraction and merge runs). */
const BODY_TIMEOUT_MS = 180_000;

type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string };

/**
 * A connection that talks OpenAI-compatible Chat Completions.
 * Cloud services' compatible APIs, LM Studio and Ollama all run through this one class.
 */
export class OpenAiCompatibleProvider implements LlmProvider {
  readonly name: string;
  private resolvedModel: string | null = null;
  /** Thinking characters received in the last stream. Non-zero means the first words were delayed. */
  lastThinkingChars = 0;
  /**
   * Usage of the last stream, only when the endpoint sends it (the OpenAI-compatible usage object as is).
   * Many endpoints do not send it, so only measuring tools use this (add stream_options in extraBody to ask for it).
   */
  lastUsage: Record<string, unknown> | null = null;
  /** Whether the thinking setting reaches the endpoint (false for unknown endpoints). */
  readonly thinkingControl: boolean;

  constructor(private readonly p: ResolvedProvider) {
    this.name = p.name;
    this.thinkingControl = p.thinkingControl;
  }

  async *stream(req: LlmRequest): AsyncGenerator<string> {
    this.lastThinkingChars = 0;
    this.lastUsage = null;
    const res = await this.post(req, { stream: true });
    if (!res.body) throw this.err('bad_response', 'the response has no body');
    try {
      for await (const data of sseData(res.body)) {
        if (data === '[DONE]') return;
        let chunk: any;
        try {
          chunk = JSON.parse(data);
        } catch {
          continue; // keep-alive lines, comments, ...
        }
        if (chunk?.error) throw this.err('unavailable', String(chunk.error.message ?? chunk.error));
        if (chunk?.usage && typeof chunk.usage === 'object') this.lastUsage = chunk.usage;
        const choice = chunk?.choices?.[0];
        // Thinking is never spoken. Only its length is counted so delays can be explained
        const thought = choice?.delta?.reasoning ?? choice?.delta?.reasoning_content;
        if (typeof thought === 'string') this.lastThinkingChars += thought.length;
        const text = choice?.delta?.content;
        if (typeof text === 'string' && text.length > 0) yield text;
        if (choice?.finish_reason === 'content_filter') {
          throw this.err('refused', 'the model refused to answer');
        }
      }
    } catch (e) {
      if (req.signal?.aborted) return; // cancelled by a barge-in: a normal ending
      throw e;
    }
  }

  async json<T = unknown>(req: LlmJsonRequest<T>): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      const text = await this.complete(req, attempt > 0 ? lastError : undefined);
      try {
        const value = extractJson(text);
        return req.validate ? req.validate(value) : (value as T);
      } catch (e) {
        lastError = e;
      }
    }
    throw this.err('bad_response', `no valid JSON in two attempts: ${String(lastError)}`);
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const res = await this.fetchWithTimeout(`${this.p.baseUrl}/models`, { method: 'GET' }, signal);
    await this.ensureOk(res);
    const body: any = await res.json().catch(() => null);
    const data = Array.isArray(body?.data) ? body.data : [];
    return data.map((m: any) => String(m?.id ?? '')).filter(Boolean);
  }

  // ---- internals ----

  private async complete(req: LlmJsonRequest<unknown>, retryBecause?: unknown): Promise<string> {
    const mode = this.p.jsonMode;
    const extra: Record<string, unknown> = {};
    const system = [...req.system];
    if (mode === 'schema') {
      extra.response_format = {
        type: 'json_schema',
        json_schema: { name: req.schemaName, strict: true, schema: req.schema },
      };
    } else {
      if (mode === 'object') extra.response_format = { type: 'json_object' };
      system.push({
        stable: true,
        text:
          'Output exactly one JSON object and nothing else: no preface, no explanation, no code fences. ' +
          `Follow this JSON Schema:\n${JSON.stringify(req.schema)}`,
      });
    }
    const messages = [...req.messages];
    if (retryBecause !== undefined) {
      messages.push({
        role: 'user',
        text: `The previous output could not be used (${String(retryBecause)}). Output only the JSON object again.`,
      });
    }
    const res = await this.post({ ...req, system, messages }, { stream: false, ...extra });
    // Some endpoints (OpenRouter) send the headers at once and the body much later, so reading has its own limit
    const raw = await this.readBody(res, BODY_TIMEOUT_MS);
    let body: any = null;
    try {
      body = JSON.parse(raw);
    } catch {
      body = null;
    }
    const choice = body?.choices?.[0];
    if (choice?.finish_reason === 'content_filter') throw this.err('refused', 'the model refused to answer');
    const text = choice?.message?.content;
    if (typeof text !== 'string') {
      // Keep why there is no text (an endpoint error, cut off at the output limit, ...)
      const why = body?.error?.message ?? (choice?.finish_reason ? `finish reason: ${choice.finish_reason}` : body ? 'no choices' : 'not a JSON response');
      throw this.err('bad_response', `the response has no text (${String(why).slice(0, 200)})`);
    }
    return text;
  }

  private async post(req: LlmRequest, extra: Record<string, unknown>): Promise<Response> {
    const model = await this.model(req.signal);
    const messages: ChatMessage[] = [];
    // Stable text first (endpoint caches match on the prefix)
    const sys = [...req.system].sort((a, b) => Number(b.stable) - Number(a.stable));
    if (sys.length > 0) messages.push({ role: 'system', content: sys.map((s) => s.text).join('\n\n') });
    for (const m of req.messages) messages.push({ role: m.role, content: m.text });

    const body = {
      ...this.p.thinkingBody,
      ...this.p.extraBody,
      model,
      messages,
      [this.p.maxTokensParam]: req.maxOutputTokens,
      ...extra,
    };
    const res = await this.fetchWithTimeout(
      `${this.p.baseUrl}/chat/completions`,
      { method: 'POST', body: JSON.stringify(body) },
      req.signal,
    );
    await this.ensureOk(res);
    return res;
  }

  /** With no model name, asks the endpoint: uses the only model, or asks the user to choose. */
  private async model(signal?: AbortSignal): Promise<string> {
    if (this.p.model) return this.p.model;
    if (this.resolvedModel) return this.resolvedModel;
    const models = await this.listModels(signal);
    if (models.length === 1) return (this.resolvedModel = models[0]!);
    if (models.length === 0) {
      throw this.err('config', `${this.p.label} has no models. Load a model or set llm.providers.${this.name}.model`);
    }
    throw this.err('config', `llm.providers.${this.name}.model is not set and there are several models: ${models.join(', ')}`);
  }

  private async fetchWithTimeout(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    if (!this.p.baseUrl) {
      throw this.err('config', `llm.providers.${this.name}.baseUrl is not set`);
    }
    // The limit covers only the wait for the first response bytes (as the setting says), not reading the body.
    // (It once covered the whole request, and outputs longer than 30 s were cut and became "not a JSON response". 2026-11-17)
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), this.p.timeoutMs);
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.p.apiKey) headers.authorization = `Bearer ${this.p.apiKey}`;
    try {
      return await fetch(url, {
        ...init,
        headers,
        signal: signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal,
      });
    } catch (e) {
      if (signal?.aborted) throw e; // the caller cancelled: pass it on
      const hint = this.p.isLocal ? `Is ${this.p.label} running?` : 'Check the endpoint URL and the network.';
      const why = timeout.signal.aborted ? `no response within ${this.p.timeoutMs} ms` : 'cannot connect';
      throw this.err('unavailable', `${why} (${this.p.baseUrl}). ${hint}`);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Reads the body, giving up after ms. */
  private async readBody(res: Response, ms: number): Promise<string> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        void res.body?.cancel().catch(() => {});
        reject(this.err('unavailable', `the response body did not finish within ${Math.round(ms / 1000)} s (${this.p.baseUrl})`));
      }, ms);
    });
    try {
      return await Promise.race([res.text(), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async ensureOk(res: Response): Promise<void> {
    if (res.ok) return;
    const detail = (await res.text().catch(() => '')).slice(0, 300);
    const s = res.status;
    // 403 is not always the key (a spending limit reached, a model not allowed): the detail says which
    if (s === 401) throw this.err('auth', `authentication failed (401). Check the API key. ${detail}`);
    if (s === 429) throw this.err('rate_limited', `rate limited. ${detail}`);
    if (s >= 500 || s === 408) throw this.err('unavailable', `endpoint error (${s}). ${detail}`);
    throw this.err('bad_response', `errored (${s}). ${detail}`);
  }

  private err(kind: LlmError['kind'], message: string): LlmError {
    return new LlmError(kind, message, this.name);
  }
}
