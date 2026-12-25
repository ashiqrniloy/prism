import { OpenAIHostConfigError } from "./errors.js";

/** Defaults. The host sets each (`limits`); its value is the cap. */
export const OPENAI_LIMITS = {
  /** Requests that hold a slot at once: each run, body reading and cleanup included, and each read or delete of a stored response; past it 429. */
  maxConcurrentRuns: 32,
  /** Bytes of one request body, inline images included. */
  maxRequestBytes: 4 * 1024 * 1024,
  /** Stored conversations open at once, for all callers. At the limit the least recently used idle one is closed; it stays stored. */
  maxOpenSessions: 256,
  /** Stored conversations one caller may have open at once. */
  maxSessionsPerPrincipal: 32,
  /** How long an idle stored conversation stays open. */
  idleSessionMs: 900_000,
  /** Messages in one request. Each is written to the session as one entry. */
  maxMessages: 512,
  /** Wall-clock length of one request, from its admission; past it the run is aborted. */
  runTimeoutMs: 600_000,
  /** Idle milliseconds before a streamed response sends a keep-alive comment. Below the 10 s after which `Bun.serve` drops an idle connection. */
  keepAliveMs: 5_000,
} as const;

export type OpenAILimitName = keyof typeof OPENAI_LIMITS;
export type OpenAILimitOptions = { readonly [K in OpenAILimitName]?: number };
export type ResolvedOpenAILimits = { readonly [K in OpenAILimitName]: number };

export function resolveOpenAILimits(options: OpenAILimitOptions = {}): ResolvedOpenAILimits {
  const resolved = {} as Record<OpenAILimitName, number>;
  for (const name of Object.keys(OPENAI_LIMITS) as OpenAILimitName[]) {
    const value = options[name] ?? OPENAI_LIMITS[name];
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new OpenAIHostConfigError("ERR_PRISM_OPENAI_CONFIG", `limits.${name} must be a positive safe integer`);
    }
    resolved[name] = value;
  }
  return resolved;
}
