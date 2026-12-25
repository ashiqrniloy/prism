import { createPrivateKey, createPublicKey, type JsonWebKey, type KeyObject, sign, verify } from "node:crypto";
import { isRecord } from "@arnilo/prism/util";
import type { A2AAgentCard } from "./card.js";
import { canonicalJson } from "./codec.js";
import { A2AConfigError } from "./errors.js";

/** A peer's card-signing key the host pins: the `kid` its signatures name, and its EC P-256 public key. */
export interface A2ATrustedKey {
  readonly kid: string;
  readonly jwk: JsonWebKey;
}

/** A pinned key, parsed once per connection. */
export interface PinnedKey {
  readonly kid: string;
  readonly key: KeyObject;
}

/** Signatures of one card that are checked; the card comes from the peer. */
const MAX_SIGNATURES = 16;

/**
 * How a field takes part in the canonical card (A2A 1.0.1 §8.4.1, field rules from `a2a.proto`). `drop`: neither
 * `REQUIRED` nor `optional`, so an empty string, `false`, an empty list or an empty map is left out. Every other
 * field, an unknown one included, stays as sent. `of` / `each` / `values` name the message inside a field, a list
 * or a map.
 */
interface FieldRule {
  readonly drop?: true;
  readonly of?: MessageRule;
  readonly each?: MessageRule;
  readonly values?: MessageRule;
}
type MessageRule = Readonly<Record<string, FieldRule>>;

const DROP: FieldRule = { drop: true };
const DESCRIBED: MessageRule = { description: DROP };
const SECURITY_REQUIREMENTS: FieldRule = { drop: true, each: { schemes: { drop: true, values: { list: DROP } } } };
const OAUTH_FLOWS: MessageRule = {
  authorizationCode: { of: { refreshUrl: DROP, pkceRequired: DROP } },
  clientCredentials: { of: { refreshUrl: DROP } },
  implicit: { of: { authorizationUrl: DROP, refreshUrl: DROP, scopes: DROP } },
  password: { of: { tokenUrl: DROP, refreshUrl: DROP, scopes: DROP } },
  deviceCode: { of: { refreshUrl: DROP } },
};
const SECURITY_SCHEME: MessageRule = {
  apiKeySecurityScheme: { of: DESCRIBED },
  httpAuthSecurityScheme: { of: { ...DESCRIBED, bearerFormat: DROP } },
  oauth2SecurityScheme: { of: { ...DESCRIBED, flows: { of: OAUTH_FLOWS }, oauth2MetadataUrl: DROP } },
  openIdConnectSecurityScheme: { of: DESCRIBED },
  mtlsSecurityScheme: { of: DESCRIBED },
};
const CARD: MessageRule = {
  supportedInterfaces: { each: { tenant: DROP } },
  capabilities: { of: { extensions: { drop: true, each: { uri: DROP, description: DROP, required: DROP } } } },
  securitySchemes: { drop: true, values: SECURITY_SCHEME },
  securityRequirements: SECURITY_REQUIREMENTS,
  skills: { each: { examples: DROP, inputModes: DROP, outputModes: DROP, securityRequirements: SECURITY_REQUIREMENTS } },
};

function isDefault(value: unknown): boolean {
  if (value === "" || value === false) return true;
  if (Array.isArray(value)) return value.length === 0;
  return isRecord(value) && Object.keys(value).length === 0;
}

function pruneField(value: unknown, rule: FieldRule): unknown {
  const { of, each, values } = rule;
  if (of) return pruneMessage(value, of);
  if (each && Array.isArray(value)) return value.map((item) => pruneMessage(item, each));
  if (values && isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, pruneMessage(item, values)]));
  }
  return value;
}

function pruneMessage(value: unknown, message: MessageRule): unknown {
  if (!isRecord(value)) return value;
  const fields: [string, unknown][] = [];
  for (const [name, field] of Object.entries(value)) {
    // ProtoJSON reads null as "not set".
    if (field === undefined || field === null) continue;
    const rule = Object.hasOwn(message, name) ? message[name] : undefined;
    if (rule?.drop && isDefault(field)) continue;
    fields.push([name, rule ? pruneField(field, rule) : field]);
  }
  return Object.fromEntries(fields);
}

/** The card as the spec signs it: without `signatures`, and without fields at a default value the spec omits. */
export function canonicalCard(card: A2AAgentCard): Omit<A2AAgentCard, "signatures"> {
  return pruneMessage(withoutSignatures(card), CARD) as Omit<A2AAgentCard, "signatures">;
}

function withoutSignatures(card: A2AAgentCard): Omit<A2AAgentCard, "signatures"> {
  const { signatures: _drop, ...unsigned } = card;
  return unsigned;
}

/** The JWS payload of a card: its RFC 8785 form, base64url. */
function payloadOf(card: Omit<A2AAgentCard, "signatures">): string {
  return Buffer.from(canonicalJson(card)).toString("base64url");
}

/**
 * Appends one detached JWS (ES256, `typ: JOSE`) over the RFC 8785 form of {@link canonicalCard}. The signed card
 * is returned in that form, so a verifier that skips the default-value step reads the same bytes.
 * `privateKeyPem` is a PKCS#8 P-256 key resolved from a ref; it never leaves this function.
 */
export function signAgentCard(card: A2AAgentCard, privateKeyPem: string, keyId: string): A2AAgentCard {
  const unsigned = canonicalCard(card);
  const header = Buffer.from(canonicalJson({ alg: "ES256", kid: keyId, typ: "JOSE" })).toString("base64url");
  let signature: Buffer;
  try {
    const key = createPrivateKey(privateKeyPem);
    if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new Error("not P-256");
    signature = sign("sha256", Buffer.from(`${header}.${payloadOf(unsigned)}`), { key, dsaEncoding: "ieee-p1363" });
  } catch {
    throw new A2AConfigError("card signing key must be a PKCS#8 P-256 private key");
  }
  return { ...unsigned, signatures: [{ protected: header, signature: signature.toString("base64url") }] };
}

/** Parses the host's pinned keys. A key that is not an EC P-256 public JWK throws. */
export function parseTrustedKeys(keys: readonly A2ATrustedKey[]): readonly PinnedKey[] {
  if (!Array.isArray(keys) || keys.length === 0) throw new A2AConfigError("trustedKeys must list at least one key");
  return keys.map(({ kid, jwk }) => {
    if (typeof kid !== "string" || kid.length === 0) throw new A2AConfigError("trustedKeys entries need a kid");
    if (!isRecord(jwk) || jwk.kty !== "EC" || jwk.crv !== "P-256" || jwk.d !== undefined) {
      throw new A2AConfigError("trustedKeys entries must be EC P-256 public keys");
    }
    try {
      return { kid, key: createPublicKey({ key: { kty: "EC", crv: "P-256", x: jwk.x as string, y: jwk.y as string }, format: "jwk" }) };
    } catch {
      throw new A2AConfigError("trustedKeys entries must be EC P-256 public keys");
    }
  });
}

/** The `kid` of an ES256 protected header, or `undefined` for a header this verifier does not accept. */
function es256KeyId(protectedHeader: string): string | undefined {
  let header: unknown;
  try {
    header = JSON.parse(Buffer.from(protectedHeader, "base64url").toString());
  } catch {
    return undefined;
  }
  // `crit` names extensions a verifier must understand (RFC 7515 §4.1.11); none are known here.
  if (!isRecord(header) || header.alg !== "ES256" || header.crit !== undefined) return undefined;
  return typeof header.kid === "string" ? header.kid : undefined;
}

/**
 * True when one of the card's signatures is a valid ES256 JWS from a pinned key. Keys come only from the host: a
 * `jku` or `x5u` header is ignored and never fetched. The literal form is tried after the spec's canonical form,
 * because `serveA2A` signed that one before it followed the default-value rule; it covers every field too.
 */
export function verifyAgentCard(card: A2AAgentCard, trustedKeys: readonly PinnedKey[]): boolean {
  const signatures: unknown = card.signatures;
  if (!Array.isArray(signatures)) return false;
  try {
    // Once per form, not per signature: the card is not trusted yet and may be large.
    const payloads = new Set([payloadOf(canonicalCard(card)), payloadOf(withoutSignatures(card))]);
    for (const entry of signatures.slice(0, MAX_SIGNATURES)) {
      if (!isRecord(entry) || typeof entry.protected !== "string" || typeof entry.signature !== "string") continue;
      const kid = es256KeyId(entry.protected);
      const signature = Buffer.from(entry.signature, "base64url");
      for (const pinned of trustedKeys) {
        if (pinned.kid !== kid) continue;
        for (const payload of payloads) {
          const input = Buffer.from(`${entry.protected}.${payload}`);
          if (verify("sha256", input, { key: pinned.key, dsaEncoding: "ieee-p1363" }, signature)) return true;
        }
      }
    }
  } catch {
    // A card with no canonical form (nested too deep, or not JSON) has no verifiable signature.
  }
  return false;
}
