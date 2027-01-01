// Shared cache-layer types.

/** Raised when generation counters cannot be read — the request must fall
 *  back to the authorized database path (BYPASS), never fail. */
export class GenerationUnavailableError extends Error {
  constructor(cause: unknown) {
    super('cache generations unavailable');
    this.name = 'GenerationUnavailableError';
    this.cause = cause;
  }
}

/** A registered GET route resolves to exactly one of these. */
export type RouteCacheClass =
  | { kind: 'cached'; ns: string; ttlSec: number; domains: string[] }
  | { kind: 'excluded'; reason: string };
