/**
 * `@arnilo/prism-hosts/kit`: the shared parts of a Prism protocol host. Every first-party host library
 * (remote, devtools, MCP server, AG-UI, A2A) builds on these, and a custom host can too. Importing the kit
 * opens no socket, starts no timer and loads no protocol SDK.
 */
export { bearerMatches, type ResolveTokenRefOptions, resolveTokenRef, TokenRefError, type TokenRefErrorReason } from "./auth.js";
export { BodyReadError, type BodyReadErrorReason, type BoundedBodySource, readBoundedBody } from "./body.js";
export {
  defineHostConfig,
  type HostConfigDefinition,
  type HostConfigDefinitionOptions,
  type HostConfigSchema,
  type HostConfigSecretRefResolver,
  type HostConfigSecrets,
  type LoadedHostConfig,
  type LoadHostConfigOptions,
  loadHostConfig,
  writeHostConfigSchema,
} from "./config.js";
export {
  type ElicitForm,
  type ElicitOptions,
  type ElicitRequest,
  type ElicitResponse,
  type ElicitResult,
  elicitForm,
  elicitWith,
} from "./elicit.js";
export {
  CALLER_ERROR_CODES,
  HostConfigError,
  type HostConfigIssue,
  type HostErrorBody,
  type HostErrorOptions,
  hostErrorBody,
  INTERNAL_ERROR_MESSAGE,
} from "./errors.js";
export { type HostOriginGate, type HostOriginGateOptions, type HostOriginRefusal, hostOriginGate } from "./gate.js";
export {
  createHostLifecycle,
  type HostLifecycle,
  type HostLifecycleDrainResult,
  type HostLifecycleOptions,
  type HostLifecycleReadyStatus,
} from "./lifecycle.js";
export {
  type DecisionAnswerOptions,
  decisionForAnswer,
  heldByLabel,
  type PendingRequest,
  type PendingRequestOptions,
  type PendingSuspension,
  pendingFromRunSuspended,
  pendingFromSuspension,
  requestForPending,
  validDecisionAnswer,
} from "./pending.js";
export { principalKeyOf } from "./principal.js";
export {
  createSessionRegistry,
  type RegistryCloseReason,
  RegistryError,
  type RegistryErrorReason,
  type RegistryHold,
  type SessionRegistry,
  type SessionRegistryOptions,
} from "./registry.js";
export { createHostSessionMap, type HostSessionMap } from "./session-map.js";
export {
  createSseWriter,
  DEFAULT_SSE_HIGH_WATER_MARK,
  DEFAULT_SSE_KEEP_ALIVE_MS,
  DEFAULT_SSE_MAX_STALLED_MS,
  encodeSseFrame,
  parseSseStream,
  SSE_HEADERS,
  type SseFrame,
  SseFrameTooLargeError,
  type SsePullOptions,
  type SsePushOptions,
  type SseWriter,
} from "./sse.js";
export { clipUtf8 } from "./text.js";
