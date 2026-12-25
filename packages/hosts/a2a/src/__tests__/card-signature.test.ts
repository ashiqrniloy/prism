import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, type JsonWebKey, type KeyObject, sign, verify } from "node:crypto";
import { type Agent, createAgent, createMemorySessionStore } from "@arnilo/prism";
import { canonicalCard, parseTrustedKeys, signAgentCard, verifyAgentCard } from "../card-signature.js";
import { canonicalJson } from "../codec.js";
import {
  A2A_CARD_PATH,
  type A2AAgentCard,
  type A2AClientError,
  A2AConfigError,
  type ConnectA2AOptions,
  connectA2A,
  PRISM_DECISIONS_EXTENSION,
  serveA2A,
} from "../index.js";

const KID = "peer-2026";
const KEY_REF = "env:PRISM_A2A_SIGNATURE_TEST_KEY";

interface Pair {
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
  readonly pem: string;
  readonly jwk: JsonWebKey;
}

function keyPair(): Pair {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return {
    privateKey,
    publicKey,
    pem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    jwk: publicKey.export({ format: "jwk" }),
  };
}

const peerKey = keyPair();
const trustedKeys = [{ kid: KID, jwk: peerKey.jwk }];

function cardFor(url: string): A2AAgentCard {
  return {
    name: "Reviewer",
    description: "Reviews diffs.",
    version: "1.0.0",
    supportedInterfaces: [{ url, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: [{ id: "review", name: "Review", description: "Reviews a diff.", tags: ["code"] }],
    capabilities: { streaming: true },
  };
}

/** Signs with any header over the literal card, as a peer that is not `serveA2A` might. */
function signLiteral(card: A2AAgentCard, header: Record<string, unknown>, key: KeyObject = peerKey.privateKey): A2AAgentCard {
  const protectedHeader = Buffer.from(JSON.stringify(header)).toString("base64url");
  const payload = Buffer.from(canonicalJson(card)).toString("base64url");
  const signature = sign("sha256", Buffer.from(`${protectedHeader}.${payload}`), { key, dsaEncoding: "ieee-p1363" });
  return { ...card, signatures: [{ protected: protectedHeader, signature: signature.toString("base64url") }] };
}

const servers: { stop(closeActive: boolean): unknown }[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

/** A loopback peer serving `card(base)`; `requests` lists the path of every request it gets. */
function cardPeer(card: (base: string) => A2AAgentCard): { url: string; requests: string[] } {
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { origin, pathname } = new URL(request.url);
      requests.push(pathname);
      return pathname === A2A_CARD_PATH ? Response.json(card(origin)) : new Response(null, { status: 404 });
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}/`, requests };
}

const connect = (url: string, options: ConnectA2AOptions = { trustedKeys }) => connectA2A({ url }, { allowLoopback: true, ...options });
const refused = (error: unknown) => (error as A2AClientError).code === "a2a_card_signature";
const statusNotes = (agent: Agent) => agent.inspect().statusNotes;

function idleAgent(): Promise<Agent> {
  return createAgent({ id: "signed", model: { provider: "mock", model: "mock" }, slots: { store: createMemorySessionStore() } });
}

async function servedCard(card: A2AAgentCard): Promise<A2AAgentCard> {
  process.env.PRISM_A2A_SIGNATURE_TEST_KEY = peerKey.pem;
  try {
    const handle = serveA2A(await idleAgent(), { card, authorize: () => false, signing: { key: KEY_REF, keyId: KID } });
    const url = new URL(A2A_CARD_PATH, card.supportedInterfaces[0]?.url);
    return (await (await handle(new Request(url))).json()) as A2AAgentCard;
  } finally {
    delete process.env.PRISM_A2A_SIGNATURE_TEST_KEY;
  }
}

describe("A2A card signatures", () => {
  it("modified_signed_card_is_refused_with_pinned_keys", async () => {
    const peer = cardPeer((base) => {
      const signed = signAgentCard(cardFor(`${base}/a2a`), peerKey.pem, KID);
      return { ...signed, supportedInterfaces: [{ url: `${base}/elsewhere`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }] };
    });
    await assert.rejects(connect(peer.url), refused);
    assert.deepEqual(peer.requests, [A2A_CARD_PATH], "only the card was requested");
  });

  it("served_card_signature_verifies_over_the_spec_canonical_form", async () => {
    const url = "https://agents.example.test/a2a";
    const served = await servedCard({ ...cardFor(url), securityRequirements: [] });
    // The canonical card written out by hand from the spec's rules: no `required: false`, no empty lists.
    const expected = {
      name: "Reviewer",
      description: "Reviews diffs.",
      version: "1.0.0",
      supportedInterfaces: [{ url, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
      defaultInputModes: ["text/plain"],
      defaultOutputModes: ["text/plain"],
      skills: [{ id: "review", name: "Review", description: "Reviews a diff.", tags: ["code"] }],
      capabilities: {
        streaming: true,
        pushNotifications: false,
        extendedAgentCard: false,
        extensions: [
          {
            uri: PRISM_DECISIONS_EXTENSION,
            description: "Answers TASK_STATE_INPUT_REQUIRED: a data part { decisions: [{ approvalId, outcome }] } resumes the task.",
          },
        ],
      },
    };
    const signature = served.signatures?.[0];
    assert.ok(signature);
    const input = `${signature.protected}.${Buffer.from(canonicalJson(expected)).toString("base64url")}`;
    assert.equal(
      verify(
        "sha256",
        Buffer.from(input),
        { key: peerKey.publicKey, dsaEncoding: "ieee-p1363" },
        Buffer.from(signature.signature, "base64url"),
      ),
      true,
    );
  });

  it("canonical_card_follows_the_spec_field_rules", () => {
    // The example of spec §8.4.1.
    const example = {
      name: "Example Agent",
      description: "",
      capabilities: { streaming: false, pushNotifications: false, extensions: [] },
      skills: [],
    };
    assert.equal(
      canonicalJson(canonicalCard(example as unknown as A2AAgentCard)),
      '{"capabilities":{"pushNotifications":false,"streaming":false},"description":"","name":"Example Agent","skills":[]}',
    );
    const nested = {
      supportedInterfaces: [{ url: "", protocolBinding: "JSONRPC", protocolVersion: "1.0", tenant: "" }],
      iconUrl: "",
      documentationUrl: null,
      capabilities: { extensions: [{ uri: "u", description: "", required: false, params: { note: "", on: false, list: [] } }] },
      securitySchemes: {
        mtls: { mtlsSecurityScheme: { description: "" } },
        oauth: { oauth2SecurityScheme: { flows: { clientCredentials: { tokenUrl: "", refreshUrl: "", scopes: {} } } } },
      },
      securityRequirements: [{ schemes: { mtls: { list: [] } } }],
      skills: [{ id: "s", name: "", description: "", tags: [], examples: [], inputModes: [], outputModes: [], securityRequirements: [] }],
      futureField: false,
    };
    assert.deepEqual(canonicalCard(nested as unknown as A2AAgentCard), {
      supportedInterfaces: [{ url: "", protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
      iconUrl: "",
      capabilities: { extensions: [{ uri: "u", params: { note: "", on: false, list: [] } }] },
      securitySchemes: {
        mtls: { mtlsSecurityScheme: {} },
        oauth: { oauth2SecurityScheme: { flows: { clientCredentials: { tokenUrl: "", scopes: {} } } } },
      },
      securityRequirements: [{ schemes: { mtls: {} } }],
      skills: [{ id: "s", name: "", description: "", tags: [] }],
      futureField: false,
    } as never);
  });

  it("card_signed_by_serve_a2a_verifies", async () => {
    const card = await servedCard(cardFor("http://127.0.0.1:9/a2a"));
    const agent = await connectA2A({ url: "http://127.0.0.1:9/", card }, { allowLoopback: true, trustedKeys });
    assert.deepEqual(statusNotes(agent), []);
    await agent.dispose();
  });

  it("card_signed_over_the_literal_form_still_verifies", async () => {
    const peer = cardPeer((base) =>
      signLiteral(
        { ...cardFor(`${base}/a2a`), capabilities: { streaming: true, extensions: [{ uri: PRISM_DECISIONS_EXTENSION, required: false }] } },
        { alg: "ES256", kid: KID, typ: "JOSE" },
      ),
    );
    const agent = await connect(peer.url);
    assert.deepEqual(statusNotes(agent), []);
    await agent.dispose();
  });

  it("one_valid_signature_among_several_is_enough", async () => {
    const other = keyPair();
    const peer = cardPeer((base) => {
      const card = cardFor(`${base}/a2a`);
      const signatures = [
        ...(signAgentCard(card, other.pem, "retired").signatures ?? []),
        ...(signAgentCard(card, peerKey.pem, KID).signatures ?? []),
      ];
      return { ...card, signatures };
    });
    const agent = await connect(peer.url);
    assert.deepEqual(statusNotes(agent), []);
    await agent.dispose();
  });

  it("unsigned_card_is_refused_when_keys_are_pinned", async () => {
    const peer = cardPeer((base) => cardFor(`${base}/a2a`));
    await assert.rejects(connect(peer.url), refused);
    // A card the host supplies gets the same check.
    await assert.rejects(connectA2A({ url: peer.url, card: cardFor(`${peer.url}a2a`) }, { allowLoopback: true, trustedKeys }), refused);
    const agent = await connect(peer.url, { trustedKeys, requireSignedCard: false });
    assert.deepEqual(statusNotes(agent), ["card signature not verified"]);
    await agent.dispose();
  });

  it("unknown_kid_is_refused", async () => {
    const peer = cardPeer((base) => signAgentCard(cardFor(`${base}/a2a`), peerKey.pem, "another-key"));
    await assert.rejects(connect(peer.url), refused);
  });

  it("signature_from_another_key_under_a_trusted_kid_is_refused", async () => {
    const peer = cardPeer((base) => signAgentCard(cardFor(`${base}/a2a`), keyPair().pem, KID));
    await assert.rejects(connect(peer.url), refused);
  });

  it("non_es256_alg_is_refused", async () => {
    for (const header of [
      { alg: "ES384", kid: KID, typ: "JOSE" },
      { alg: "none", kid: KID },
      { alg: "ES256", kid: KID, crit: ["exp"], exp: 1 },
    ]) {
      const peer = cardPeer((base) => signLiteral(cardFor(`${base}/a2a`), header));
      await assert.rejects(connect(peer.url), refused, JSON.stringify(header));
    }
  });

  it("many_signatures_do_not_encode_the_card_again", () => {
    const protectedHeader = Buffer.from(JSON.stringify({ alg: "ES256", kid: KID })).toString("base64url");
    const reads = (signatures: number): number => {
      let count = 0;
      const unknown = {
        get value() {
          count += 1;
          return "x";
        },
      };
      const card = {
        ...cardFor("https://peer.example/a2a"),
        unknown,
        signatures: Array.from({ length: signatures }, () => ({ protected: protectedHeader, signature: "AAAA" })),
      } as A2AAgentCard;
      assert.equal(verifyAgentCard(card, parseTrustedKeys(trustedKeys)), false);
      return count;
    };
    assert.ok(reads(1) > 0);
    assert.equal(reads(16), reads(1));
  });

  it("jku_header_is_never_fetched", async () => {
    const attacker = keyPair();
    const peer = cardPeer((base) =>
      signLiteral(
        cardFor(`${base}/a2a`),
        { alg: "ES256", kid: "attacker", typ: "JOSE", jku: `${base}/jwks.json`, x5u: `${base}/cert.pem` },
        attacker.privateKey,
      ),
    );
    await assert.rejects(connect(peer.url), refused);
    assert.deepEqual(peer.requests, [A2A_CARD_PATH]);
  });

  it("without_trusted_keys_the_card_is_accepted_and_noted", async () => {
    const peer = cardPeer((base) => signAgentCard(cardFor(`${base}/a2a`), peerKey.pem, KID));
    const agent = await connect(peer.url, {});
    assert.deepEqual(statusNotes(agent), ["card signature not verified"]);
    await agent.dispose();
  });

  it("unusable_trusted_keys_fail_before_any_request", async () => {
    const peer = cardPeer((base) => cardFor(`${base}/a2a`));
    const p384 = generateKeyPairSync("ec", { namedCurve: "P-384" }).publicKey.export({ format: "jwk" });
    const bad: ConnectA2AOptions[] = [
      { trustedKeys: [] },
      { trustedKeys: [{ kid: "", jwk: peerKey.jwk }] },
      { trustedKeys: [{ kid: KID, jwk: p384 }] },
      { trustedKeys: [{ kid: KID, jwk: { kty: "EC", crv: "P-256", x: "AA", y: "AA" } }] },
      { trustedKeys: [{ kid: KID, jwk: peerKey.privateKey.export({ format: "jwk" }) }] },
      { requireSignedCard: true },
    ];
    for (const options of bad) await assert.rejects(connect(peer.url, options), A2AConfigError);
    assert.deepEqual(peer.requests, []);
  });
});
