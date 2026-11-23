import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export type Recorded = { method: string; url: string; headers: IncomingMessage['headers']; body: any };
type Handler = (req: Recorded, res: ServerResponse) => void | Promise<void>;

/** A small server pretending to be an OpenAI-compatible API. */
export async function startMock(handler: Handler) {
  const requests: Recorded[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const rec: Recorded = {
      method: req.method ?? '',
      url: req.url ?? '',
      headers: req.headers,
      body: raw ? JSON.parse(raw) : undefined,
    };
    requests.push(rec);
    await handler(rec, res);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

export const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Sends the fragments, deliberately splitting lines. */
export async function sse(res: ServerResponse, pieces: string[], opts: { gapMs?: number; done?: boolean } = {}) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const lines = pieces.map((t) => `data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`);
  if (opts.done !== false) lines.push('data: [DONE]\n\n');
  const all = lines.join('');
  for (let i = 0; i < all.length; i += 7) {
    if (res.destroyed) return;
    res.write(all.slice(i, i + 7));
    await sleep(opts.gapMs ?? 0);
  }
  res.end();
}
