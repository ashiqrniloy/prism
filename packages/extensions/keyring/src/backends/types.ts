import { isRecord } from "@arnilo/prism/util";

/** Where a remote name lives in its backend. */
export interface SecretLocation {
  /** Vault API path below `/v1/`, AWS secret name or ARN, or Google Cloud secret id. */
  readonly path: string;
  /** The key to take when the secret holds several values. */
  readonly field?: string;
  /** Vault KV v2 version number, AWS staging label, or Google Cloud version number or alias. */
  readonly version?: string;
}

/** A read-only secret manager. A failed read rejects with {@link RemoteSecretError}. */
export interface SecretBackend {
  /** Checked once at setup: why this location can never be read, in fixed text, or `undefined`. */
  check(location: SecretLocation): string | undefined;
  read(location: SecretLocation, signal: AbortSignal): Promise<string>;
  dispose?(): void;
}

/**
 * Why a remote read failed. `reason` goes into a status note, and a login token never joins the agent's
 * secret set, so it holds only fixed text, an HTTP status or an SDK error name: never a value, a token,
 * a response body or another error's message.
 */
export class RemoteSecretError extends Error {
  constructor(
    readonly reason: string,
    /** The same for every name of the backend and until restart, so it is noted once. */
    readonly permanent = false,
  ) {
    super(reason);
    this.name = "RemoteSecretError";
  }
}

/** The one text value of a key/value secret: `field`, or the only key there is. */
export function pickField(record: Readonly<Record<string, unknown>>, field: string | undefined): string {
  const [first, second] = Object.keys(record);
  const key = field ?? first;
  if (key === undefined) throw new RemoteSecretError("the secret is empty");
  if (field === undefined && second !== undefined) {
    throw new RemoteSecretError("the secret has several keys and no field is configured");
  }
  if (!Object.hasOwn(record, key)) throw new RemoteSecretError("the secret has no such field");
  return requireText(record[key]);
}

/** `field` of a text secret that holds a JSON object, or the whole text without `field`. */
export function pickFromText(text: unknown, field: string | undefined): string {
  if (field === undefined) return requireText(text);
  let parsed: unknown;
  try {
    parsed = JSON.parse(requireText(text));
  } catch (error) {
    if (error instanceof RemoteSecretError) throw error;
    throw new RemoteSecretError("field is configured but the secret is not JSON");
  }
  if (!isRecord(parsed)) throw new RemoteSecretError("field is configured but the secret is not a JSON object");
  return pickField(parsed, field);
}

function requireText(value: unknown): string {
  if (typeof value !== "string" || value === "") throw new RemoteSecretError("the value is not a non-empty string");
  return value;
}
