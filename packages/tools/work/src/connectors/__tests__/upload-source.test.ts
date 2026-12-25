import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type JsonObject, type JsonSchema, validateJsonSchema } from "@arnilo/prism";
import type { ArtifactBodyStore } from "@arnilo/prism/artifacts";
import { createLocalWorkFilesystem } from "../../tools/local-filesystem.js";
import { readUploadBytes } from "../file-bytes.js";
import type { AgentIdentity } from "../identity.js";
import {
  createGoogleWorkspaceCliAdapter,
  createMemoryIdempotencyStore,
  createMicrosoft365CliAdapter,
  createMicrosoft365HttpAdapter,
  createWorkTools,
  type GoogleWorkspaceAdapter,
  type Microsoft365Adapter,
  type WorkCliRunner,
} from "../index.js";

// Plan 253 Task 5 (tools-work TW-S3): uploads read only contained, hash-checked files.

const identity: AgentIdentity = {
  tenantId: "tenant-1",
  userId: "user-1",
  principal: { kind: "user", id: "user-1" },
  scopes: ["Files.ReadWrite"],
  issuedAt: new Date().toISOString(),
  verified: true,
};

interface Spawn {
  readonly argv: readonly string[];
  readonly copy?: { readonly path: string; readonly mode: number; readonly bytes: string };
}

function fakeRunner(spawns: Spawn[], flag: string): WorkCliRunner {
  return {
    async exec(argv) {
      // m365 sends `--filePath=<path>`; gws sends `--upload <path>`.
      const joined = argv.find((token) => token.startsWith(`${flag}=`));
      const at = argv.indexOf(flag);
      const path = joined ? joined.slice(flag.length + 1) : at === -1 ? undefined : argv[at + 1];
      const copy = path === undefined ? undefined : { path, mode: statSync(path).mode & 0o777, bytes: await readFile(path, "utf8") };
      spawns.push({ argv, ...(copy ? { copy } : {}) });
      return { exitCode: 0, stdout: argv[0] === "version" || argv[0] === "--version" ? '"9.9.9"' : '{"id":"f1"}', stderr: "" };
    },
  } as WorkCliRunner;
}

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

let base: string;
let root: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "prism-work-upload-src-")));
  root = join(base, "root");
  await mkdir(root);
  await mkdir(join(base, "outside"));
  await writeFile(join(base, "outside", "credentials"), "aws-secret");
  await writeFile(join(root, "q4.xlsx"), "quarterly");
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

function m365(spawns: Spawn[], withFilesystem = true): Microsoft365Adapter {
  return createMicrosoft365CliAdapter({
    binary: "m365",
    configDir: base,
    identity,
    runner: fakeRunner(spawns, "--filePath"),
    ...(withFilesystem ? { filesystem: createLocalWorkFilesystem(root) } : {}),
  });
}

function gws(spawns: Spawn[], bodies?: ArtifactBodyStore): GoogleWorkspaceAdapter {
  return createGoogleWorkspaceCliAdapter({
    binary: "gws",
    configDir: base,
    identity,
    allowedOps: ["version", "file.add"],
    runner: fakeRunner(spawns, "--upload"),
    ...(bodies ? { bodies } : {}),
    filesystem: createLocalWorkFilesystem(root),
  });
}

describe("upload sources (TW-S3)", () => {
  test("upload_tools_offer_no_file_path", async () => {
    const tools = createWorkTools({ microsoft365: m365([]), googleWorkspace: gws([]), filesystem: createLocalWorkFilesystem(root) });
    for (const name of ["m365_file_draft_upload", "gws_file_draft_upload"]) {
      const upload = tools.find((tool) => tool.name === name);
      if (!upload?.parameters) throw new Error(`missing ${name}`);
      const properties = (upload.parameters as { properties: JsonObject }).properties;
      expect(Object.keys(properties)).not.toContain("filePath");
      const args = { folderUrl: "https://contoso.sharepoint.com/sites/a", name: "x", filePath: join(base, "outside", "credentials") };
      expect(validateJsonSchema(upload.parameters as JsonSchema, args).ok).toBe(false);
      // A host that turns schema validation off still gets a refusal from the tool.
      await expect(upload.execute(args, { sessionId: "s", runId: "r", toolCallId: "t" })).rejects.toMatchObject({
        code: "ERR_PRISM_WORK_INPUT",
      });
    }
  });

  test("cli_upload_sends_a_verified_private_copy", async () => {
    const spawns: Spawn[] = [];
    const adapter = m365(spawns);
    const filePath = join(root, "q4.xlsx");
    const args = { folderUrl: "https://contoso.sharepoint.com/sites/a/Shared", filePath, contentHash: sha("quarterly") };

    await adapter.runOp("file.add", args);
    const upload = spawns.find((spawn) => spawn.copy);
    if (!upload?.copy) throw new Error("the CLI did not receive a file");
    expect(upload.copy.path).not.toBe(filePath);
    expect(upload.copy.path.endsWith("/q4.xlsx")).toBe(true);
    expect(upload.copy.mode).toBe(0o600);
    expect(upload.copy.bytes).toBe("quarterly");
    expect(existsSync(upload.copy.path)).toBe(false);

    // Changed after approval: the digest check fails and the CLI is not spawned again.
    await writeFile(filePath, "tampered");
    const before = spawns.length;
    await expect(adapter.runOp("file.add", args)).rejects.toMatchObject({ code: "ERR_PRISM_WORK_DRAFT_DIGEST" });
    expect(spawns.length).toBe(before);
  });

  test("m365_uploads_are_stored_under_the_requested_name", async () => {
    const folderUrl = "https://graph.microsoft.com/v1.0/me/drive/items/F";
    const filesystem = createLocalWorkFilesystem(root);
    const spawns: Spawn[] = [];
    const urls: string[] = [];
    const http = createMicrosoft365HttpAdapter({
      identity,
      accessEnvVar: "TOKEN",
      tokenProvider: { tokenEnv: () => ({ TOKEN: "t" }) },
      filesystem,
      fetch: async (url) => {
        urls.push(String(url));
        return Response.json({ id: "f" });
      },
    });
    for (const microsoft365 of [m365(spawns), http]) {
      const upload = createWorkTools({
        microsoft365,
        filesystem,
        approval: { isApproved: () => true },
        idempotencyStore: createMemoryIdempotencyStore(),
      }).find((tool) => tool.name === "m365_file_draft_upload");
      if (!upload) throw new Error("missing upload tool");
      const call = async (id: string, args: JsonObject) =>
        upload.execute({ sandboxPath: "q4.xlsx", folderUrl, ...args }, { sessionId: "s", runId: "r", toolCallId: id, idempotencyKey: id });
      await call("named", { name: "notes.txt" });
      await call("unnamed", {});
      const before = spawns.length + urls.length;
      for (const [i, name] of ["..", "a/b.txt", "a\\b.txt", "a\u0000.txt", "é".repeat(128)].entries()) {
        await expect(call(`bad-${i}`, { name })).rejects.toMatchObject({ code: "ERR_PRISM_WORK_INPUT" });
      }
      expect(spawns.length + urls.length).toBe(before);
    }
    expect(spawns.flatMap(({ copy }) => (copy ? [copy.path.split("/").at(-1)] : []))).toEqual(["notes.txt", "q4.xlsx"]);
    expect(urls.map((url) => /F:\/(.*):\/content$/.exec(url)?.[1])).toEqual(["notes.txt", "q4.xlsx"]);
  });

  test("cli_upload_never_spawns_for_a_source_outside_the_root", async () => {
    const spawns: Spawn[] = [];
    await symlink(join(base, "outside"), join(root, "link"));
    const sources = [join(base, "outside", "credentials"), join(root, "link", "credentials"), "../outside/credentials"];
    for (const filePath of sources) {
      await expect(m365(spawns).runOp("file.add", { folderUrl: "https://contoso.sharepoint.com/sites/a", filePath })).rejects.toMatchObject(
        { code: "ERR_PRISM_WORK_INPUT" },
      );
      await expect(gws(spawns).runOp("file.add", { name: "c", filePath })).rejects.toMatchObject({ code: "ERR_PRISM_WORK_INPUT" });
    }
    expect(spawns).toEqual([]);
  });

  test("gws_cli_upload_sends_a_verified_private_copy", async () => {
    const spawns: Spawn[] = [];
    await gws(spawns).runOp("file.add", { name: "q4.xlsx", filePath: join(root, "q4.xlsx"), contentHash: sha("quarterly") });
    const upload = spawns.find((spawn) => spawn.copy);
    expect(upload?.copy?.bytes).toBe("quarterly");
    expect(upload?.copy?.mode).toBe(0o600);
    expect(existsSync(upload?.copy?.path ?? "")).toBe(false);
  });

  test("gws_cli_upload_takes_any_drive_name", async () => {
    // Drive gets the name from `--json`: it is no file name here, so its length and slashes do not matter.
    const artifact = {
      tenantId: "t",
      artifactId: "a",
      threadId: "h",
      version: 1,
      mime: "application/pdf",
      size: 9,
      hash: sha("quarterly"),
    };
    const bodies = { put: async () => undefined, get: async () => new Response("quarterly").body as ReadableStream<Uint8Array> };
    const names = [`${"n".repeat(300)}.pdf`, "Q1/Q2 plan/", "Q1/..", "notes.final draft"];
    const spawns: Spawn[] = [];
    const adapter = gws(spawns, bodies as unknown as ArtifactBodyStore);
    for (const name of names) await adapter.runOp("file.add", { name, artifact });
    const uploads = spawns.filter(({ copy }) => copy);
    expect(uploads.map(({ argv }) => JSON.parse(argv[argv.indexOf("--json") + 1] ?? "").name)).toEqual(names);
    expect(uploads.map(({ copy }) => copy?.path.split("/").at(-1))).toEqual(["upload.pdf", "upload", "upload", "upload"]);
  });

  test("cli_upload_without_filesystem_refuses_file_path", async () => {
    const spawns: Spawn[] = [];
    await expect(
      m365(spawns, false).runOp("file.add", { folderUrl: "https://contoso.sharepoint.com/sites/a", filePath: join(root, "q4.xlsx") }),
    ).rejects.toMatchObject({ code: "ERR_PRISM_WORK_INPUT", message: "filePath requires a configured filesystem" });
    expect(spawns).toEqual([]);
  });

  test("read_upload_bytes_without_filesystem_refuses_file_path", async () => {
    await expect(readUploadBytes({ filePath: join(root, "q4.xlsx") }, undefined, 1024)).rejects.toMatchObject({
      code: "ERR_PRISM_WORK_INPUT",
      message: "filePath requires a configured filesystem",
    });
    const read = await readUploadBytes({ filePath: join(root, "q4.xlsx") }, undefined, 1024, undefined, createLocalWorkFilesystem(root));
    expect(read.bytes.toString()).toBe("quarterly");
    expect(read.contentHash).toBe(sha("quarterly"));
  });
});
