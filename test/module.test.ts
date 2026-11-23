import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kernel } from '@arklight/nimbi-kernel';
import { describe, expect, it } from 'vitest';
import { LlmModule } from '../src/index.ts';

const kernel = (config: Record<string, unknown>) => new Kernel({ config, dataRoot: mkdtempSync(join(tmpdir(), 'mod-')) });
const warned = (k: Kernel, text: string) => k.logs.recent().some((r) => r.level === 'warn' && r.msg.includes(text));

describe('the llm module', () => {
  it('provides `llm` and reports roles that are not configured', async () => {
    const k = kernel({}).add(new LlmModule());
    await k.start();
    expect(k.services.has('llm')).toBe(true);
    expect(warned(k, 'no dialogue model')).toBe(true);
    expect(() => k.services.get('llm').forRole('dialogue')).toThrow('llm.dialogue is not set');
    await k.stop();
  });
});
