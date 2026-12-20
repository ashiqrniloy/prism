import type { HostUi, HostUiRequest, HostUiRequestKind, HostUiResponse } from "@arnilo/prism";
import { validDecisionAnswer } from "@arnilo/prism-hosts/kit";
import type { HostUiRequestParams } from "./protocol.js";

/** One attached client, as `remoteHostUi` sees it. */
export interface RemoteUiConnection {
  /** The client declared `hostUi.secret`. Without it a `secret` request answers `unavailable`. */
  readonly canSecret: boolean;
  /** Partition key of the authenticated principal (`""` for single-principal connections). */
  readonly principalKey?: string;
  /** Whether this connection may answer agent-scoped (`sessionId` absent) host-UI requests. */
  readonly operator?: boolean;
  ask(params: HostUiRequestParams): Promise<HostUiResponse>;
}

interface HostUiBinding {
  readonly byPrincipal: Map<string, RemoteUiConnection[]>;
  readonly operators: RemoteUiConnection[];
  ownerOf?: (sessionId: string) => string | undefined;
}

const UNAVAILABLE: HostUiResponse = { status: "unavailable" };
const bindings = new WeakMap<HostUi, HostUiBinding>();

/**
 * A `HostUi` that asks the connected `prism.remote/1` client. Pass it as the agent's `host.ui` and to
 * `serveAgent(agent, { hostUi: ui })`. With no matching owner/operator client bound, or after the client
 * disconnects mid-request, every request answers `unavailable`: the kernel then suspends the run durably
 * and a later client of the owning principal answers it.
 */
export function remoteHostUi(): HostUi {
  const binding: HostUiBinding = {
    byPrincipal: new Map(),
    operators: [],
  };
  const ui: HostUi = {
    async request<K extends HostUiRequestKind>(request: Extract<HostUiRequest, { kind: K }>): Promise<HostUiResponse<K>> {
      let connection: RemoteUiConnection | undefined;
      if (request.sessionId !== undefined && request.sessionId !== "") {
        const ownerKey = binding.ownerOf ? binding.ownerOf(request.sessionId) : "";
        if (ownerKey === undefined) return UNAVAILABLE as HostUiResponse<K>;
        const list = binding.byPrincipal.get(ownerKey);
        connection = list?.[list.length - 1];
      } else {
        connection = binding.operators[binding.operators.length - 1];
      }
      if (!connection) return UNAVAILABLE as HostUiResponse<K>;
      if (request.kind === "secret" && !connection.canSecret) return UNAVAILABLE as HostUiResponse<K>;
      let answer: HostUiResponse;
      try {
        answer = await connection.ask({
          ...(request.sessionId !== undefined ? { sessionId: request.sessionId } : {}),
          request,
        });
      } catch {
        return UNAVAILABLE as HostUiResponse<K>;
      }
      return (validDecisionAnswer(request, answer) ? answer : UNAVAILABLE) as HostUiResponse<K>;
    },
  };
  bindings.set(ui, binding);
  return ui;
}

/** Injects the server's session-to-principal resolver into a `remoteHostUi()`. Throws for any other `HostUi`. */
export function bindRemoteHostUiOwner(ui: HostUi, ownerOf: (sessionId: string) => string | undefined): void {
  const binding = bindings.get(ui);
  if (!binding) throw new TypeError("serveAgent hostUi must come from remoteHostUi()");
  binding.ownerOf = ownerOf;
}

/** Attaches a client to a `remoteHostUi`. Returns the detach function. Throws for any other `HostUi`. */
export function bindRemoteHostUi(ui: HostUi, connection: RemoteUiConnection): () => void {
  const binding = bindings.get(ui);
  if (!binding) throw new TypeError("serveAgent hostUi must come from remoteHostUi()");
  const key = connection.principalKey ?? "";
  const isOperator = connection.operator ?? key === "";
  let list = binding.byPrincipal.get(key);
  if (!list) {
    list = [];
    binding.byPrincipal.set(key, list);
  }
  list.push(connection);
  if (isOperator) binding.operators.push(connection);
  return () => {
    const owned = binding.byPrincipal.get(key);
    if (owned) {
      const index = owned.indexOf(connection);
      if (index >= 0) owned.splice(index, 1);
      if (owned.length === 0) binding.byPrincipal.delete(key);
    }
    if (isOperator) {
      const opIndex = binding.operators.indexOf(connection);
      if (opIndex >= 0) binding.operators.splice(opIndex, 1);
    }
  };
}
