import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createAgent, definePackage, type PackageInput, type Secret } from "@arnilo/prism";
import { type AwsSecretsManagerModule, createAwsBackend } from "../backends/aws.js";
import { crc32c } from "../backends/crc32c.js";
import { createGcpBackend, type GoogleAuthModule } from "../backends/gcp.js";
import { RemoteSecretError } from "../backends/types.js";
import { type KeyringConfig, type KeyringPackageOptions, keyring } from "../index.js";

const VALUE = "remote-value-canary-0123456789";
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const never = new AbortController().signal;
const reasonIs = (reason: string) => (error: unknown) => {
  assert.ok(error instanceof RemoteSecretError);
  assert.equal(error.reason, reason);
  return true;
};

type SendResult = Awaited<ReturnType<InstanceType<AwsSecretsManagerModule["SecretsManagerClient"]>["send"]>>;

/** A stand-in for `@aws-sdk/client-secrets-manager` that records what it is given. */
function fakeAws(answer: (options?: { abortSignal?: AbortSignal }) => Promise<SendResult>) {
  const seen = { loads: 0, clients: [] as unknown[], commands: [] as unknown[], destroyed: 0 };
  const module: AwsSecretsManagerModule = {
    SecretsManagerClient: class {
      constructor(config: unknown) {
        seen.clients.push(config);
      }
      send(command: unknown, options?: { abortSignal?: AbortSignal }) {
        seen.commands.push((command as { input: unknown }).input);
        return answer(options);
      }
      destroy() {
        seen.destroyed += 1;
      }
    },
    GetSecretValueCommand: class {
      constructor(readonly input: unknown) {}
    },
  };
  const load = async () => {
    seen.loads += 1;
    return module;
  };
  return { seen, load };
}

function fakeGoogle(token: unknown = "ya29.access") {
  const seen = { loads: 0, options: [] as unknown[] };
  const module: GoogleAuthModule = {
    GoogleAuth: class {
      constructor(options: unknown) {
        seen.options.push(options);
      }
      async getAccessToken() {
        return token as string;
      }
    },
  };
  const load = async () => {
    seen.loads += 1;
    return module;
  };
  return { seen, load };
}

function fakeEndpoint(answer: () => Response) {
  const requests: { path: string; authorization: string | null }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      requests.push({ path: new URL(request.url).pathname, authorization: request.headers.get("authorization") });
      return answer();
    },
  });
  cleanups.push(() => server.stop(true));
  return { requests, endpoint: `http://127.0.0.1:${server.port}` };
}

function payload(text: string | Uint8Array, crc?: string) {
  const bytes = typeof text === "string" ? new TextEncoder().encode(text) : text;
  return Response.json({ payload: { data: Buffer.from(bytes).toString("base64"), dataCrc32c: crc ?? String(crc32c(bytes)) } });
}

/** Resolves refs through an agent over the keyring and returns its warn notes. */
async function openAgent(config: KeyringConfig & KeyringPackageOptions) {
  let resolve: ((ref: string) => Promise<Secret | undefined>) | undefined;
  const consumer = definePackage({
    name: "@test/consumer",
    version: "1.0.0",
    requires: { api: 3 },
    capabilities: ["credentials"],
    setup(prism) {
      resolve = async (ref) => prism.credentials.resolve(ref);
    },
  }) as PackageInput;
  const agent = await createAgent({ model: "mock/demo", packages: [keyring(config), consumer] });
  let open = true;
  const dispose = async () => {
    if (open) await agent.dispose();
    open = false;
  };
  cleanups.push(dispose);
  assert.ok(resolve);
  const notes = () => agent.inspect().statusNotes.flatMap((note) => (note.level === "warn" ? [note.message] : []));
  return { resolve, notes, dispose };
}

const REMOTE: KeyringConfig = {
  backend: "none",
  remote: {
    db: { backend: "aws", path: "prod/prism/db", field: "url" },
    db2: { backend: "aws", path: "prod/prism/db2" },
    kilo: { backend: "gcp", path: "kilo-key" },
  },
  backends: { aws: { region: "eu-west-1", profile: "prod" }, gcp: { project: "acme-prod" } },
};

describe("remote secrets: AWS and Google Cloud", () => {
  it("aws_secret_string_and_field_resolve", async () => {
    const aws = fakeAws(async () => ({ SecretString: JSON.stringify({ url: VALUE, user: "u" }) }));
    const { resolve, notes, dispose } = await openAgent({ ...REMOTE, loadAwsSecretsManager: aws.load });
    assert.equal((await resolve("keyring:db"))?.value, VALUE);
    assert.equal((await resolve("keyring:db2"))?.value, JSON.stringify({ url: VALUE, user: "u" }), "no field: the whole string");
    assert.deepEqual(aws.seen.clients, [{ region: "eu-west-1", profile: "prod" }], "one client, and no credentials from Prism");
    assert.deepEqual(aws.seen.commands[0], { SecretId: "prod/prism/db", VersionStage: "AWSCURRENT" });
    assert.deepEqual(notes(), []);
    await dispose();
    assert.equal(aws.seen.destroyed, 1);

    const staged = createAwsBackend({ region: "eu-west-1" }, aws.load);
    await staged.read({ path: "x", version: "AWSPREVIOUS" }, never);
    assert.deepEqual(aws.seen.commands.at(-1), { SecretId: "x", VersionStage: "AWSPREVIOUS" });
    const plain = createAwsBackend({ region: "eu-west-1" }, fakeAws(async () => ({ SecretString: `plain ${VALUE}` })).load);
    await assert.rejects(plain.read({ path: "x", field: "url" }, never), reasonIs("field is configured but the secret is not JSON"));
  });

  it("aws_secret_binary_is_refused", async () => {
    const aws = fakeAws(async () => ({ SecretBinary: new Uint8Array([1, 2]) }));
    await assert.rejects(
      createAwsBackend({ region: "eu-west-1" }, aws.load).read({ path: "x" }, never),
      reasonIs("the secret is binary; only SecretString is supported"),
    );
  });

  it("aws_error_shows_only_its_name_and_a_slow_call_times_out", async () => {
    const denied = fakeAws(async () => {
      throw Object.assign(new Error(`User arn:aws:iam::1:user/x may not read ${VALUE}`), { name: "AccessDeniedException" });
    });
    const { resolve, notes } = await openAgent({ ...REMOTE, loadAwsSecretsManager: denied.load });
    assert.equal(await resolve("keyring:db"), undefined);
    assert.deepEqual(notes(), [
      'credentials-keyring: remote secret "db" could not be read from backend "aws" (the AWS SDK failed with AccessDeniedException); it answers undefined',
    ]);

    let aborted = false;
    const slow = fakeAws(
      (options) =>
        new Promise(() => {
          options?.abortSignal?.addEventListener("abort", () => {
            aborted = true;
          });
        }),
    );
    await assert.rejects(
      createAwsBackend({ region: "eu-west-1", timeoutMs: 30 }, slow.load).read({ path: "x" }, never),
      reasonIs("no answer within the timeout"),
    );
    assert.equal(aborted, true, "the SDK call gets the signal");
  });

  it("gcp_payload_decodes_and_crc_is_checked", async () => {
    // The check value of CRC-32C for "123456789".
    assert.equal(crc32c(new TextEncoder().encode("123456789")), 0xe3069283);
    const google = fakeGoogle();
    const { requests, endpoint } = fakeEndpoint(() => payload(JSON.stringify({ key: VALUE })));
    const backend = createGcpBackend({ project: "example.com:acme" }, { load: google.load, endpoint });
    assert.equal(await backend.read({ path: "kilo-key", field: "key" }, never), VALUE);
    assert.equal(await backend.read({ path: "kilo-key", version: "7" }, never), JSON.stringify({ key: VALUE }));
    assert.deepEqual(requests, [
      { path: "/v1/projects/example.com%3Aacme/secrets/kilo-key/versions/latest:access", authorization: "Bearer ya29.access" },
      { path: "/v1/projects/example.com%3Aacme/secrets/kilo-key/versions/7:access", authorization: "Bearer ya29.access" },
    ]);
    assert.deepEqual(google.seen, { loads: 1, options: [{ scopes: "https://www.googleapis.com/auth/cloud-platform" }] });
    const boxed = createGcpBackend({ project: "p" }, { load: fakeGoogle({ token: "boxed" }).load, endpoint });
    await boxed.read({ path: "x" }, never);
    assert.equal(requests.at(-1)?.authorization, "Bearer boxed");
    assert.match(backend.check({ path: "../other" }) ?? "", /secret id/);
    assert.match(backend.check({ path: "ok", version: "1/x" }) ?? "", /version/);
  });

  it("gcp_crc_mismatch_fails", async () => {
    const read = (answer: () => Response, token?: unknown) =>
      createGcpBackend({ project: "p" }, { load: fakeGoogle(token).load, endpoint: fakeEndpoint(answer).endpoint }).read(
        { path: "x" },
        never,
      );
    await assert.rejects(
      read(() => payload(VALUE, "1")),
      reasonIs("the payload checksum does not match"),
    );
    await assert.rejects(
      read(() => Response.json({ payload: { data: "aGk=" } })),
      reasonIs("the payload checksum does not match"),
    );
    await assert.rejects(
      read(() => payload(new Uint8Array([0xff, 0xfe]))),
      reasonIs("the secret is not UTF-8 text"),
    );
    await assert.rejects(
      read(() => new Response(VALUE, { status: 404 })),
      reasonIs("HTTP 404"),
    );
    await assert.rejects(
      read(() => payload(VALUE), null),
      reasonIs("Google credentials gave no access token"),
    );
  });

  it("gcp_accepts_a_secret_of_the_largest_size", async () => {
    const { endpoint } = fakeEndpoint(() => payload("x".repeat(64 * 1024)));
    const value = await createGcpBackend({ project: "p" }, { load: fakeGoogle().load, endpoint }).read({ path: "x" }, never);
    assert.equal(value.length, 64 * 1024);
  });

  it("missing_sdk_notes_and_resolves_undefined", async () => {
    const missing = async () => {
      throw new Error("Cannot find package");
    };
    const { resolve, notes } = await openAgent({ ...REMOTE, loadAwsSecretsManager: missing, loadGoogleAuth: missing });
    assert.deepEqual(notes(), [], "nothing is loaded or noted at setup");
    for (const name of ["db", "db2", "kilo"]) assert.equal(await resolve(`keyring:${name}`), undefined);
    assert.deepEqual(notes(), [
      'credentials-keyring: remote backend "aws" is unavailable (the optional package @aws-sdk/client-secrets-manager could not be loaded; install it and restart); its keyring: refs answer undefined',
      'credentials-keyring: remote backend "gcp" is unavailable (the optional package google-auth-library could not be loaded; install it and restart); its keyring: refs answer undefined',
    ]);
  });

  it("sdk_not_loaded_unless_a_backend_is_read", () => {
    // A child process with stub modules under the real package names, so the default loaders run.
    const script = `
      const loaded = [];
      Bun.plugin({ name: "sdk-stubs", setup(build) {
        build.module("@aws-sdk/client-secrets-manager", () => {
          loaded.push("aws");
          return { loader: "object", exports: {
            SecretsManagerClient: class { async send() { return { SecretString: "from-stub" }; } },
            GetSecretValueCommand: class {},
          } };
        });
        build.module("google-auth-library", () => {
          loaded.push("gcp");
          return { loader: "object", exports: { GoogleAuth: class {} } };
        });
      } });
      const { createAgent, definePackage } = await import("@arnilo/prism");
      const { keyring } = await import("@arnilo/prism-extensions/keyring");
      let credentials;
      const consumer = definePackage({ name: "@test/consumer", version: "1.0.0", requires: { api: 3 }, capabilities: ["credentials"],
        setup(prism) { credentials = prism.credentials; } });
      const agent = await createAgent({ model: "mock/demo", packages: [keyring(${JSON.stringify(REMOTE)}), consumer] });
      const atSetup = [...loaded];
      const value = (await credentials.resolve("keyring:db2"))?.value;
      await agent.dispose();
      console.log(JSON.stringify({ atSetup, value, loaded }));
    `;
    const child = spawnSync(process.execPath, ["-e", script], { cwd: import.meta.dir, encoding: "utf8", timeout: 60_000 });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout.trim()), { atSetup: [], value: "from-stub", loaded: ["aws"] });
  });
});
