import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type JsonObject, type JsonSchema, validateJsonSchema } from "@arnilo/prism";
import { createLocalWorkFilesystem } from "../../tools/local-filesystem.js";
import { readUploadBytes } from "../file-bytes.js";
import type { AgentIdentity } from "../identity.js";
import {
  createGoogleWorkspaceCliAdapter,
  createMicrosoft365CliAdapter,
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

function gws(spawns: Spawn[]): GoogleWorkspaceAdapter {
  return createGoogleWorkspaceCliAdapter({
    binary: "gws",
    configDir: base,
    identity,
    allowedOps: ["version", "file.add"],
    runner: fakeRunner(spawns, "--upload"),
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
