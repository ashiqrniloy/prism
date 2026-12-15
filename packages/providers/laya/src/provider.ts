/**
 * Laya provider: a decision model behind the standard ModelProvider seam.
 */
import type { ModelProvider } from "@arnilo/prism";
import { createSystemOneDecisionProvider, type SecretSource } from "@arnilo/prism/provider-kit";
import { LAYA_DEFAULT_BASE_URL, layaModels } from "./models.js";

export interface LayaProviderOptions {
  readonly id?: string;
  readonly baseUrl?: string;
  /** Endpoint path; defaults to `/v1/systemone`. Must start with `/`. */
  readonly path?: string;
  readonly apiKey?: SecretSource;
  readonly fetch?: typeof fetch;
  /** Retries inside the shared System One client after the first attempt: decisions default 2, model turns default 0 (the kernel retry policy owns them). */
  readonly maxRetries?: number;
  readonly warn?: (message: string) => void;
}

export function createLayaProvider(options: LayaProviderOptions = {}): ModelProvider {
  return createSystemOneDecisionProvider({
    id: options.id ?? "laya",
    label: "Laya",
    baseUrl: options.baseUrl ?? LAYA_DEFAULT_BASE_URL,
    path: options.path,
    models: layaModels,
    apiKey: options.apiKey,
    fetch: options.fetch,
    maxRetries: options.maxRetries,
    warn: options.warn,
  });
}
