import { assertKnownOptions, readSecretDetectors } from "./options.js";
import type { GuardrailPackDefinition } from "./types.js";

const PACK = "secrets-hygiene";

/**
 * Canned secret hygiene: any tool argument carrying credential-shaped material is denied. Option:
 * `entropy` (default `off`), which also refuses keys with no known prefix.
 */
export const secretsHygienePack: GuardrailPackDefinition = {
  id: PACK,
  version: 1,
  description: "Blocks tool calls whose arguments carry secret-shaped material (API keys, tokens, private keys).",
  build(options) {
    assertKnownOptions(PACK, options, ["entropy"]);
    return {
      rules: [
        {
          id: "no-secret-material-in-arguments",
          detector: readSecretDetectors(PACK, options.entropy),
          reason: "Tool arguments contain secret-shaped material",
        },
      ],
    };
  },
};
