/**
 * The memory system's components (plan 216 Task 6, design §6): `stm`, `rehearsal`, `ltm` and `sleep`, each an object
 * (on) or `false` (off). Working memory was removed by plan 218.4. An omitted component resolves from the others; an explicitly configured one whose
 * dependency is off fails closed with `memory_system_component_missing`, naming both components.
 */
import type { Capability } from "@arnilo/prism";
import type { MemorySystemConfig } from "./config.js";
import { retiredMemorySystemKeyError } from "./session/config.js";

/** The memory system's component names, in pipeline order. */
export const MEMORY_SYSTEM_COMPONENTS = ["stm", "rehearsal", "ltm", "sleep"] as const;
export type MemorySystemComponent = (typeof MEMORY_SYSTEM_COMPONENTS)[number];

/** Which components are on for one package instance. */
export type MemorySystemComponents = Readonly<Record<MemorySystemComponent, boolean>>;

export type MemorySystemErrorCode =
  | "memory_system_component_missing"
  | "sleep_in_progress"
  | "sleep_scope_unknown"
  | "sleep_job_unknown"
  | "maintain_retired"
  | "component_off"
  | "scope_too_large"
  | "scope_empty"
  | "memory_system_compaction_conflict";

/**
 * A named memory-system failure: a component whose dependency is off, a service method whose component is off, a
 * refused episode scope, a second compaction system beside session memory, a Sleep refused (another run holds the
 * scope, or an unknown scope or job), or a call to the retired `maintain`.
 */
export class MemorySystemError extends Error {
  constructor(
    readonly code: MemorySystemErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "MemorySystemError";
  }
}

const isOn = (value: unknown): boolean => typeof value === "object" && value !== null;

/**
 * Resolves the enabled components and fails closed on a missing dependency. Omitted (`undefined` or `null`):
 * `stm` is on; `ltm` and `sleep` are off (an object turns one on); `rehearsal` is on only when `stm` and `ltm` are.
 * A `wm` key (plan 218.4) or a `recall` key (plan 219 Task 4) fails with the retired-key error.
 */
export function resolveMemorySystemComponents(config: MemorySystemConfig = {}): MemorySystemComponents {
  for (const key of ["wm", "recall"]) if (key in config) throw retiredMemorySystemKeyError(key);
  const omitted = (value: unknown) => value === undefined || value === null;
  const stm = config.stm !== false;
  // Plan 260.2: linked sessions and recorded events are read by the session tier.
  if (config.sources !== undefined && config.sources !== null && !stm)
    throw new MemorySystemError(
      "memory_system_component_missing",
      'memory-system "sources" needs "stm", which is off; configure "stm" or remove "sources"',
    );
  const ltm = isOn(config.ltm);
  const rehearsal = omitted(config.rehearsal) ? stm && ltm : config.rehearsal !== false;
  if (rehearsal && !stm) missing("rehearsal", "stm");
  if (rehearsal && !ltm) missing("rehearsal", "ltm");
  const sleep = isOn(config.sleep);
  if (sleep && !ltm) missing("sleep", "ltm");
  return { stm, rehearsal, ltm, sleep };
}

function missing(component: MemorySystemComponent, needs: MemorySystemComponent): never {
  throw new MemorySystemError(
    "memory_system_component_missing",
    `memory-system component "${component}" needs "${needs}", which is off; configure "${needs}" or set ${component}: false`,
  );
}

/**
 * The capabilities the enabled components use. A component that is off declares nothing; with every component off,
 * the package holds none (the `memory.system` service needs no capability).
 */
export function memorySystemCapabilities(
  components: MemorySystemComponents,
  options: { readonly compaction?: boolean } = {},
): readonly Capability[] {
  const capabilities = new Set<Capability>();
  // The session tiers: worker model calls, the toggle and ledger, the background pass, host UI (`memory:scope { path }`
  // asks the host to resolve the file), and the compaction slot while session memory is the compaction system.
  if (components.stm) {
    for (const capability of ["models", "session-state", "background", "host-ui"] as const) capabilities.add(capability);
    if (options.compaction !== false) capabilities.add("slot:compaction");
  }
  // Long-term memory: worker and decision model calls, its session state, background passes, store credentials, host UI.
  if (components.ltm)
    for (const capability of ["models", "session-state", "background", "credentials", "host-ui"] as const) capabilities.add(capability);
  return [...capabilities];
}
