import { LLM_JOBS, type LlmJob, z } from '@arklight/nimbi-kernel';

/** One endpoint (a cloud service, LM Studio, Ollama, ...). */
export const llmProviderSchema = z.object({
  /** lmstudio and ollama fill in their default URL. custom needs baseUrl. */
  preset: z.enum(['lmstudio', 'ollama', 'custom']).default('custom'),
  /** e.g. https://api.openai.com/v1 . Also overrides a preset's default. */
  baseUrl: z.string().default(''),
  /** Name of the environment variable that holds the API key. Not needed for local endpoints. */
  apiKeyEnv: z.string().default(''),
  /** May be empty: when the endpoint has exactly one model, it is used. */
  model: z.string().default(''),
  /** How to get JSON. Defaults to the preset's choice. */
  jsonMode: z.enum(['schema', 'object', 'prompt']).optional(),
  maxTokensParam: z.enum(['max_tokens', 'max_completion_tokens']).default('max_tokens'),
  /**
   * Thinking (reasoning) mode. Off by default because it delays the first words of a reply.
   * off/on are sent only to endpoints whose switch is known (OpenRouter, Gemini).
   * model sends nothing and leaves it to the model's default.
   */
  thinking: z.enum(['off', 'on', 'model']).default('off'),
  /** How varied the replies are (sent as temperature). Not set: the endpoint's default. */
  temperature: z.number().min(0).max(2).optional(),
  /** Added to the request body as is (model-specific settings). Wins over thinking and temperature. */
  extraBody: z.record(z.unknown()).default({}),
  /** How long to wait for the first response bytes. */
  timeoutMs: z.number().int().positive().default(30_000),
});
export type LlmProviderConfig = z.infer<typeof llmProviderSchema>;

/** The [llm] section: named endpoints and which one each role uses. */
export const llmConfigSchema = z
  .object({
    /** Endpoint for spoken replies. */
    dialogue: z.string().default(''),
    /** Endpoint for background work (extraction, summaries). */
    extract: z.string().default(''),
    /** Tried once when the main endpoint is down. */
    fallback: z.string().default(''),
    /**
     * A model for one job (talk, text, initiative, judge, alone, dream under dialogue; memory, diary under
     * extract). A job not listed, or listed empty, uses its group's (dialogue or extract).
     */
    jobs: z.record(z.string()).default({}),
    /**
     * A model for replies to one person: owner, others (everyone else), or a person's id. It wins over the job's.
     * Someone not listed uses others, and without that the job's.
     */
    people: z.record(z.string()).default({}),
    providers: z.record(llmProviderSchema).default({}),
  })
  .superRefine((v, ctx) => {
    for (const role of ['dialogue', 'extract', 'fallback'] as const) {
      const name = v[role];
      if (name && !(name in v.providers)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [role],
          message: `llm.${role} = "${name}" but llm.providers.${name} does not exist`,
        });
      }
    }
    for (const [job, name] of Object.entries(v.jobs)) {
      if (!(job in LLM_JOBS)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['jobs', job], message: `llm.jobs.${job}: no such job (${Object.keys(LLM_JOBS).join(', ')})` });
      } else if (name && !(name in v.providers)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['jobs', job], message: `llm.jobs.${job} = "${name}" but llm.providers.${name} does not exist` });
      }
    }
    for (const [who, name] of Object.entries(v.people)) {
      if (name && !(name in v.providers)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['people', who], message: `llm.people.${who} = "${name}" but llm.providers.${name} does not exist` });
      }
    }
  });
export type { LlmJob };
export type LlmConfig = z.infer<typeof llmConfigSchema>;
