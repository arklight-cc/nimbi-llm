import type { ModuleCatalog } from '@arklight/nimbi-kernel';
import { LlmModule } from './module.ts';

export * from './config.ts';
export * from './types.ts';
export * from './presets.ts';
export * from './registry.ts';
export { OpenAiCompatibleProvider } from './openaiCompatible.ts';
export * from './module.ts';

/** The modules this package offers to `nimbi run` (the kernel's [kernel] packages). */
export const nimbiModules: ModuleCatalog = {
  'llm': () => new LlmModule(),
};
