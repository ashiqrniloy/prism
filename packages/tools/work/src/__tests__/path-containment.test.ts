import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "@arnilo/prism";
import type { AgentIdentity } from "../connectors/identity.js";
import { createMicrosoft365HttpAdapter, createWorkTools } from "../connectors/index.js";
import { resolveSandboxPath } from "../tools/filesystem.js";
import { createOfficeTools } from "../tools/index.js";
import { createLocalWorkFilesystem } from "../tools/local-filesystem.js";

// Plan 253 Task 5 (tools-work TW-S2): every work-tool path goes through the kernel resolver.

const context: ToolExecutionContext = { sessionId: "s1", runId: "r1", toolCallId: "tc1", idempotencyKey: "path-containment" };
const model = {
  kind: "doc",
  modelVersion: 1,
  title: "Escaped",
  blocks: [{ type: "paragraph", runs: [{ text: "x" }] }],
} as unknown as JsonObject;
const identity: AgentIdentity = {
  tenantId: "tenant-1",
  userId: "user-1",
  principal: { kind: "user", id: "user-1" },
  scopes: ["Files.ReadWrite"],
  issuedAt: new Date().toISOString(),
  verified: true,
};

function tool(tools: readonly ToolDefinition[], name: string): ToolDefinition {
  const found = tools.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`missing ${name}`);
  return found;
}

let base: string;
let root: string;
let outside: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "prism-work-contain-")));
  root = join(base, "root");
  outside = join(base, "outside");
  await mkdir(root);
  await mkdir(outside);
  await symlink(outside, join(root, "link"));
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("work tools contain every path (TW-S2)", () => {
  test("office_generate_through_dir_link_is_refused", async () => {
    const tools = createOfficeTools({ filesystem: createLocalWorkFilesystem(root) });
    const result = await tool(tools, "office_generate").execute({ model, format: "docx", outputPath: "link/escaped.docx" }, context);
    expect(result.error?.code).toBe("ERR_PRISM_WORK_INPUT");
    expect(result.error?.message).toBe("path escapes the configured root");
    expect(await readdir(outside)).toEqual([]);
  });

  test("office_parse_through_dir_link_is_refused", async () => {
    await writeFile(join(outside, "escaped.docx"), "secret");
    const tools = createOfficeTools({ filesystem: createLocalWorkFilesystem(root) });
    const result = await tool(tools, "office_parse").execute({ kind: "doc", path: "link/escaped.docx" }, context);
    expect(result.error?.code).toBe("ERR_PRISM_WORK_INPUT");
    expect(result.error?.message).toBe("path escapes the configured root");
  });

  test("office_generate_inside_the_root_still_writes", async () => {
    const tools = createOfficeTools({ filesystem: createLocalWorkFilesystem(root) });
    const result = await tool(tools, "office_generate").execute({ model, format: "docx", outputPath: "ok.docx" }, context);
    expect(result.error).toBeUndefined();
    expect((result.value as { path: string }).path).toBe(join(root, "ok.docx"));
    expect(existsSync(join(root, "ok.docx"))).toBe(true);
  });

  test("file_get_dest_through_link_is_refused", async () => {
    const bytes = new TextEncoder().encode("downloaded");
    const adapter = createMicrosoft365HttpAdapter({
      identity,
      tokenProvider: { tokenEnv: () => ({ M365_ACCESSTOKEN: "test-token" }) },
      accessEnvVar: "M365_ACCESSTOKEN",
      allowedOps: ["file.get"],
      fetch: async () => new Response(bytes, { headers: { "content-length": String(bytes.byteLength) } }),
    });
    const get = tool(
      createWorkTools({ microsoft365: adapter, scanAttachment: () => undefined, filesystem: createLocalWorkFilesystem(root) }),
      "m365_file_get",
    );
    await expect(get.execute({ id: "item-1", destPath: "link/stolen.bin" }, context)).rejects.toMatchObject({
      code: "ERR_PRISM_WORK_INPUT",
      message: "path escapes the configured root",
    });
    expect(await readdir(outside)).toEqual([]);
  });

  test("remote_root_is_contained_lexically", async () => {
    const remote = { root: "/workspace", rootKind: "remote" as const, readFile: async () => new Uint8Array(), writeFile: async () => {} };
    expect(await resolveSandboxPath(remote, "a/b.docx")).toBe("/workspace/a/b.docx");
    await expect(resolveSandboxPath(remote, "../etc/passwd")).rejects.toMatchObject({ code: "ERR_PRISM_WORK_INPUT" });
    // The same root as a host root does not exist, so it fails closed.
    await expect(resolveSandboxPath({ ...remote, rootKind: "host" }, "a/b.docx")).rejects.toMatchObject({
      code: "ERR_PRISM_WORK_INPUT",
    });
  });

  test("swapped_link_after_check_fails_with_eloop", async () => {
    const filesystem = createLocalWorkFilesystem(root);
    const writeTarget = await resolveSandboxPath(filesystem, "swapped.docx");
    const readTarget = await resolveSandboxPath(filesystem, "swapped-read.docx");
    // A link appears between the check and the open.
    await writeFile(join(outside, "victim"), "keep");
    await symlink(join(outside, "victim"), writeTarget);
    await symlink(join(outside, "victim"), readTarget);
    await expect(filesystem.writeFile(writeTarget, new Uint8Array([1]), { maxBytes: 10 })).rejects.toMatchObject({ code: "ELOOP" });
    await expect(filesystem.readFile(readTarget, { maxBytes: 10 })).rejects.toMatchObject({ code: "ELOOP" });
    expect(await readFile(join(outside, "victim"), "utf8")).toBe("keep");
  });
});
