import type { JsonValue, PackageAPI } from "@arnilo/prism";
import { createMutationRecorder } from "./audit.js";
import { createKernelApproval, type KernelApproval, type UploadAsks } from "./kernel-approval.js";
import type { WorkToolsOptions } from "./types.js";
import type { WriteToolBinding, WriteToolRuntime } from "./write-tool.js";

/** The package event name of a connector write's audit record. */
export const WORK_MUTATION_EVENT = "work.mutation";

/**
 * Wire the connector write tools to the kernel: in kernel mode the package's own `tool.call` ask, and in
 * both modes one `work.mutation` event per settled write call. The event is emitted synchronously in the
 * `tool.completed` observer, because one emitted after the run ended never reaches the run ledger.
 */
export function registerWriteHooks<Config>(
  prism: PackageAPI<Config>,
  tools: ReadonlyMap<string, WriteToolBinding>,
  connectors: WorkToolsOptions,
  mode: "service" | "kernel",
): WriteToolRuntime {
  const recorder = createMutationRecorder(tools);
  let kernel: KernelApproval | undefined;
  if (mode === "kernel") {
    const uploads = prism.state.session<{ [callId: string]: { path: string; contentHash: string; order: number } }>("upload-asks", {});
    kernel = createKernelApproval({
      tools,
      connectors,
      recorder,
      uploads: { get: (session): UploadAsks => uploads.get(session), set: (session, value) => uploads.set(session, { ...value }) },
    });
    prism.hooks.on("tool.call", kernel.decide, { id: "connector-approval" });
  }
  prism.hooks.on("decision.resolved", (event) => recorder.decided(event), { id: "connector-audit" });
  prism.hooks.on(
    "tool.completed",
    (event, context) => {
      const record = recorder.settle(event);
      if (!record) return undefined;
      // Strings, numbers and plain objects only; the interface has no index signature.
      context.emit(WORK_MUTATION_EVENT, record as unknown as JsonValue);
      return kernel?.settled(event.sessionId, record.toolCallId, context.session);
    },
    { id: "connector-audit" },
  );
  prism.hooks.on(
    "session.closed",
    (event) => {
      recorder.closeSession(event.sessionId);
      kernel?.closeSession(event.sessionId);
    },
    { id: "connector-audit" },
  );
  return { recorder, ...(kernel ? { kernel } : {}) };
}
