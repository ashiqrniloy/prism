/**
 * `@arnilo/prism-hosts/openai`: serves one Prism `Agent` to clients of the OpenAI API (Chat Completions,
 * Responses and models). Importing it opens no socket, starts no timer and loads no OpenAI SDK.
 */
export { OpenAIHostConfigError, type OpenAIHostConfigErrorCode } from "./errors.js";
export {
  type CreateOpenAIHandlerOptions,
  createOpenAIHandler,
  type OpenAIAuthorization,
  type OpenAIAuthorizeInput,
  type OpenAIHandler,
} from "./handler.js";
export { OPENAI_LIMITS, type OpenAILimitName, type OpenAILimitOptions } from "./limits.js";
