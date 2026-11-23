/**
 * Checks the LLM endpoints.
 *   pnpm llm:check            check every endpoint
 *   pnpm llm:check ollama     check one
 *   pnpm llm:check cloud 5    send 5 times and show how the time to the first words varies
 * For each endpoint: list the models and generate a short reply.
 */
import { existsSync } from 'node:fs';
import { loadConfigFiles, parseSection } from '@arklight/nimbi-kernel';
import { llmConfigSchema, LlmError, LlmRegistry, OpenAiCompatibleProvider } from './index.ts';

if (existsSync('.env')) process.loadEnvFile('.env');

const cfg = parseSection(llmConfigSchema, loadConfigFiles().llm, 'llm');
const reg = new LlmRegistry(cfg);
const only = process.argv[2];
const repeat = Math.max(1, Number(process.argv[3] ?? 1) || 1);
const names = only ? [only] : reg.names();
let failed = 0;

console.log(`dialogue: ${cfg.dialogue || '(not set)'}  extract: ${cfg.extract || '(not set)'}  fallback: ${cfg.fallback || '(none)'}\n`);

for (const name of names) {
  process.stdout.write(`[${name}] `);
  try {
    const p = reg.provider(name);
    const models = await p.listModels();
    console.log(`connected. ${models.length} models${models.length ? `: ${models.slice(0, 8).join(', ')}${models.length > 8 ? ' ...' : ''}` : ''}`);
    const firsts: number[] = [];
    for (let i = 0; i < repeat; i++) {
      const t0 = performance.now();
      let first = 0;
      let text = '';
      for await (const chunk of p.stream({
        system: [{ text: 'Answer in one sentence.', stable: true }],
        messages: [{ role: 'user', text: 'Hi. Say something.' }],
        maxOutputTokens: 200,
      })) {
        if (!first) first = performance.now() - t0;
        text += chunk;
      }
      firsts.push(first);
      if (i === 0) console.log(`  reply: ${text.trim().slice(0, 80) || '(empty)'}`);
      console.log(`  ${repeat > 1 ? `#${i + 1} ` : ''}first text after ${Math.round(first)} ms, total ${Math.round(performance.now() - t0)} ms`);
    }
    if (repeat > 1) {
      const sorted = [...firsts].sort((a, b) => a - b);
      const mid = sorted[Math.floor(sorted.length / 2)]!;
      console.log(`  first text: fastest ${Math.round(sorted[0]!)} ms, median ${Math.round(mid)} ms, slowest ${Math.round(sorted.at(-1)!)} ms (the first includes connection setup)`);
    }
    if (p instanceof OpenAiCompatibleProvider) {
      const mode = cfg.providers[name]?.thinking ?? 'off';
      const sent = p.thinkingControl ? `sent thinking = "${mode}"` : 'thinking not sent: the switch for this endpoint is unknown';
      const got = p.lastThinkingChars > 0 ? `thinking used (${p.lastThinkingChars} characters; delays the first words)` : 'no thinking';
      console.log(`  ${got}  (${sent})`);
    }
  } catch (e) {
    failed++;
    console.log(e instanceof LlmError ? `failed (${e.kind}): ${e.message}` : `failed: ${String(e)}`);
  }
}
process.exit(failed && only ? 1 : 0);
