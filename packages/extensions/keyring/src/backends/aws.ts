import { DEFAULT_REMOTE_TIMEOUT_MS } from "../limits.js";
import { withStepTimeout } from "./http.js";
import { lazyModule } from "./lazy-module.js";
import { pickFromText, RemoteSecretError, type SecretBackend } from "./types.js";

/** `backends.aws`. Credentials come from the AWS SDK's default chain; Prism passes none. */
export interface AwsBackendConfig {
  readonly region: string;
  /** Named profile of the shared AWS config files. */
  readonly profile?: string;
  /** Timeout of each read. Defaults to 10,000. */
  readonly timeoutMs?: number;
}

interface AwsClient {
  send(
    command: unknown,
    options?: { readonly abortSignal?: AbortSignal },
  ): Promise<{ readonly SecretString?: string; readonly SecretBinary?: unknown }>;
  destroy?(): void;
}

/** The slice of `@aws-sdk/client-secrets-manager` the package uses. */
export interface AwsSecretsManagerModule {
  readonly SecretsManagerClient: new (config: { readonly region: string; readonly profile?: string }) => AwsClient;
  readonly GetSecretValueCommand: new (input: { readonly SecretId: string; readonly VersionStage: string }) => unknown;
}
export type AwsSecretsManagerLoader = () => Promise<AwsSecretsManagerModule>;

const AWS_SDK = "@aws-sdk/client-secrets-manager";
const loadAwsSdk: AwsSecretsManagerLoader = async () =>
  (await import("@aws-sdk/client-secrets-manager" as string)) as AwsSecretsManagerModule;

/** The SDK's error names are class names; anything else is not repeated in a note. */
function errorName(error: unknown): string {
  const name = error instanceof Error ? error.name : "";
  return /^[A-Za-z]{1,64}$/.test(name) ? name : "unknown error";
}

/** AWS Secrets Manager through the AWS SDK, which is loaded on the first read. */
export function createAwsBackend(config: AwsBackendConfig, load: AwsSecretsManagerLoader = loadAwsSdk): SecretBackend {
  const sdk = lazyModule(AWS_SDK, load);
  let client: AwsClient | undefined;
  return {
    check: () => undefined,
    async read(location, signal) {
      const { SecretsManagerClient, GetSecretValueCommand } = await sdk();
      signal.throwIfAborted();
      let answer: Awaited<ReturnType<AwsClient["send"]>>;
      try {
        client ??= new SecretsManagerClient({
          region: config.region,
          ...(config.profile !== undefined ? { profile: config.profile } : {}),
        });
        const active = client;
        const command = new GetSecretValueCommand({ SecretId: location.path, VersionStage: location.version ?? "AWSCURRENT" });
        answer = await withStepTimeout(signal, config.timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS, (abortSignal) =>
          active.send(command, { abortSignal }),
        );
      } catch (error) {
        if (error instanceof RemoteSecretError) throw error;
        throw new RemoteSecretError(`the AWS SDK failed with ${errorName(error)}`);
      }
      if (answer.SecretString === undefined) throw new RemoteSecretError("the secret is binary; only SecretString is supported");
      return pickFromText(answer.SecretString, location.field);
    },
    dispose() {
      client?.destroy?.();
      client = undefined;
    },
  };
}
