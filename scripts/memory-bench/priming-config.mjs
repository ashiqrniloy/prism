/**
 * Plan 220 Task 5 moved the priming fields of `ltm` (`directory`, `rules`, `cues`, `inject`) under
 * `ltm.delivery.priming`, with no alias in the product. The bench's arm vocabulary predates the move: frozen criteria
 * (`work-outcome-criteria.json` arms, whose hash evidence pins), ablation paths (`fabric.inject.budgetTokens=…`) and the
 * recorded arm specs name them at the top level. This is the one place the bench turns such a spec into the product
 * shape; nothing in the product reads the old keys.
 */
import { presetFields } from "../../packages/memory/system/src/ltm/config.ts";

/** The `ltm` keys that live under `delivery.priming` in the product. */
export const BENCH_PRIMING_FIELDS = Object.freeze(["directory", "rules", "cues", "inject"]);

/**
 * The product shape of a bench `ltm` spec: top-level priming fields move into `delivery.priming`, beside any already
 * there (a top-level field wins, as the spec named it last). `null`, `false` and specs without them are returned as is.
 */
export function withPrimingFields(ltm) {
  if (ltm === null || typeof ltm !== "object" || Array.isArray(ltm)) return ltm;
  const moved = BENCH_PRIMING_FIELDS.filter((key) => Object.hasOwn(ltm, key));
  if (moved.length === 0) return ltm;
  const { delivery, ...rest } = ltm;
  for (const key of moved) delete rest[key];
  const priming = delivery?.priming === false ? {} : { ...(delivery?.priming ?? {}) };
  for (const key of moved) priming[key] = ltm[key];
  return { ...rest, delivery: { ...(delivery ?? {}), priming } };
}

/** A preset's own value for a bench `ltm` key, read from `delivery.priming` for the moved fields. */
export function presetField(preset, key) {
  if (preset === undefined) return undefined;
  const fields = presetFields(preset);
  return BENCH_PRIMING_FIELDS.includes(key) ? fields.delivery?.priming?.[key] : fields[key];
}
