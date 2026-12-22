import { parseSection, type ModuleContext, type NimbiModule } from '@arklight/nimbi-kernel';
import { llmConfigSchema } from './config.ts';
import { LlmRegistry } from './registry.ts';

/**
 * Provides the `llm` service (models by role). Connections are made on first use; a role that is not
 * configured is reported here so it shows at startup.
 */
export class LlmModule implements NimbiModule {
  readonly id = 'llm';
  readonly configSection = 'llm';
  readonly provides = ['llm'];

  async start(ctx: ModuleContext): Promise<void> {
    const cfg = parseSection(llmConfigSchema, ctx.config, 'llm');
    const reg = new LlmRegistry(cfg);
    for (const role of ['dialogue', 'extract'] as const) {
      try {
        ctx.log.info(`${role} model: ${reg.forRole(role).name}`);
      } catch (e) {
        ctx.log.warn(`no ${role} model: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    const own = Object.entries(cfg.jobs).filter(([, name]) => name);
    if (own.length) ctx.log.info(`models by job: ${own.map(([job, name]) => `${job} ${name}`).join(', ')}`);
    // the ids are not written to the log, only how many
    const people = Object.entries(cfg.people).filter(([, name]) => name);
    const named = people.filter(([who]) => who === 'owner' || who === 'others').map(([who, name]) => `${who} ${name}`);
    const byId = people.length - named.length;
    if (people.length) ctx.log.info(`models by person: ${[...named, ...(byId ? [`${byId} by id`] : [])].join(', ')}`);
    ctx.services.provide('llm', reg);
  }

  async stop(): Promise<void> {}
}
