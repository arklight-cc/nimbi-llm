/** The only type the rest of nimbi knows. It does not know which company's model is behind it. */
export interface LlmProvider {
  readonly name: string;
  /** Generates spoken text. Yields text fragments in order. */
  stream(req: LlmRequest): AsyncIterable<string>;
  /** Background extraction. Returns JSON. When validate throws, retries once. */
  json<T = unknown>(req: LlmJsonRequest<T>): Promise<T>;
  /** Model names available at the endpoint (for settings screens and checks). */
  listModels(signal?: AbortSignal): Promise<string[]>;
}

export type LlmMessage = { role: 'user' | 'assistant'; text: string };

export type LlmRequest = {
  /** stable=true marks text that rarely changes. Stable parts go first. */
  system: { text: string; stable: boolean }[];
  messages: LlmMessage[];
  maxOutputTokens: number;
  signal?: AbortSignal;
};

export type LlmJsonRequest<T> = LlmRequest & {
  schemaName: string;
  schema: Record<string, unknown>;
  validate?: (value: unknown) => T;
};

export type LlmErrorKind =
  | 'refused' // the model refused to answer
  | 'rate_limited'
  | 'unavailable' // endpoint down, not running, or timed out
  | 'auth' // API key missing or wrong
  | 'config' // missing settings (no model, ...)
  | 'bad_response'; // unexpected format

export class LlmError extends Error {
  constructor(
    readonly kind: LlmErrorKind,
    message: string,
    readonly provider: string,
  ) {
    super(message);
    this.name = 'LlmError';
  }
}
