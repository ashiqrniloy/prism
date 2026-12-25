import type { JsonObject, PackageAPI } from "@arnilo/prism";
import type { ArtifactBodyStore } from "@arnilo/prism/artifacts";
import { resolveCommand } from "./command.js";
import type { ToolsWorkConfig } from "./config.js";
import { createGoogleWorkspaceCliAdapter, GWS_HTTP_ONLY_OPS } from "./connectors/google-workspace.js";
import { createGoogleWorkspaceHttpAdapter } from "./connectors/google-workspace-http.js";
import type { AgentIdentity } from "./connectors/identity.js";
import { createMicrosoft365CliAdapter, M365_HTTP_ONLY_OPS } from "./connectors/microsoft365.js";
import { createMicrosoft365HttpAdapter } from "./connectors/microsoft365-http.js";
import type { WorkOutboundInspector } from "./connectors/outbound.js";
import { registerWriteHooks } from "./connectors/package-hooks.js";
import { connectorTools, type WorkApprovalMode, writeToolBindings, writeToolRequirements } from "./connectors/tools.js";
import type {
  ExternalRecipientPolicy,
  GoogleWorkspaceAdapter,
  GoogleWorkspaceOp,
  IdempotencyStore,
  Microsoft365Adapter,
  Microsoft365Op,
  WorkApprovalGate,
  WorkDraftStore,
  WorkFileArtifactStore,
  WorkInboundScan,
  WorkProvider,
  WorkTokenProvider,
  WorkToolsOptions,
} from "./connectors/types.js";
import type { WriteToolBinding } from "./connectors/write-tool.js";
import type { WorkSandboxFilesystem } from "./tools/filesystem.js";

// The connector half of package setup: adapters from config, host services, and the tools they allow.

type Prism = PackageAPI<ToolsWorkConfig>;

/** Host services the connector tools use; consumed at setup. */
export interface ConnectorServices {
  readonly approval?: WorkApprovalGate;
  readonly idempotency?: IdempotencyStore;
  readonly recipients?: ExternalRecipientPolicy;
  readonly drafts?: WorkDraftStore;
  readonly outbound?: WorkOutboundInspector;
  readonly scanInbound?: WorkInboundScan;
  /** Where downloads and uploads are kept as artifacts; without it a download needs a workspace path. */
  readonly artifacts?: WorkFileArtifactStore;
}

/** The env name a non-JSON credential value is placed under; the HTTP adapters read the token from it. */
const ACCESS_ENV_VAR = { microsoft365: "M365_ACCESSTOKEN", "google-workspace": "GOOGLE_ACCESS_TOKEN" } as const;

function identityFrom(json: JsonObject): AgentIdentity {
  return { ...json, verified: true } as unknown as AgentIdentity;
}

/**
 * The token provider for a connector credential. A JSON object value is treated as the env map to
 * inject; any other value becomes the provider's default access-token variable. The value is never
 * logged, returned, or placed in argv.
 */
function tokenProviderFrom(provider: WorkProvider, prism: Prism, ref: string): WorkTokenProvider {
  const fallback = ACCESS_ENV_VAR[provider];
  return {
    tokenEnv: async (_identity, _signal, caller) => {
      const secret = await prism.credentials.resolve(ref, caller);
      if (!secret) return undefined;
      try {
        const parsed: unknown = JSON.parse(secret.value);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const out: Record<string, string> = {};
          for (const [key, value] of Object.entries(parsed)) if (typeof value === "string") out[key] = value;
          if (Object.keys(out).length > 0) return out;
        }
      } catch {
        // Not JSON: fall through to the provider's default variable.
      }
      return { [fallback]: secret.value };
    },
  };
}

/** Check the unscoped ref once. A keyring slot may resolve it only for a live caller. */
async function connectorCredentialAvailable(prism: Prism, name: string, ref: string): Promise<boolean> {
  if (await prism.credentials.resolve(ref)) return true;
  const canResolveForCaller = ref.startsWith("keyring:");
  const action = canResolveForCaller ? "the credential must resolve for the caller" : `registering no ${name} tools`;
  prism.status.note("warn", `work: ${name} credential did not resolve; ${action}`);
  return canResolveForCaller;
}

/** What differs between the two connector providers at setup. */
interface ConnectorKind<Op extends string> {
  readonly name: "microsoft365" | "google";
  readonly provider: WorkProvider;
  readonly binary: string;
  readonly httpOnly: readonly Op[];
}

const MICROSOFT_365: ConnectorKind<Microsoft365Op> = {
  name: "microsoft365",
  provider: "microsoft365",
  binary: "m365",
  httpOnly: M365_HTTP_ONLY_OPS,
};
const GOOGLE: ConnectorKind<GoogleWorkspaceOp> = {
  name: "google",
  provider: "google-workspace",
  binary: "gws",
  httpOnly: GWS_HTTP_ONLY_OPS,
};

/** One provider's checked settings: the options both adapters take, and the CLI's own when it is used. */
interface ConnectorSettings<Op extends string> {
  readonly shared: {
    readonly identity: AgentIdentity;
    readonly tokenProvider: WorkTokenProvider;
    readonly allowedOps?: readonly Op[];
    readonly draftStore?: WorkDraftStore;
    readonly bodies?: ArtifactBodyStore;
    readonly filesystem: WorkSandboxFilesystem;
  };
  readonly cli?: { readonly binary: string; readonly configDir: string };
}

/** The settings of one configured provider, or undefined with a note saying what is missing. */
async function connectorSettings<Op extends string>(
  prism: Prism,
  kind: ConnectorKind<Op>,
  services: ConnectorServices,
  filesystem: WorkSandboxFilesystem,
): Promise<ConnectorSettings<Op> | undefined> {
  const { name } = kind;
  const config = prism.config.connectors?.[name];
  if (!config || !(await connectorCredentialAvailable(prism, name, config.credential))) return undefined;
  const http = config.transport === "http";
  if (!config.identity || (!http && !config.configDir)) {
    prism.status.note("warn", `work: ${name} needs ${http ? "identity" : "configDir and identity"}; registering no ${name} tools`);
    return undefined;
  }
  const command = config.binary ?? kind.binary;
  const binary = http ? undefined : resolveCommand(command);
  if (!http && !binary) {
    prism.status.note("warn", `work: ${name} binary "${command}" not found on PATH; registering no ${name} tools`);
    return undefined;
  }
  const allowedOps = http ? (config.allowedOps as readonly Op[] | undefined) : cliOps(prism, kind, config.allowedOps);
  return {
    shared: {
      identity: identityFrom(config.identity),
      tokenProvider: tokenProviderFrom(kind.provider, prism, config.credential),
      ...(allowedOps ? { allowedOps } : {}),
      ...(services.drafts ? { draftStore: services.drafts } : {}),
      ...(services.artifacts ? { bodies: services.artifacts.bodies } : {}),
      filesystem,
    },
    ...(binary && config.configDir ? { cli: { binary, configDir: config.configDir } } : {}),
  };
}

/** The configured operations the CLI can run. A note names the others, so they do not just go missing. */
function cliOps<Op extends string>(
  prism: Prism,
  { name, binary, httpOnly }: ConnectorKind<Op>,
  configured: readonly string[] | undefined,
): readonly Op[] | undefined {
  const isUnsupported = (op: string) => httpOnly.some((other) => other === op);
  const unsupported = configured?.filter(isUnsupported) ?? [];
  if (unsupported.length > 0) {
    prism.status.note(
      "warn",
      `work: the ${binary} CLI cannot run ${unsupported.join(", ")}; not registering those ${name} tools (transport "http" has them)`,
    );
  }
  return configured?.filter((op) => !isUnsupported(op)) as readonly Op[] | undefined;
}

/** Build the connector adapters from host config. */
export async function buildConnectors(
  prism: Prism,
  services: ConnectorServices,
  filesystem: WorkSandboxFilesystem,
): Promise<WorkToolsOptions | undefined> {
  const config = prism.config.connectors;
  if (config === undefined) return undefined;
  const m365 = await connectorSettings(prism, MICROSOFT_365, services, filesystem);
  const google = await connectorSettings(prism, GOOGLE, services, filesystem);
  if (!m365 && !google) return undefined;
  return {
    ...(m365 ? { microsoft365: microsoft365Adapter(m365) } : {}),
    ...(google ? { googleWorkspace: googleAdapter(google) } : {}),
    ...serviceOptions(services),
    ...(config.outboundTimeoutMs === undefined ? {} : { outboundTimeoutMs: config.outboundTimeoutMs }),
    filesystem,
  };
}

function microsoft365Adapter({ shared, cli }: ConnectorSettings<Microsoft365Op>): Microsoft365Adapter {
  if (cli) return createMicrosoft365CliAdapter({ ...shared, ...cli });
  return createMicrosoft365HttpAdapter({ ...shared, accessEnvVar: ACCESS_ENV_VAR.microsoft365 });
}

function googleAdapter({ shared, cli }: ConnectorSettings<GoogleWorkspaceOp>): GoogleWorkspaceAdapter {
  if (cli) return createGoogleWorkspaceCliAdapter({ ...shared, ...cli });
  return createGoogleWorkspaceHttpAdapter({ ...shared, accessEnvVar: ACCESS_ENV_VAR["google-workspace"] });
}

/** The host services as connector tool options; the draft store goes to the adapters instead. */
function serviceOptions({ approval, idempotency, recipients, outbound, scanInbound, artifacts }: ConnectorServices): WorkToolsOptions {
  return {
    ...(approval ? { approval } : {}),
    ...(idempotency ? { idempotencyStore: idempotency } : {}),
    ...(recipients ? { externalRecipients: recipients } : {}),
    ...(outbound ? { outbound } : {}),
    ...(scanInbound ? { scanInbound } : {}),
    ...(artifacts ? { artifacts } : {}),
  };
}

/**
 * The connector write tools whose host services are present, so the model is never offered a write
 * that can only return `pending_approval`, deny every recipient, or fail on idempotency. Writes one
 * `info` note naming the missing services.
 */
function servedWriteTools(
  prism: Prism,
  bindings: ReadonlyMap<string, WriteToolBinding>,
  services: ConnectorServices,
  mode: WorkApprovalMode,
): ReadonlyMap<string, WriteToolBinding> {
  const present = {
    "work.idempotency": services.idempotency !== undefined,
    "work.approval_or_drafts": services.approval !== undefined || services.drafts !== undefined,
    "work.recipients": services.recipients !== undefined,
    "work.outbound": services.outbound !== undefined,
  } as const;
  const outbound = prism.config.connectors?.outbound;
  const missing = new Set<string>();
  const served = new Map<string, WriteToolBinding>();
  for (const [name, binding] of bindings) {
    const unmet = writeToolRequirements(name, mode, outbound)?.filter((need) => !present[need]) ?? [];
    for (const need of unmet) missing.add(need === "work.approval_or_drafts" ? "work.approval or work.drafts" : need);
    if (unmet.length === 0) served.set(name, binding);
  }
  const dropped = bindings.size - served.size;
  if (dropped > 0) {
    const tail = served.size === 0 ? "registering read tools only" : "registering the write tools they allow";
    prism.status.note(
      "info",
      `work: connector write tools need the host services ${[...missing].join(", ")}; ${tail} (${dropped} write tools dropped)`,
    );
  }
  return served;
}

/** Say why the download tools are missing: without the host's scan every download would be refused. */
function noteUnscannedDownloads(prism: Prism, { microsoft365, googleWorkspace, scanInbound }: WorkToolsOptions): void {
  if (scanInbound) return;
  const dropped = [
    ...(microsoft365?.allowedOps.has("mail.attachment.get") ? ["m365_mail_attachment_get"] : []),
    ...(microsoft365?.allowedOps.has("file.get") ? ["m365_file_get"] : []),
    ...(googleWorkspace?.allowedOps.has("mail.attachment.get") ? ["gws_mail_attachment_get"] : []),
    ...(googleWorkspace?.allowedOps.has("file.get") ? ["gws_file_get"] : []),
  ];
  if (dropped.length === 0) return;
  prism.status.note("info", `work: ${dropped.join(", ")} need the host service work.scanInbound; not registering them`);
}

/** Register the connector tools the host's services allow, with the approval mode's hooks and the audit observer. */
export function registerConnectorTools(prism: Prism, connectors: WorkToolsOptions, services: ConnectorServices): void {
  const mode = prism.config.connectors?.approval ?? "service";
  noteUnscannedDownloads(prism, connectors);
  const writes = servedWriteTools(prism, writeToolBindings(connectors), services, mode);
  const runtime = writes.size > 0 ? registerWriteHooks(prism, writes, connectors, mode) : {};
  for (const tool of connectorTools(connectors, writes, runtime)) prism.tools.register(tool);
  if (mode === "kernel" && writes.size > 0) {
    const ignored = [...(services.approval ? ["work.approval"] : []), ...(services.idempotency ? ["work.idempotency"] : [])];
    const tail = ignored.length > 0 ? `; ignoring the host services ${ignored.join(", ")}` : "";
    prism.status.note("info", `work: connector writes are approved by the kernel's ask and need agent ownership and an effectStore${tail}`);
  }
}
