import { createHmac, timingSafeEqual } from "node:crypto";
import { resolveTokenRef } from "@arnilo/prism-hosts/kit";
import { OpenAIHostConfigError } from "./errors.js";

/** The stored response an id names. */
export interface ResponseRef {
  readonly sessionId: string;
  readonly runId: string;
  /** A run that waited for approvals has one response per part: 0 up to the first wait, 1 after it, and so on. */
  readonly part: number;
  /** The model id the client asked for. */
  readonly model: string;
}

const PREFIX = "resp_";
const TAG_BYTES = 32;
const MIN_KEY_CHARS = 32;

/**
 * Response ids that carry their own reference, tagged with the host's key and the caller they were made for.
 * Nothing is stored for an id, and one that was changed or belongs to another caller does not decode.
 */
export class ResponseIds {
  readonly #ref: string;
  #key: string | undefined;

  constructor(ref: string | undefined) {
    if (typeof ref !== "string") {
      throw new OpenAIHostConfigError("ERR_PRISM_OPENAI_CONFIG", "store: true needs responseIdKey, an env: or keyring: reference");
    }
    this.#ref = ref;
    // A keyring read is asynchronous; it happens on the first request.
    if (ref.startsWith("keyring:")) return;
    try {
      this.#accept(resolveTokenRef(ref) as string);
    } catch (error) {
      if (error instanceof OpenAIHostConfigError) throw error;
      throw new OpenAIHostConfigError("ERR_PRISM_OPENAI_CONFIG", "responseIdKey must be an env: or keyring: reference that is set");
    }
  }

  /** The key once it is read, for the redactor. */
  get secret(): string | undefined {
    return this.#key;
  }

  /** Reads the key when it is not read yet; a failed read is tried again on the next request. */
  async ready(): Promise<void> {
    if (this.#key === undefined) this.#accept(await resolveTokenRef(this.#ref));
  }

  encode(ref: ResponseRef, owner: string): string {
    const payload = Buffer.from(JSON.stringify([ref.sessionId, ref.runId, ref.part, ref.model]));
    return `${PREFIX}${Buffer.concat([this.#tag(payload, owner), payload]).toString("base64url")}`;
  }

  decode(id: string, owner: string): ResponseRef | undefined {
    if (!id.startsWith(PREFIX)) return undefined;
    const bytes = Buffer.from(id.slice(PREFIX.length), "base64url");
    // One spelling per id: base64url has spare bits, and Node's decoder skips characters it does not know.
    if (bytes.length <= TAG_BYTES || `${PREFIX}${bytes.toString("base64url")}` !== id) return undefined;
    const payload = bytes.subarray(TAG_BYTES);
    if (!timingSafeEqual(bytes.subarray(0, TAG_BYTES), this.#tag(payload, owner))) return undefined;
    const [sessionId, runId, part, model] = JSON.parse(payload.toString()) as [string, string, number, string];
    return { sessionId, runId, part, model };
  }

  #tag(payload: Buffer, owner: string): Buffer {
    if (this.#key === undefined) throw new Error("the response id key is not read yet");
    return createHmac("sha256", this.#key)
      .update(JSON.stringify(["prism-response-id", owner]))
      .update(payload)
      .digest();
  }

  #accept(key: string): void {
    if (key.length < MIN_KEY_CHARS) {
      throw new OpenAIHostConfigError("ERR_PRISM_OPENAI_CONFIG", `responseIdKey must hold at least ${MIN_KEY_CHARS} characters`);
    }
    this.#key = key;
  }
}
