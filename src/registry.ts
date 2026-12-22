import { LLM_JOBS, type LlmJob, type LlmRole, type LlmService } from '@arklight/nimbi-kernel';
import type { LlmConfig } from './config.ts';
import { OpenAiCompatibleProvider } from './openaiCompatible.ts';
import { resolveProvider } from './presets.ts';
import { LlmError, type LlmJsonRequest, type LlmProvider, type LlmRequest } from './types.ts';

export type { LlmRole } from '@arklight/nimbi-kernel';

/** When the main endpoint fails, retries once on the fallback. */
export function withFallback(primary: LlmProvider, fallback: LlmProvider): LlmProvider {
  const retryable = (e: unknown) =>
    e instanceof LlmError && (e.kind === 'unavailable' || e.kind === 'rate_limited' || e.kind === 'refused');
  return {
    name: `${primary.name}→${fallback.name}`,
    async *stream(req: LlmRequest) {
      let started = false;
      try {
        for await (const t of primary.stream(req)) {
          started = true;
          yield t;
        }
      } catch (e) {
        // Never switch after speech has started (a sentence from another model would follow mid-way)
        if (started || !retryable(e) || req.signal?.aborted) throw e;
        yield* fallback.stream(req);
      }
    },
    async json<T>(req: LlmJsonRequest<T>) {
      try {
        return await primary.json(req);
      } catch (e) {
        if (!retryable(e) || req.signal?.aborted) throw e;
        return fallback.json(req);
      }
    },
    listModels: (signal) => primary.listModels(signal),
  };
}

/** Builds named connections from the config. */
export class LlmRegistry implements LlmService {
  private readonly cache = new Map<string, LlmProvider>();

  constructor(
    private readonly cfg: LlmConfig,
    private readonly env: Record<string, string | undefined> = process.env,
  ) {}

  names(): string[] {
    return Object.keys(this.cfg.providers);
  }

  provider(name: string): LlmProvider {
    const hit = this.cache.get(name);
    if (hit) return hit;
    const pc = this.cfg.providers[name];
    if (!pc) throw new LlmError('config', `llm.providers.${name} does not exist`, name);
    const made = new OpenAiCompatibleProvider(resolveProvider(name, pc, this.env));
    this.cache.set(name, made);
    return made;
  }

  /** The connection name for a role: a job's own, else its group's (dialogue or extract). Empty: none. */
  nameFor(role: LlmRole): string {
    if (role === 'dialogue' || role === 'extract') return this.cfg[role];
    return this.cfg.jobs[role] || this.cfg[LLM_JOBS[role as LlmJob]];
  }

  /** The connection assigned to a role or job, with the fallback layered on when set. */
  forRole(role: LlmRole): LlmProvider {
    const name = this.nameFor(role);
    if (!name) throw new LlmError('config', `llm.${role} is not set`, role);
    return this.withSpare(name);
  }

  /** The connection for replies to one person (their own, else others' unless the owner), or null when none is set. */
  forPerson(who: string): LlmProvider | null {
    const p = this.cfg.people;
    const name = (Object.hasOwn(p, who) ? p[who] : '') || (who === 'owner' ? '' : p.others);
    return name ? this.withSpare(name) : null;
  }

  private withSpare(name: string): LlmProvider {
    const primary = this.provider(name);
    const fb = this.cfg.fallback;
    return fb && fb !== name ? withFallback(primary, this.provider(fb)) : primary;
  }
}
