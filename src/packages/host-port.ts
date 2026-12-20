import type { CredentialResolver } from "../contracts.js";
import { redactUiText, requestHostUi } from "../host/response.js";
import type {
  HostPort,
  HostUiRequest,
  HostUiRequestKind,
  HostUiResponse,
  HostUiSecretRequest,
  HostUiTerminalRequest,
} from "../host/types.js";
import { type Capability, requireCapability } from "./capabilities.js";
import { PackageLoadError } from "./errors.js";
import { SECRET_REF } from "./schema.js";

export interface HostPortContext {
  readonly hostUi: HostPort["ui"] | undefined;
  /** Declared capabilities per package. An owner absent from the map (`host`, `kernel`) is unrestricted. */
  readonly capabilitiesOf: ReadonlyMap<string, ReadonlySet<Capability>>;
  /** The credentials slot, resolved on use. */
  readonly credentials: () => CredentialResolver;
  /** The agent's redactor, run-resolved secrets included. */
  readonly redact: (text: string) => string;
  /** Values resolved through credentials: a captured secret joins them. */
  readonly secrets: string[];
}

/** The host port as each package sees it: `host-ui` is checked against its capabilities and requests are stamped. */
export function createHostFor(ctx: HostPortContext): (owner: string, sessionId?: string) => HostPort {
  const { hostUi, redact, secrets } = ctx;

  /**
   * A `secret` request (roadmap §2.3): the host captures the value, the kernel stores it at `ref`
   * through the credentials slot, and the package gets `answered` with no value. Fails closed three
   * ways: a non-ref `ref` throws before the host is asked, a slot without `store` answers
   * `unavailable`, and the stored value joins `secrets` so this run's own events and errors mask it.
   */
  const askSecret = async (
    owner: string,
    request: HostUiSecretRequest,
    sessionId: string | undefined,
  ): Promise<HostUiResponse<"secret">> => {
    if (!SECRET_REF.test(request.ref)) {
      throw new PackageLoadError(
        "invalid_secret_ref",
        `host.ui secret ref must be an env: or keyring: ref, not "${request.ref.slice(0, 64)}".`,
        {
          package: owner,
        },
      );
    }
    if (!hostUi) return { status: "unavailable" };
    const resolver = ctx.credentials();
    if (!resolver.store) return { status: "unavailable" };
    const response = await requestHostUi(hostUi, redactUiText({ ...request, package: owner, sessionId }, redact));
    if (response.status !== "answered") return response;
    const value = response.value;
    if (value !== undefined && value !== "") {
      await resolver.store(request.ref, { type: "api_key", value }, { package: owner });
      if (!secrets.includes(value)) secrets.push(value);
    }
    return { status: "answered", value: undefined };
  };

  /** A terminal's env reaches the host's shell: a credential ref (or a non-string) there fails closed. */
  const assertTerminalEnv = (owner: string, request: HostUiTerminalRequest): void => {
    for (const [name, value] of Object.entries(request.env ?? {})) {
      if (typeof value !== "string" || /^(env|keyring):/.test(value)) {
        throw new PackageLoadError(
          "terminal_env_secret",
          `host.ui terminal env ${name} must be a plain non-secret string, not a credential ref.`,
          {
            package: owner,
          },
        );
      }
    }
  };

  return (owner: string, sessionId?: string): HostPort => {
    const declared = ctx.capabilitiesOf.get(owner);
    return {
      ui: {
        async request<K extends HostUiRequestKind>(request: Extract<HostUiRequest, { kind: K }>): Promise<HostUiResponse<K>> {
          if (declared) requireCapability(owner, declared, "host-ui", "host.ui.request");
          const kind = (request as HostUiRequest).kind;
          if (kind === "secret") return askSecret(owner, request as HostUiSecretRequest, sessionId) as unknown as HostUiResponse<K>;
          if (kind === "terminal") assertTerminalEnv(owner, request as HostUiTerminalRequest);
          if (!hostUi) return { status: "unavailable" };
          // `package` and `sessionId` are kernel-set: a package cannot name another package or session.
          // Display text passes the agent's redactor (run-resolved secrets included); data is kept.
          const response = await requestHostUi(
            hostUi,
            redactUiText({ ...request, package: owner, sessionId } as Extract<HostUiRequest, { kind: K }>, redact),
          );
          // The terminal's I/O never reaches a package: only the exit code is forwarded, whatever the host returned.
          if (kind === "terminal" && response.status === "answered") {
            const exitCode = (response.value as { exitCode?: unknown } | undefined)?.exitCode;
            if (typeof exitCode !== "number" || !Number.isInteger(exitCode)) return { status: "unavailable" };
            return { status: "answered", value: { exitCode } } as unknown as HostUiResponse<K>;
          }
          return response;
        },
      },
    };
  };
}
