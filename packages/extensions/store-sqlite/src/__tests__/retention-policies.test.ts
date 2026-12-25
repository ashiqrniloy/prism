import { describe, it } from "bun:test";
import { RETENTION_POLICY_CASES } from "../../../store-codecs/src/__tests__/retention-hold-cases.js";
import { withGovernedStore } from "./governed-store.js";

describe("sqlite stored retention policies and session expiry", () => {
  for (const [name, run] of RETENTION_POLICY_CASES) it(name, () => withGovernedStore(run));
});
