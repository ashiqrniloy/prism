import type { HostPort, HostUi, HostUiRequest, HostUiResponse } from "@arnilo/prism";
import { boundMcpSession, brandMcpHost, currentMcpSession } from "./session-map.js";

/**
 * Host port whose `ui` routes by the kernel-stamped `sessionId`, or by the run the request is made in.
 * A kernel ask (`package` absent) and `secret` answer `unavailable`, so approvals
 * suspend onto the tool result's `input_required` instead of a boolean confirm.
 * Package `confirm`/`select`/`input` reach the client through the channel bound
 * while a run is live: `elicitInput` on the 2025 era, a parked run's
 * `input_required` round trip on the 2026 era. Everything else answers `unavailable`.
 */
export function mcpHost(): HostPort {
  const port: HostPort = {
    ui: {
      request: (async (request: HostUiRequest): Promise<HostUiResponse> => {
        if (request.package === undefined || request.kind === "secret") return { status: "unavailable" };
        if (request.kind !== "confirm" && request.kind !== "select" && request.kind !== "input") return { status: "unavailable" };
        const bound = request.sessionId === undefined ? currentMcpSession(port) : boundMcpSession(port, request.sessionId);
        if (!bound?.elicitation) return { status: "unavailable" };
        return bound.elicit({
          kind: request.kind,
          title: request.title,
          detail: "detail" in request ? request.detail : undefined,
          ...(request.kind === "select" ? { options: request.options } : {}),
        });
      }) as HostUi["request"],
    },
  };
  brandMcpHost(port);
  return port;
}
