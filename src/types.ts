import type { LlmErrorKind } from '@arklight/nimbi-kernel';

/** The shapes come from the kernel (its `llm` service), so the character does not import this package. */
export type { LlmErrorKind, LlmJsonRequest, LlmMessage, LlmProvider, LlmRequest } from '@arklight/nimbi-kernel';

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
