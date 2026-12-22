import { afterEach, describe, expect, it } from 'vitest';
import { parseSection } from '@arklight/nimbi-kernel';
import { llmConfigSchema, LlmError, LlmRegistry, resolveProvider } from '../src/index.ts';
import { extractJson } from '../src/jsonText.ts';
import { json, sleep, sse, startMock } from './mockServer.ts';

const req = { system: [{ text: 'sys', stable: true }], messages: [{ role: 'user' as const, text: 'hi' }], maxOutputTokens: 50 };
const collect = async (it: AsyncIterable<string>) => { let s = ''; for await (const t of it) s += t; return s; };

let mocks: { close: () => Promise<void> }[] = [];
afterEach(async () => { await Promise.all(mocks.map((m) => m.close())); mocks = []; });
const mock = async (h: Parameters<typeof startMock>[0]) => { const m = await startMock(h); mocks.push(m); return m; };

const parse = (raw: unknown) => parseSection(llmConfigSchema, raw, 'llm');
const registry = (providers: Record<string, unknown>, llm: Record<string, unknown> = {}, env = {}) =>
  new LlmRegistry(parse({ ...llm, providers }), env);

describe('resolving endpoints', () => {
  it('LM Studio and Ollama get their default URLs and need no key', () => {
    const cfg = parse({ providers: { a: { preset: 'lmstudio' }, b: { preset: 'ollama' } } });
    const a = resolveProvider('a', cfg.providers.a!, {});
    const b = resolveProvider('b', cfg.providers.b!, {});
    expect(a.baseUrl).toBe('http://127.0.0.1:1234/v1');
    expect(b.baseUrl).toBe('http://127.0.0.1:11434/v1');
    expect(a.apiKey).toBe('');
    expect(a.isLocal && b.isLocal).toBe(true);
  });

  it('cloud endpoints read the key from the environment and drop the trailing /', () => {
    const cfg = parse({ providers: { c: { baseUrl: 'https://example.com/v1/', apiKeyEnv: 'K' } } });
    const c = resolveProvider('c', cfg.providers.c!, { K: 'secret' });
    expect(c.baseUrl).toBe('https://example.com/v1');
    expect(c.apiKey).toBe('secret');
    expect(c.isLocal).toBe(false);
    expect(c.jsonMode).toBe('prompt');
  });

  it('a role pointing at a missing endpoint fails with a clear config error', () => {
    expect(() => parse({ dialogue: 'nope', providers: {} })).toThrow(/llm\.providers\.nope/);
  });

  it('loads with nothing configured (models can be added later)', () => {
    const cfg = parse(undefined);
    expect(cfg.providers).toEqual({});
    expect(() => new LlmRegistry(cfg).forRole('dialogue')).toThrow(/not set/);
  });
});

describe('a model per job', () => {
  const providers = { q: { preset: 'lmstudio' }, g: { preset: 'ollama' }, h: { preset: 'lmstudio', baseUrl: 'http://127.0.0.1:9/v1' } };
  it('a job with its own model uses it; the others use their group', () => {
    const reg = registry(providers, { dialogue: 'q', extract: 'g', jobs: { judge: 'g', diary: 'h', alone: '' } });
    expect(['talk', 'judge', 'alone', 'memory', 'diary'].map((j) => reg.nameFor(j as 'talk'))).toEqual(['q', 'g', 'q', 'g', 'h']);
    expect(reg.forRole('judge').name).toBe('g');
  });
  it('an unknown job or a missing model is a clear config error', () => {
    expect(() => parse({ providers, jobs: { singing: 'q' } })).toThrow(/no such job/);
    expect(() => parse({ providers, jobs: { talk: 'nope' } })).toThrow(/does not exist/);
  });
  it('a person with their own model uses it; the owner never falls to others', () => {
    const reg = registry(providers, { dialogue: 'q', people: { others: 'g', '123': 'h', '456': '' } });
    expect(['owner', '123', '456', '789', 'others', 'constructor'].map((w) => reg.forPerson(w)?.name ?? null)).toEqual([null, 'h', 'g', 'g', 'g', 'g']);
    expect(registry(providers, { dialogue: 'q', people: { owner: 'g' } }).forPerson('789')).toBeNull();
    expect(() => parse({ providers, people: { owner: 'nope' } })).toThrow(/does not exist/);
  });
  it('a temperature goes into the request, and extraBody still wins', () => {
    const p = resolveProvider('x', parse({ providers: { x: { temperature: 0.6 } } }).providers.x!, {});
    expect(p.extraBody).toEqual({ temperature: 0.6 });
    const q = resolveProvider('y', parse({ providers: { y: { temperature: 0.6, extraBody: { temperature: 0.3 } } } }).providers.y!, {});
    expect(q.extraBody).toEqual({ temperature: 0.3 });
  });
});

describe('streaming replies', () => {
  it('returns fragments in order even when lines arrive split', async () => {
    const m = await mock((r, res) => sse(res, ['hel', 'lo.', ' Next one'], { gapMs: 1 }));
    const p = registry({ x: { baseUrl: m.baseUrl, model: 'm1', apiKeyEnv: 'K' } }, {}, { K: 'abc' }).provider('x');
    expect(await collect(p.stream(req))).toBe('hello. Next one');
    const sent = m.requests[0]!;
    expect(sent.url).toBe('/v1/chat/completions');
    expect(sent.headers.authorization).toBe('Bearer abc');
    expect(sent.body).toMatchObject({ model: 'm1', stream: true, max_tokens: 50 });
    expect(sent.body.messages).toEqual([{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }]);
  });

  it('puts stable system text first and passes model-specific settings through', async () => {
    const m = await mock((r, res) => sse(res, ['ok']));
    const p = registry({ x: { baseUrl: m.baseUrl, model: 'm', maxTokensParam: 'max_completion_tokens', extraBody: { reasoning_effort: 'low' } } }).provider('x');
    await collect(p.stream({ ...req, system: [{ text: 'changes every time', stable: false }, { text: 'fixed', stable: true }] }));
    const b = m.requests[0]!.body;
    expect(b.messages[0].content).toBe('fixed\n\nchanges every time');
    expect(b.max_completion_tokens).toBe(50);
    expect(b.max_tokens).toBeUndefined();
    expect(b.reasoning_effort).toBe('low');
    expect(m.requests[0]!.headers.authorization).toBeUndefined();
  });

  it('ends quietly when cancelled by a barge-in', async () => {
    const m = await mock((r, res) => sse(res, Array(200).fill('a'), { gapMs: 2 }));
    const p = registry({ x: { baseUrl: m.baseUrl, model: 'm' } }).provider('x');
    const ac = new AbortController();
    let got = '';
    for await (const t of p.stream({ ...req, signal: ac.signal })) {
      got += t;
      if (got.length >= 3) ac.abort();
    }
    expect(got.length).toBeGreaterThanOrEqual(3);
    expect(got.length).toBeLessThan(200);
  });

  it('uses the only model when the model name is empty', async () => {
    const m = await mock((r, res) => (r.url.endsWith('/models') ? json(res, 200, { data: [{ id: 'only-one' }] }) : sse(res, ['ok'])));
    const p = registry({ x: { baseUrl: m.baseUrl } }).provider('x');
    await collect(p.stream(req));
    await collect(p.stream(req));
    const chats = m.requests.filter((r) => r.url.endsWith('/chat/completions'));
    expect(chats.map((r) => r.body.model)).toEqual(['only-one', 'only-one']);
    expect(m.requests.filter((r) => r.url.endsWith('/models'))).toHaveLength(1); // not asked again
  });

  it('lists the candidates when the model name is empty and there are several', async () => {
    const m = await mock((r, res) => json(res, 200, { data: [{ id: 'a' }, { id: 'b' }] }));
    const p = registry({ x: { baseUrl: m.baseUrl } }).provider('x');
    await expect(collect(p.stream(req))).rejects.toMatchObject({ kind: 'config', message: expect.stringMatching(/a, b/) });
  });
});

describe('common errors', () => {
  const cases: [number, LlmError['kind']][] = [[401, 'auth'], [429, 'rate_limited'], [503, 'unavailable'], [400, 'bad_response']];
  it.each(cases)('HTTP %i becomes %s', async (status, kind) => {
    const m = await mock((r, res) => json(res, status, { error: { message: 'x' } }));
    const p = registry({ x: { baseUrl: m.baseUrl, model: 'm' } }).provider('x');
    await expect(collect(p.stream(req))).rejects.toMatchObject({ kind, provider: 'x' });
  });
  it('HTTP 403 is not blamed on the key (a spending limit also answers 403)', async () => {
    const m = await mock((r, res) => json(res, 403, { error: { message: 'daily budget exceeded' } }));
    const p = registry({ x: { baseUrl: m.baseUrl, model: 'm' } }).provider('x');
    const e = await collect(p.stream(req)).catch((x: Error) => x);
    expect(e).toMatchObject({ kind: 'bad_response', message: expect.stringMatching(/^errored \(403\).*daily budget exceeded/) });
    expect((e as Error).message).not.toMatch(/API key/);
  });

  it('asks whether a local endpoint that is not running has been started', async () => {
    const p = registry({ lm: { preset: 'lmstudio', baseUrl: 'http://127.0.0.1:9/v1', model: 'm' } }).provider('lm');
    await expect(collect(p.stream(req))).rejects.toMatchObject({ kind: 'unavailable', message: expect.stringMatching(/Is LM Studio running/) });
  });

  it('times out as unavailable when no response arrives', async () => {
    const m = await mock(async () => { await sleep(500); });
    const p = registry({ x: { baseUrl: m.baseUrl, model: 'm', timeoutMs: 60 } }).provider('x');
    await expect(collect(p.stream(req))).rejects.toMatchObject({ kind: 'unavailable', message: expect.stringMatching(/60 ms/) });
  });

  it('a content filter stop becomes refused', async () => {
    const m = await mock((r, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'content_filter' }] })}\n\n`);
    });
    const p = registry({ x: { baseUrl: m.baseUrl, model: 'm' } }).provider('x');
    await expect(collect(p.stream(req))).rejects.toMatchObject({ kind: 'refused' });
  });
});

describe('fallback endpoint', () => {
  it('answers from the fallback when the main endpoint is down', async () => {
    const bad = await mock((r, res) => json(res, 503, {}));
    const good = await mock((r, res) => sse(res, ['spare here']));
    const reg = registry(
      { main: { baseUrl: bad.baseUrl, model: 'm' }, spare: { baseUrl: good.baseUrl, model: 'm' } },
      { dialogue: 'main', fallback: 'spare' },
    );
    expect(await collect(reg.forRole('dialogue').stream(req))).toBe('spare here');
  });

  it('does not switch when the stream breaks after speech started', async () => {
    const flaky = await mock(async (r, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'half' } }] })}\n\n`);
      await sleep(10);
      res.write(`data: ${JSON.stringify({ error: { message: 'boom' } })}\n\n`);
      res.end();
    });
    const good = await mock((r, res) => sse(res, ['spare']));
    const reg = registry(
      { main: { baseUrl: flaky.baseUrl, model: 'm' }, spare: { baseUrl: good.baseUrl, model: 'm' } },
      { dialogue: 'main', fallback: 'spare' },
    );
    let got = '';
    await expect((async () => { for await (const t of reg.forRole('dialogue').stream(req)) got += t; })()).rejects.toMatchObject({ kind: 'unavailable' });
    expect(got).toBe('half');
    expect(good.requests).toHaveLength(0);
  });

  it('does not fall back on config errors (a wrong key, ...)', async () => {
    const bad = await mock((r, res) => json(res, 401, {}));
    const good = await mock((r, res) => sse(res, ['spare']));
    const reg = registry(
      { main: { baseUrl: bad.baseUrl, model: 'm' }, spare: { baseUrl: good.baseUrl, model: 'm' } },
      { dialogue: 'main', fallback: 'spare' },
    );
    await expect(collect(reg.forRole('dialogue').stream(req))).rejects.toMatchObject({ kind: 'auth' });
  });
});

describe('JSON answers', () => {
  const schema = { type: 'object', properties: { op: { type: 'string' } }, required: ['op'], additionalProperties: false };
  const reply = (content: string) => ({ choices: [{ message: { content }, finish_reason: 'stop' }] });

  it('reads to the end when headers arrive at once and the body after the time limit (how OpenRouter answers)', async () => {
    const m = await mock(async (r, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('\n');
      await sleep(150);
      res.end(JSON.stringify(reply('{"op":"add"}')));
    });
    const p = registry({ x: { preset: 'ollama', baseUrl: m.baseUrl, model: 'm', timeoutMs: 60 } }).provider('x');
    expect(await p.json({ ...req, schemaName: 'fact', schema })).toEqual({ op: 'add' });
  });

  it('schema mode passes the schema in response_format', async () => {
    const m = await mock((r, res) => json(res, 200, reply('{"op":"add"}')));
    const p = registry({ x: { preset: 'ollama', baseUrl: m.baseUrl, model: 'm' } }).provider('x');
    expect(await p.json({ ...req, schemaName: 'fact', schema })).toEqual({ op: 'add' });
    expect(m.requests[0]!.body.response_format).toMatchObject({ type: 'json_schema', json_schema: { name: 'fact', schema } });
    expect(m.requests[0]!.body.stream).toBe(false);
  });

  it('prompt mode asks in the instructions and copes with a preface or code fences', async () => {
    const m = await mock((r, res) => json(res, 200, reply('Sure, here it is.\n```json\n{"op":"none"}\n```')));
    const p = registry({ x: { baseUrl: m.baseUrl, model: 'm' } }).provider('x');
    expect(await p.json({ ...req, schemaName: 'fact', schema })).toEqual({ op: 'none' });
    const b = m.requests[0]!.body;
    expect(b.response_format).toBeUndefined();
    expect(b.messages[0].content).toMatch(/JSON Schema/);
  });

  it('retries once with the reason when validation fails', async () => {
    let n = 0;
    const m = await mock((r, res) => json(res, 200, reply(n++ === 0 ? '{"op":"???"}' : '{"op":"add"}')));
    const p = registry({ x: { baseUrl: m.baseUrl, model: 'm' } }).provider('x');
    const validate = (v: any) => { if (v.op !== 'add') throw new Error('bad op'); return v as { op: 'add' }; };
    expect(await p.json({ ...req, schemaName: 'fact', schema, validate })).toEqual({ op: 'add' });
    expect(m.requests).toHaveLength(2);
    expect(m.requests[1]!.body.messages.at(-1).content).toMatch(/bad op/);
  });

  it('two failures give bad_response', async () => {
    const m = await mock((r, res) => json(res, 200, reply('not JSON')));
    const p = registry({ x: { baseUrl: m.baseUrl, model: 'm' } }).provider('x');
    await expect(p.json({ ...req, schemaName: 'fact', schema })).rejects.toMatchObject({ kind: 'bad_response' });
    expect(m.requests).toHaveLength(2);
  });

  it('is not fooled by braces inside strings', () => {
    expect(extractJson('x {"a":"}{","b":{"c":1}} y')).toEqual({ a: '}{', b: { c: 1 } });
  });
});

describe('thinking switch', () => {
  const body = async (provider: Record<string, unknown>) => {
    const m = await mock((r, res) => sse(res, ['ok']));
    const p = registry({ x: { model: 'm', ...provider, baseUrl: m.baseUrl } }).provider('x');
    await collect(p.stream(req));
    return m.requests[0]!.body;
  };

  it('OpenRouter gets thinking switched off by default', () => {
    const cfg = parse({ providers: { o: { baseUrl: 'https://openrouter.ai/api/v1' } } });
    const o = resolveProvider('o', cfg.providers.o!, {});
    expect(o.thinkingBody).toEqual({ reasoning: { enabled: false } });
    expect(o.thinkingControl).toBe(true);
  });

  it('Gemini gets reasoning_effort=none; on adds nothing', () => {
    const g = (thinking: string) =>
      resolveProvider('g', parse({ providers: { g: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', thinking } } }).providers.g!, {});
    expect(g('off').thinkingBody).toEqual({ reasoning_effort: 'none' });
    expect(g('on').thinkingBody).toEqual({});
  });

  it('sends nothing by guess to unknown endpoints (avoids 400 errors)', async () => {
    const b = await body({});
    expect(b.reasoning).toBeUndefined();
    expect(b.reasoning_effort).toBeUndefined();
  });

  it('extraBody wins over thinking', async () => {
    const b = await body({ extraBody: { reasoning: { enabled: true } } });
    expect(b.reasoning).toEqual({ enabled: true });
  });

  it('never yields thinking text, only counts it', async () => {
    const m = await mock((r, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning: 'hmm...' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'ok' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'hey' } }] })}\n\ndata: [DONE]\n\n`);
      res.end();
    });
    const p = registry({ x: { baseUrl: m.baseUrl, model: 'm' } }).provider('x') as any;
    expect(await collect(p.stream(req))).toBe('hey');
    expect(p.lastThinkingChars).toBe(8);
  });
});
