import { isRecord } from "@arnilo/prism/util";
import { DEFAULT_REMOTE_TIMEOUT_MS, MAX_GCP_RESPONSE_BYTES } from "../limits.js";
import { crc32c } from "./crc32c.js";
import { requestJson, withStepTimeout } from "./http.js";
import { lazyModule } from "./lazy-module.js";
import { pickFromText, RemoteSecretError, type SecretBackend } from "./types.js";

/** `backends.gcp`. Credentials are Google's Application Default Credentials; Prism passes none. */
export interface GcpBackendConfig {
  /** Project id or number that owns the secrets. */
  readonly project: string;
  /** Timeout of the token step and of the read. Defaults to 10,000. */
  readonly timeoutMs?: number;
}

type AccessToken = string | null | undefined;

/** The slice of `google-auth-library` the package uses. Some versions answer the token inside an object. */
export interface GoogleAuthModule {
  readonly GoogleAuth: new (options: {
    readonly scopes: string;
  }) => { getAccessToken(): Promise<AccessToken | { readonly token?: AccessToken }> };
}
export type GoogleAuthLoader = () => Promise<GoogleAuthModule>;

const loadGoogleAuth: GoogleAuthLoader = async () => (await import("google-auth-library" as string)) as GoogleAuthModule;
const SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const ENDPOINT = "https://secretmanager.googleapis.com";

export interface GcpBackendOptions {
  readonly load?: GoogleAuthLoader;
  /** Test seam: a loopback stand-in for the Secret Manager endpoint. */
  readonly endpoint?: string;
}

/** The secret bytes, after the check against the checksum the service stores with every version. */
function decodePayload(body: unknown): string {
  const payload = isRecord(body) ? body.payload : undefined;
  if (!isRecord(payload) || typeof payload.data !== "string") throw new RemoteSecretError("the answer holds no secret");
  const bytes = Buffer.from(payload.data, "base64");
  if (String(crc32c(bytes)) !== String(payload.dataCrc32c)) throw new RemoteSecretError("the payload checksum does not match");
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new RemoteSecretError("the secret is not UTF-8 text");
  }
}

/** Google Secret Manager over its REST API; `google-auth-library` gives the access token and is loaded on the first read. */
export function createGcpBackend(config: GcpBackendConfig, options: GcpBackendOptions = {}): SecretBackend {
  const library = lazyModule("google-auth-library", options.load ?? loadGoogleAuth);
  const timeoutMs = config.timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS;
  let auth: InstanceType<GoogleAuthModule["GoogleAuth"]> | undefined;

  async function accessToken(signal: AbortSignal): Promise<string> {
    const { GoogleAuth } = await library();
    let token: AccessToken;
    try {
      auth ??= new GoogleAuth({ scopes: SCOPE });
      const client = auth;
      const answer = await withStepTimeout(signal, timeoutMs, async () => client.getAccessToken());
      token = typeof answer === "string" ? answer : answer?.token;
    } catch (error) {
      if (error instanceof RemoteSecretError) throw error;
      throw new RemoteSecretError("Google credentials could not be loaded");
    }
    if (!token) throw new RemoteSecretError("Google credentials gave no access token");
    return token;
  }

  return {
    check(location) {
      if (!/^[A-Za-z0-9_-]{1,255}$/.test(location.path)) return "path must be a secret id: letters, digits, - and _";
      if (location.version !== undefined && !/^[A-Za-z0-9_-]+$/.test(location.version)) return "version must be a number or an alias";
      return undefined;
    },
    async read(location, signal) {
      const token = await accessToken(signal);
      const [project, secret, version] = [config.project, location.path, location.version ?? "latest"].map(encodeURIComponent);
      const answer = await requestJson(
        new URL(`${options.endpoint ?? ENDPOINT}/v1/projects/${project}/secrets/${secret}/versions/${version}:access`),
        { headers: { Authorization: `Bearer ${token}` } },
        { signal, timeoutMs, maxResponseBytes: MAX_GCP_RESPONSE_BYTES, allowLoopback: options.endpoint !== undefined },
      );
      if (answer.status !== 200) throw new RemoteSecretError(`HTTP ${answer.status}`);
      return pickFromText(decodePayload(answer.body), location.field);
    },
  };
}
