import type { JsonObject, JsonValue, OwnershipScope, PackageAPI, SecretRedactor, SessionContext, ToolDefinition } from "@arnilo/prism";
import { ignore, isRecord, utf8ByteLength } from "@arnilo/prism/util";
import type { CheckpointStore } from "@arnilo/prism-extensions/workflows";
import type { DelegateConfig, DelegateScratchpadConfig } from "./config.js";

export const SCRATCHPAD_SERVICE = "scratchpad";
/** The tool's name; a child of any depth gets it on its allow-list when the agent has it. */
export const SCRATCHPAD_TOOL = "scratchpad";
/** The checkpoint namespace of persisted scopes. */
const NAMESPACE = "scratchpad";
const DEFAULT_LIMITS = { maxKeys: 256, maxValueBytes: 65_536, maxScopeBytes: 1_048_576 } as const;
const SCOPE_FIELDS = ["tenantId", "accountId", "userId"] as const;

export type ScratchpadErrorCode = "scratchpad_limit" | "scratchpad_type" | "scratchpad_scope" | "scratchpad_conflict";

/** Messages name bounds and codes, never a stored value. */
export class ScratchpadError extends Error {
  readonly code: ScratchpadErrorCode;
  constructor(code: ScratchpadErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "ScratchpadError";
    this.code = code;
  }
}

/** One scope's keys. Every operation is synchronous, and values are copied in and out. */
export interface Scratchpad {
  get(key: string): JsonValue | undefined;
  set(key: string, value: JsonValue): void;
  /** Adds a line to a string, or an item to an array. A missing key stores the value. */
  append(key: string, value: JsonValue): void;
  list(): readonly { readonly key: string; readonly bytes: number }[];
}

/** The `scratchpad` service. Scope ids are for trusted code: a delegation tree uses `session:<root session id>`. */
export interface ScratchpadService {
  /** The pad of `id`. It is created by the first write. */
  scope(id: string): Scratchpad;
  /**
   * Makes the `scratchpad` tool of this session, and of its delegate children, use `scopeId`. It applies to every
   * agent of this process. The tool refuses a caller whose ownership differs from a field `ownership` sets.
   * Returns the unbind function.
   */
  bind(session: { readonly id: string; readonly ownership?: OwnershipScope }, scopeId: string): () => void;
  /**
   * Writes a changed scope to the `checkpoints` service through `redactor`; without one, values are written as they
   * are. Does nothing unless `scratchpad.persist` is on.
   */
  save(id: string, options?: { readonly ownership?: OwnershipScope; readonly redactor?: SecretRedactor }): Promise<void>;
  /** Reads a saved scope back when its record is newer. Keys written before the first read or save stay on top of it. */
  restore(id: string, options?: { readonly ownership?: OwnershipScope }): Promise<void>;
  /** Forgets a scope at once and deletes its record. */
  drop(id: string, options?: { readonly ownership?: OwnershipScope }): Promise<void>;
}

/** A key and its value's JSON text in the form a record may hold. */
interface StoredRow {
  readonly key: string;
  readonly json: string;
}

interface Entry {
  /** The value as JSON text, so a caller never holds the stored object. */
  readonly json: string;
  readonly bytes: number;
  /** Set once the value passed the kernel's redactor (a tool call's event) or an explicit save. */
  stored?: StoredRow;
}

interface Scope {
  readonly entries: Map<string, Entry>;
  /** The version of the record this content came from or was last saved as. 0: never read or saved. */
  version: number;
  dirty: boolean;
}

/** What outlives a package instance: `agent.reload()` replaces the instance and keeps the sessions open. */
interface State {
  readonly scopes: Map<string, Scope>;
  /** Sessions open on this agent. `parent` is set only when that session was open too and has the same owner. */
  readonly sessions: Map<string, { readonly parent?: string; readonly ownership: OwnershipScope }>;
}

interface Binding {
  readonly pads: Scratchpads;
  readonly scopeId: string;
  readonly ownership: OwnershipScope | undefined;
}

/** Shared by every instance of this package, because a workflow node's agent has its own instance. */
const bindings = new Map<string, Binding>();

/** The state behind each session context. The kernel keeps one context per open session and package over a reload. */
const states = new WeakMap<object, State>();

const scopeFields = (scope: OwnershipScope | undefined): OwnershipScope =>
  Object.fromEntries(SCOPE_FIELDS.flatMap((field) => (scope?.[field] === undefined ? [] : [[field, scope[field]]])));

const sameOwner = (a: OwnershipScope | undefined, b: OwnershipScope | undefined): boolean =>
  SCOPE_FIELDS.every((field) => a?.[field] === b?.[field]);

function isJson(value: unknown): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJson);
  if (!isRecord(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null) && Object.values(value).every(isJson);
}

function encode(value: unknown): string {
  try {
    // First, because it refuses a cycle that `isJson` would follow without end.
    const json = JSON.stringify(value);
    if (json !== undefined && isJson(value)) return json;
  } catch {
    throw new ScratchpadError("scratchpad_type", "the value must be JSON");
  }
  throw new ScratchpadError("scratchpad_type", "the value must be JSON");
}

const usedBytes = (entries: ReadonlyMap<string, Entry>): number => {
  let total = 0;
  for (const [key, entry] of entries) total += utf8ByteLength(key) + entry.bytes;
  return total;
};

const toEntry = (json: string, stored?: StoredRow): Entry => ({ json, bytes: utf8ByteLength(json), ...(stored ? { stored } : {}) });

/** `over`'s keys laid over `under`'s. */
const overlay = (under: Scope | undefined, over: Scope): Scope =>
  under === undefined
    ? over
    : {
        entries: new Map([...under.entries, ...over.entries]),
        version: Math.max(under.version, over.version),
        dirty: under.dirty || over.dirty,
      };

/** `value` appended to the JSON text of a string or an array, or `undefined` when it does not fit. */
function appended(json: string, value: JsonValue): string | undefined {
  const current = JSON.parse(json) as JsonValue;
  if (typeof current === "string" && typeof value === "string") return encode(`${current}\n${value}`);
  return Array.isArray(current) ? encode([...current, value]) : undefined;
}

function readRecord(value: unknown): Map<string, Entry> {
  const entries = new Map<string, Entry>();
  const rows = isRecord(value) ? value.entries : undefined;
  if (!Array.isArray(rows)) throw new ScratchpadError("scratchpad_type", "the saved scratchpad is not readable");
  for (const row of rows as readonly unknown[]) {
    if (!Array.isArray(row) || typeof row[0] !== "string")
      throw new ScratchpadError("scratchpad_type", "the saved scratchpad is not readable");
    const json = encode(row[1]);
    entries.set(row[0], toEntry(json, { key: row[0], json }));
  }
  return entries;
}

export type Scratchpads = ReturnType<typeof createScratchpads>;

/** The pads one instance of this package holds: the service, plus what the tool and the session hooks need. */
export function createScratchpads(prism: PackageAPI<DelegateConfig>, config: DelegateScratchpadConfig = {}) {
  const maxKeys = config.maxKeys ?? DEFAULT_LIMITS.maxKeys;
  const maxValueBytes = config.maxValueBytes ?? DEFAULT_LIMITS.maxValueBytes;
  const maxScopeBytes = config.maxScopeBytes ?? DEFAULT_LIMITS.maxScopeBytes;
  let state: State = { scopes: new Map(), sessions: new Map() };
  /** The one restore per session scope. */
  const loads = new Map<string, Promise<void>>();
  /** The last store call per scope id. Calls for one id take turns, so none reads a version another is changing. */
  const queue = new Map<string, Promise<void>>();
  /** Restores not finished yet. Forgetting a scope takes its restores out, so they bring nothing back. */
  const restores = new Set<{ readonly id: string }>();
  const closingSaves = new Set<Promise<void>>();
  let notedNoStore = false;

  const checkpoints = (): CheckpointStore | undefined => {
    if (config.persist !== true) return undefined;
    const store = prism.services.consume<CheckpointStore>("checkpoints");
    if (store === undefined && !notedNoStore) {
      notedNoStore = true;
      prism.status.note("warn", 'scratchpad.persist is on but no package provides "checkpoints", so scratchpads are kept in memory only.');
    }
    return store;
  };

  const enqueue = (id: string, work: () => Promise<void>): Promise<void> => {
    const running = (queue.get(id) ?? Promise.resolve()).then(work);
    const settled = running.catch(ignore("the caller gets this failure; the next call for the scope only waits")).then(() => {
      if (queue.get(id) === settled) queue.delete(id);
    });
    queue.set(id, settled);
    return running;
  };

  const forget = (id: string): void => {
    state.scopes.delete(id);
    loads.delete(id);
    for (const restore of restores) if (restore.id === id) restores.delete(restore);
  };

  const write = (id: string, key: string, json: string, stored: StoredRow | undefined): void => {
    if (key === "") throw new ScratchpadError("scratchpad_type", "the key must not be empty");
    const scope = state.scopes.get(id) ?? { entries: new Map(), version: 0, dirty: false };
    const entry = toEntry(json, stored);
    const old = scope.entries.get(key);
    if (entry.bytes > maxValueBytes) throw new ScratchpadError("scratchpad_limit", `a value may hold at most ${maxValueBytes} bytes`);
    if (old === undefined && scope.entries.size >= maxKeys)
      throw new ScratchpadError("scratchpad_limit", `a scratchpad may hold at most ${maxKeys} keys`);
    const grows = entry.bytes - (old?.bytes ?? -utf8ByteLength(key));
    if (usedBytes(scope.entries) + grows > maxScopeBytes)
      throw new ScratchpadError("scratchpad_limit", `a scratchpad may hold at most ${maxScopeBytes} bytes`);
    scope.entries.set(key, entry);
    scope.dirty = true;
    state.scopes.set(id, scope);
  };

  /** `redacted`: the caller's values have passed the kernel's redactor. */
  const padOf = (id: string, redacted: boolean): Scratchpad => {
    const read = (key: string): Entry | undefined => state.scopes.get(id)?.entries.get(key);
    const set = (key: string, value: JsonValue): void => {
      const json = encode(value);
      write(id, key, json, redacted ? { key, json } : undefined);
    };
    return {
      get(key) {
        const entry = read(key);
        return entry === undefined ? undefined : (JSON.parse(entry.json) as JsonValue);
      },
      set,
      append(key, value) {
        encode(value);
        const old = read(key);
        if (old === undefined) return set(key, value);
        const json = appended(old.json, value);
        if (json === undefined) throw new ScratchpadError("scratchpad_type", "append needs a string on a string, or an array");
        const stored = redacted && old.stored ? appended(old.stored.json, value) : undefined;
        write(id, key, json, old.stored && stored !== undefined ? { key: old.stored.key, json: stored } : undefined);
      },
      list: () => [...(state.scopes.get(id)?.entries ?? [])].map(([key, { bytes }]) => ({ key, bytes })),
    };
  };

  const saveScope = async (
    store: CheckpointStore,
    id: string,
    scope: Scope,
    rows: readonly (readonly [Entry, StoredRow])[],
    ownership: OwnershipScope | undefined,
  ): Promise<void> => {
    const version = scope.version + 1;
    scope.dirty = false;
    try {
      await store.saveCheckpoint({
        namespace: NAMESPACE,
        key: id,
        version,
        expectedVersion: scope.version,
        value: { entries: rows.map(([, row]) => [row.key, JSON.parse(row.json) as JsonValue]) },
        ...scopeFields(ownership),
      });
    } catch (error) {
      scope.dirty = true;
      if (isRecord(error) && error.code === "ERR_PRISM_CHECKPOINT_CONFLICT")
        throw new ScratchpadError("scratchpad_conflict", "another process saved this scratchpad first");
      throw error;
    }
    scope.version = version;
    // The save at session close has no redactor, so it writes these again.
    for (const [entry, row] of rows) entry.stored = row;
  };

  const service: ScratchpadService = {
    scope: (id) => padOf(id, false),
    bind(session, scopeId) {
      const binding: Binding = { pads, scopeId, ownership: session.ownership };
      bindings.set(session.id, binding);
      return () => {
        if (bindings.get(session.id) === binding) bindings.delete(session.id);
      };
    },
    async save(id, { ownership, redactor } = {}) {
      const scope = state.scopes.get(id);
      const store = scope && checkpoints();
      if (!store) return;
      await enqueue(id, async () => {
        if (!scope.dirty) return;
        const rows = [...scope.entries].map(([key, entry]): readonly [Entry, StoredRow] => {
          const row: readonly [string, JsonValue] = [key, JSON.parse(entry.json) as JsonValue];
          const [storedKey, value] = redactor?.redact(row) ?? row;
          return [entry, { key: storedKey, json: encode(value) }];
        });
        await saveScope(store, id, scope, rows, ownership);
      });
    },
    async restore(id, { ownership } = {}) {
      const store = checkpoints();
      if (!store) return;
      const restore = { id };
      restores.add(restore);
      try {
        await enqueue(id, async () => {
          if (!restores.has(restore)) return;
          const record = await store.loadCheckpoint({ namespace: NAMESPACE, key: id, ...scopeFields(ownership) });
          const held = state.scopes.get(id);
          if (!restores.has(restore) || !record || record.version <= (held?.version ?? 0)) return;
          if (held?.dirty && held.version > 0)
            throw new ScratchpadError("scratchpad_conflict", "the saved scratchpad is newer than this one, which has unsaved changes");
          const saved: Scope = { entries: readRecord(record.value), version: record.version, dirty: false };
          state.scopes.set(id, held?.dirty ? overlay(saved, held) : saved);
        });
      } finally {
        restores.delete(restore);
      }
    },
    async drop(id, { ownership } = {}) {
      forget(id);
      const store = checkpoints();
      if (!store) return;
      await enqueue(id, async () => {
        await store.deleteCheckpoint({ namespace: NAMESPACE, key: id, ...scopeFields(ownership) });
      });
    },
  };

  /** Takes over what the instance before an agent reload held for this session's agent. */
  const adopt = (session: object): void => {
    const kept = states.get(session);
    if (kept === undefined) states.set(session, state);
    if (kept === undefined || kept === state) return;
    for (const [id, scope] of state.scopes) kept.scopes.set(id, overlay(kept.scopes.get(id), scope));
    for (const [id, open] of state.sessions) if (!kept.sessions.has(id)) kept.sessions.set(id, open);
    state = kept;
  };

  /** Records an open session. An unverified, closed or differently owned parent is not followed. */
  const track = (session: Pick<SessionContext, "id" | "parentSessionId" | "ownership">): void => {
    adopt(session);
    const { sessions } = state;
    if (sessions.has(session.id)) return;
    const parent = session.parentSessionId === undefined ? undefined : sessions.get(session.parentSessionId);
    const ownership = scopeFields(session.ownership);
    sessions.set(session.id, {
      ownership,
      ...(parent !== undefined && sameOwner(parent.ownership, ownership) ? { parent: session.parentSessionId } : {}),
    });
  };

  /** The pad a session's tool calls use: the nearest bound session's scope, else the root session's own. */
  const padFor = async (session: SessionContext, redacted: boolean): Promise<Scratchpad> => {
    track(session);
    const { sessions } = state;
    let id = session.id;
    for (;;) {
      const binding = bindings.get(id);
      if (binding !== undefined) {
        const { ownership } = binding;
        if (SCOPE_FIELDS.some((field) => ownership?.[field] !== undefined && ownership[field] !== session.ownership?.[field]))
          throw new ScratchpadError("scratchpad_scope", "this session does not own the scratchpad it is bound to");
        return binding.pads.padOf(binding.scopeId, redacted);
      }
      const parent = sessions.get(id)?.parent;
      if (parent === undefined || !sessions.has(parent)) break;
      id = parent;
    }
    const scopeId = `session:${id}`;
    let load = loads.get(scopeId);
    if (load === undefined && config.persist === true) {
      const ownership = sessions.get(id)?.ownership;
      load = service.restore(scopeId, { ownership });
      loads.set(scopeId, load);
      // The next call tries again.
      load.catch(() => loads.delete(scopeId));
    }
    await load;
    return padOf(scopeId, redacted);
  };

  /** Saves what a closed session's scope may store. No redactor reaches a package, so other values stay out. */
  const saveClosed = async (store: CheckpointStore, id: string, scope: Scope, ownership: OwnershipScope | undefined): Promise<void> => {
    if (!scope.dirty) return;
    const rows = [...scope.entries.values()].flatMap((entry) => (entry.stored ? [[entry, entry.stored] as const] : []));
    const left = scope.entries.size - rows.length;
    if (left > 0)
      prism.status.note(
        "warn",
        `${left} scratchpad keys of a closed session were not saved: they were written through the service, so call save() with a redactor before the session closes.`,
      );
    if (rows.length > 0 || scope.version > 0) await saveScope(store, id, scope, rows, ownership);
  };

  /** The end of a session's own scope: saved when `persist` is on, else forgotten. */
  const closed = (sessionId: string): void => {
    const id = `session:${sessionId}`;
    const ownership = state.sessions.get(sessionId)?.ownership;
    const scope = state.scopes.get(id);
    state.sessions.delete(sessionId);
    forget(id);
    // A save still in the queue may fail and leave the scope changed.
    const store = scope && (scope.dirty || queue.has(id)) ? checkpoints() : undefined;
    if (scope === undefined || store === undefined) return;
    const saving = enqueue(id, () => saveClosed(store, id, scope, ownership))
      .catch((error: unknown) => {
        const reason = error instanceof ScratchpadError ? error.code : "the store failed";
        prism.status.note("warn", `The scratchpad of a closed session was not saved: ${reason}.`);
      })
      .finally(() => closingSaves.delete(saving));
    closingSaves.add(saving);
  };

  const opened = (session: SessionContext): void => {
    adopt(session);
    // The event fires once per open, so a session still known here closed while a reload had no hooks in place.
    if (state.sessions.has(session.id)) closed(session.id);
    track(session);
  };

  /** Runs on `agent.dispose()`, when every session is closed, and on a reload, when open sessions keep their scopes. */
  const dispose = async (): Promise<void> => {
    for (const [id, binding] of bindings) if (binding.pads === pads) bindings.delete(id);
    await Promise.all(closingSaves);
    const open = new Set([...state.sessions.keys()].map((id) => `session:${id}`));
    for (const id of state.scopes.keys()) if (!open.has(id)) state.scopes.delete(id);
  };

  const pads = { service, padOf, padFor, track, opened, closed, dispose };
  return pads;
}

const text = (value: unknown): value is string => typeof value === "string" && value !== "";

function runOperation(pad: Scratchpad, args: JsonObject): JsonValue {
  const { op, key, value } = args;
  if (op === "list") return { keys: pad.list().map((entry) => ({ ...entry })) };
  if (!text(key)) throw new ScratchpadError("scratchpad_type", `${String(op)} needs a key`);
  if (op === "get") {
    const found = pad.get(key);
    return found === undefined ? { found: false } : { found: true, value: found };
  }
  if (value === undefined) throw new ScratchpadError("scratchpad_type", `${String(op)} needs a value`);
  if (op === "set") pad.set(key, value);
  else pad.append(key, value);
  return { key, stored: true };
}

/** Registers the `scratchpad` tool and the session hooks that give a delegation tree one scope. */
export function registerScratchpadTool(prism: PackageAPI<DelegateConfig>, pads: Scratchpads): void {
  // A `tool.started` event carries the arguments after the kernel's redactor, before the tool runs. The pad keeps those.
  const redactedArgs = new Map<string, JsonObject>();
  const callKey = (sessionId: string, toolCallId: string | undefined) => `${sessionId}\0${toolCallId ?? ""}`;
  prism.hooks.on("session.opened", (_event, context) => void (context.session && pads.opened(context.session)), { id: "scratchpad" });
  prism.hooks.on(
    "session.closed",
    (event, context) => {
      // The first sight of this session after a reload may be its end.
      if (context.session) pads.track(context.session);
      pads.closed(event.sessionId);
    },
    { id: "scratchpad" },
  );
  prism.hooks.on(
    "tool.started",
    (event) => {
      if (event.call.name === SCRATCHPAD_TOOL) redactedArgs.set(callKey(event.sessionId, event.call.id), event.call.arguments);
    },
    { id: "scratchpad" },
  );
  prism.hooks.on("tool.completed", (event) => void redactedArgs.delete(callKey(event.sessionId, event.toolCallId)), { id: "scratchpad" });

  const tool: ToolDefinition = {
    name: SCRATCHPAD_TOOL,
    exclusive: false,
    // One list per tool: `get` and `list` count as writes too.
    effects: ["write"],
    description:
      "Notes shared by this conversation and every child it delegates to. set replaces a key, append adds a line to a string or an item to an array, get reads a key, list names the keys.",
    parameters: {
      type: "object",
      properties: {
        op: { type: "string", enum: ["get", "set", "append", "list"] },
        key: { type: "string", minLength: 1, description: "Required except for list." },
        value: { description: "Any JSON value. Required for set and append." },
      },
      required: ["op"],
      additionalProperties: false,
    } as unknown as JsonObject,
    async execute(args, context) {
      const { toolCallId, session } = context;
      try {
        if (session === undefined) throw new ScratchpadError("scratchpad_scope", "a scratchpad needs a session");
        const shown = redactedArgs.get(callKey(session.id, toolCallId));
        const pad = await pads.padFor(session, shown !== undefined);
        // The call may have been given up while its record was read.
        context.signal?.throwIfAborted();
        return { toolCallId, name: SCRATCHPAD_TOOL, value: runOperation(pad, shown ?? args) };
      } catch (error) {
        const known = error instanceof ScratchpadError;
        return {
          toolCallId,
          name: SCRATCHPAD_TOOL,
          error: { message: known ? error.message : "The scratchpad could not be read", ...(known ? { code: error.code } : {}) },
        };
      }
    },
  };
  prism.tools.register(tool);
}
