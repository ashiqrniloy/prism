import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { CredentialUnavailableError } from "@arnilo/prism";
import { defineHostConfig, loadHostConfig, writeHostConfigSchema } from "../config.js";
import { HostConfigError } from "../errors.js";

function withTemp(body: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "prism-host-config-"));
  return body(root).finally(() => rmSync(root, { recursive: true, force: true }));
}

interface SampleConfig {
  readonly storePath: string;
  readonly slackToken: string;
  readonly optionalSecret?: string;
  readonly mode?: "fast" | "safe";
  readonly sandbox?: { readonly image?: { readonly dockerfile?: string } };
}

const SampleDef = defineHostConfig<SampleConfig>({
  title: "sample-host.json",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["storePath", "slackToken"],
    properties: {
      storePath: { type: "string", minLength: 1 },
      slackToken: { type: "string", "x-prism-secret": true },
      optionalSecret: { type: "string", "x-prism-secret": true },
      mode: { type: "string", enum: ["fast", "safe"] },
      sandbox: {
        type: "object",
        additionalProperties: false,
        properties: {
          image: {
            type: "object",
            additionalProperties: false,
            properties: {
              dockerfile: { type: "string" },
            },
          },
        },
      },
    },
  },
  paths: ["/storePath", "/sandbox/image/dockerfile"],
});

test("relative_path_pointer_resolves_against_config_file", async () => {
  await withTemp(async (root) => {
    const dir = join(root, "x");
    const other = join(root, "other");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(dir);
    mkdirSync(other);
    const file = join(dir, "host.json");
    writeFileSync(
      file,
      JSON.stringify({
        storePath: "s.db",
        slackToken: "env:SLACK_TOKEN",
        sandbox: { image: { dockerfile: "docker/Dockerfile" } },
      }),
    );

    const rel = relative(other, file);
    const loaded = await loadHostConfig(SampleDef, rel, { cwd: other });
    assert.equal(loaded.file, file);
    assert.equal(loaded.config.storePath, join(dir, "s.db"));
    assert.equal(loaded.config.sandbox?.image?.dockerfile, join(dir, "docker", "Dockerfile"));

    writeFileSync(
      file,
      JSON.stringify({
        storePath: "/abs/s.db",
        slackToken: "env:SLACK_TOKEN",
      }),
    );
    const absLoaded = await loadHostConfig(SampleDef, file);
    assert.equal(absLoaded.config.storePath, "/abs/s.db");
    assert.equal(absLoaded.config.sandbox, undefined, "absent optional path pointer is skipped");
  });
});

test("literal_in_secret_field_is_refused_without_echo", async () => {
  const literal = "xoxb-secret-literal-canary-42";
  await withTemp(async (root) => {
    const file = join(root, "host.json");
    writeFileSync(file, JSON.stringify({ storePath: "s.db", slackToken: literal }));
    await assert.rejects(
      () => loadHostConfig(SampleDef, file),
      (error: unknown) => {
        assert.ok(error instanceof HostConfigError);
        assert.equal(error.code, "ERR_PRISM_HOST_CONFIG");
        assert.equal(error.file, file);
        assert.match(error.message, new RegExp(file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
        assert.match(error.message, /\/slackToken/);
        assert.match(error.message, /env: or keyring:/);
        assert.equal(error.message.includes(literal), false);
        assert.equal(JSON.stringify(error.issues).includes(literal), false);
        return true;
      },
    );

    const envValue = "xoxb-resolved-from-env-99";
    writeFileSync(file, JSON.stringify({ storePath: "s.db", slackToken: "env:MY_SLACK_TOKEN" }));
    const loaded = await loadHostConfig(SampleDef, file, { env: { MY_SLACK_TOKEN: envValue } });
    assert.equal(loaded.config.slackToken, "env:MY_SLACK_TOKEN");
    assert.deepEqual(loaded.secrets.pointers, ["/slackToken"]);
    assert.equal(await loaded.secrets.resolve("/slackToken"), envValue);
    assert.equal(JSON.stringify(loaded).includes(envValue), false, "config and secrets metadata never hold resolved value");
  });
});

test("env_ref_resolves_through_the_kernel_resolver", async () => {
  await withTemp(async (root) => {
    const file = join(root, "host.json");
    writeFileSync(file, JSON.stringify({ storePath: "s.db", slackToken: "env:TEST_KIT_TOKEN" }));
    const loaded = await loadHostConfig(SampleDef, file, { env: { TEST_KIT_TOKEN: "tok-123" } });
    assert.equal(await loaded.secrets.resolve("/slackToken"), "tok-123");

    const missing = await loadHostConfig(SampleDef, file, { env: {} });
    await assert.rejects(() => missing.secrets.resolve("/slackToken"), CredentialUnavailableError);
  });
});

test("keyring_ref_without_resolver_fails_closed", async () => {
  await withTemp(async (root) => {
    const file = join(root, "host.json");
    writeFileSync(file, JSON.stringify({ storePath: "s.db", slackToken: "keyring:slack-bot" }));

    const noResolver = await loadHostConfig(SampleDef, file);
    await assert.rejects(() => noResolver.secrets.resolve("/slackToken"), CredentialUnavailableError);

    const withFn = await loadHostConfig(SampleDef, file, {
      resolveRef: async (ref) => (ref === "keyring:slack-bot" ? "kr-value" : undefined),
    });
    assert.equal(await withFn.secrets.resolve("/slackToken"), "kr-value");

    const withSlot = await loadHostConfig(SampleDef, file, {
      resolveRef: {
        resolve: (ref) => (ref === "keyring:slack-bot" ? { type: "api_key", value: "slot-value" } : undefined),
      },
    });
    assert.equal(await withSlot.secrets.resolve("/slackToken"), "slot-value");

    const withEmpty = await loadHostConfig(SampleDef, file, {
      resolveRef: () => undefined,
    });
    await assert.rejects(() => withEmpty.secrets.resolve("/slackToken"), CredentialUnavailableError);
  });
});

test("schema_error_names_file_and_pointer", async () => {
  await withTemp(async (root) => {
    const file = join(root, "host.json");
    const badValue = "secret-ish-bad-enum-value";
    writeFileSync(file, JSON.stringify({ storePath: "s.db", mode: badValue }));
    await assert.rejects(
      () => loadHostConfig(SampleDef, file),
      (error: unknown) => {
        assert.ok(error instanceof HostConfigError);
        assert.equal(error.code, "ERR_PRISM_HOST_CONFIG");
        assert.equal(error.file, file);
        assert.ok(error.issues.some((issue) => issue.path === "/slackToken" && issue.rule === "required"));
        assert.ok(error.issues.some((issue) => issue.path === "/mode" && issue.rule === "enum"));
        assert.ok(error.message.includes(file));
        assert.ok(error.message.includes("/slackToken"));
        assert.ok(error.message.includes("/mode"));
        assert.equal(error.message.includes(badValue), false);
        return true;
      },
    );
  });
});

test("unknown_key_is_refused", async () => {
  await withTemp(async (root) => {
    const file = join(root, "host.json");
    writeFileSync(file, JSON.stringify({ storePath: "s.db", slackToken: "env:T", extraKey: 1 }));
    await assert.rejects(
      () => loadHostConfig(SampleDef, file),
      (error: unknown) => {
        assert.ok(error instanceof HostConfigError);
        assert.equal(error.code, "ERR_PRISM_HOST_CONFIG");
        assert.ok(error.issues.some((issue) => issue.rule === "unknown_key"));
        assert.match(error.message, /extraKey/);
        return true;
      },
    );
  });
});

test("defaults_and_top_level_dollar_schema", async () => {
  await withTemp(async (root) => {
    const def = defineHostConfig<SampleConfig>({
      schema: {
        $schema: "http://json-schema.org/draft-07/schema#",
        ...SampleDef.schema,
      },
      paths: ["/storePath", "/sandbox/image/dockerfile"],
      defaults: {
        mode: "safe",
        sandbox: { image: { dockerfile: "Dockerfile.default" } },
      },
    });
    const file = join(root, "host.json");
    writeFileSync(
      file,
      JSON.stringify({
        $schema: "./host.schema.json",
        storePath: "sessions.db",
        slackToken: "env:T",
      }),
    );
    const loaded = await loadHostConfig(def, file);
    assert.equal("$schema" in loaded.config, false);
    assert.equal(loaded.config.mode, "safe");
    assert.equal(loaded.config.sandbox?.image?.dockerfile, join(root, "Dockerfile.default"));

    writeFileSync(file, JSON.stringify({ $schema: 123, storePath: "s.db", slackToken: "env:T" }));
    await assert.rejects(
      () => loadHostConfig(def, file),
      (error: unknown) => {
        assert.ok(error instanceof HostConfigError);
        assert.ok(error.issues.some((issue) => issue.path === "/$schema" && issue.rule === "type"));
        return true;
      },
    );
  });
});

test("written_schema_matches_definition", async () => {
  await withTemp(async (root) => {
    const out = join(root, "sample.schema.json");
    await writeHostConfigSchema(SampleDef, out);
    const written = JSON.parse(readFileSync(out, "utf8")) as Record<string, unknown>;
    assert.equal(written.$schema, "http://json-schema.org/draft-07/schema#");
    assert.equal(written.title, "sample-host.json");
    assert.equal(written.additionalProperties, false);
    assert.deepEqual(written.required, SampleDef.schema.required);
    assert.deepEqual(written.properties, SampleDef.schema.properties);
  });
});

test("non_secret_pointer_and_absent_optional_secret", async () => {
  await withTemp(async (root) => {
    const file = join(root, "host.json");
    writeFileSync(file, JSON.stringify({ storePath: "s.db", slackToken: "env:T" }));
    const loaded = await loadHostConfig(SampleDef, file);
    await assert.rejects(() => loaded.secrets.resolve("/storePath"), HostConfigError);
    assert.equal(await loaded.secrets.resolve("/optionalSecret"), undefined);
  });
});

test("invalid_json_and_missing_file_fail_without_echo", async () => {
  const canary = "sk-malformed-json-secret-999";
  await withTemp(async (root) => {
    const file = join(root, "bad.json");
    writeFileSync(file, `{ "slackToken": "${canary}" `);
    await assert.rejects(
      () => loadHostConfig(SampleDef, file),
      (error: unknown) => {
        assert.ok(error instanceof HostConfigError);
        assert.equal(error.code, "ERR_PRISM_HOST_CONFIG");
        assert.equal(error.message.includes(canary), false);
        assert.ok(error.issues.some((issue) => issue.rule === "parse"));
        return true;
      },
    );

    const missing = join(root, "does-not-exist.json");
    await assert.rejects(
      () => loadHostConfig(SampleDef, missing),
      (error: unknown) => {
        assert.ok(error instanceof HostConfigError);
        assert.equal(error.code, "ERR_PRISM_HOST_CONFIG");
        assert.ok(error.issues.some((issue) => issue.rule === "io"));
        return true;
      },
    );
  });
});
