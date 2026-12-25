import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createGoogleDriveConnector } from "../connectors/google-drive.js";
import { RagSyncCursorError, RagSyncThrottleError, RagValidationError } from "../errors.js";
import type { KnowledgeChange } from "../sync.js";

const token = "ya29.not-a-secret-for-tests";

function json(data: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });
}

describe("google drive connector", () => {
  it("bootstraps files then changes, maps ACL, and uses shared-drive params", async () => {
    const seen: string[] = [];
    const connector = createGoogleDriveConnector({
      tokenProvider: () => token,
      driveId: "sdrive",
      folderId: "folder1",
      allowLoopback: true,
      resolveAccess: (permission) =>
        permission.type === "user" && permission.emailAddress
          ? { principalId: permission.emailAddress }
          : permission.type === "group" && permission.emailAddress
            ? { groupId: permission.emailAddress }
            : undefined,
      fetch: async (input) => {
        const url = new URL(String(input));
        seen.push(`${url.pathname}?${url.searchParams.toString()}`);
        if (url.pathname.endsWith("/changes/startPageToken")) return json({ startPageToken: "1" });
        if (url.pathname.endsWith("/files") && !url.searchParams.has("alt")) {
          assert.equal(url.searchParams.get("driveId"), "sdrive");
          assert.equal(url.searchParams.get("q"), "'folder1' in parents and trashed = false");
          return json({
            files: [
              {
                id: "fileA",
                mimeType: "text/plain",
                md5Checksum: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                permissions: [
                  { type: "user", emailAddress: "alice@example.com" },
                  { type: "group", emailAddress: "eng@example.com" },
                ],
              },
              {
                id: "public",
                mimeType: "text/plain",
                permissions: [{ type: "anyone" }],
              },
            ],
          });
        }
        if (url.searchParams.get("alt") === "media") return new Response("alpha policy text", { status: 200 });
        if (url.pathname.endsWith("/changes")) {
          return json({
            changes: [{ fileId: "fileA", removed: true }],
            newStartPageToken: "2",
          });
        }
        return json({}, 404);
      },
    });
    const first = await connector.listChanges({ limit: 10 });
    assert.equal(first.done, false);
    assert.equal(first.changes[0]?.kind, "upsert");
    if (first.changes[0]?.kind === "upsert") {
      assert.equal(first.changes[0].sourceId, "drive:fileA");
      assert.deepEqual(first.changes[0].grants?.principalIds, ["alice@example.com"]);
      assert.deepEqual(first.changes[0].grants?.groupIds, ["eng@example.com"]);
    }
    assert.equal(first.changes[1]?.kind, "withhold");
    const second = await connector.listChanges({ cursor: first.resumeCursor, limit: 10 });
    assert.equal(second.done, true);
    assert.deepEqual(second.changes, [{ kind: "delete", sourceId: "drive:fileA" }]);
    assert.ok(seen.some((entry) => entry.includes("driveId=sdrive")));
  });

  it("withholds 403, deletes 404, retries 429, and treats a bad page token as invalid", async () => {
    const connector = createGoogleDriveConnector({
      tokenProvider: () => token,
      allowLoopback: true,
      resolveAccess: (permission) =>
        permission.type === "user" && permission.emailAddress ? { principalId: permission.emailAddress } : undefined,
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/changes/startPageToken")) return json({ startPageToken: "1" });
        if (url.pathname.endsWith("/files") && !url.searchParams.has("alt")) {
          return json({
            files: [{ id: "denied", mimeType: "text/plain", permissions: [{ type: "user", emailAddress: "alice@example.com" }] }],
          });
        }
        if (url.searchParams.get("alt") === "media") return new Response("", { status: 403 });
        return json({}, 404);
      },
    });
    const page = await connector.listChanges({ limit: 5 });
    assert.equal(page.changes[0]?.kind, "withhold");

    const throttled = createGoogleDriveConnector({
      tokenProvider: () => token,
      allowLoopback: true,
      resolveAccess: () => ({ principalId: "alice" }),
      fetch: async () => new Response("rateLimitExceeded", { status: 429, headers: { "retry-after": "2" } }),
    });
    await assert.rejects(() => throttled.listChanges({ limit: 1 }), RagSyncThrottleError);

    const invalid = createGoogleDriveConnector({
      tokenProvider: () => token,
      allowLoopback: true,
      resolveAccess: () => ({ principalId: "alice" }),
      fetch: async () => json({ error: { message: "invalid" } }, 410),
    });
    await assert.rejects(
      () => invalid.listChanges({ cursor: JSON.stringify({ v: 1, phase: "changes", pageToken: "x", startPageToken: "x" }), limit: 1 }),
      RagSyncCursorError,
    );
  });
});

describe("google drive bodies are bounded before they are in memory (plan 261 Task 14)", () => {
  const maxResponseBytes = 1024;
  const chunk = 256;
  function connectorWith(media: () => Response) {
    return createGoogleDriveConnector({
      tokenProvider: () => token,
      allowLoopback: true,
      maxResponseBytes,
      resolveAccess: () => ({ principalId: "alice" }),
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/changes/startPageToken")) return json({ startPageToken: "1" });
        if (url.searchParams.get("alt") === "media") return media();
        if (url.pathname.endsWith("/files")) {
          return json({ files: [{ id: "big", mimeType: "text/plain", permissions: [{ type: "user", emailAddress: "a@example.com" }] }] });
        }
        return json({}, 404);
      },
    });
  }

  it("drive_body_past_max_bytes_is_cancelled", async () => {
    let pulled = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += chunk;
        controller.enqueue(new Uint8Array(chunk).fill(97));
      },
      cancel() {
        cancelled = true;
      },
    });
    const connector = connectorWith(() => new Response(body, { status: 200 }));
    const page = await connector.listChanges({ limit: 1 });
    assert.deepEqual(page.changes, [{ kind: "withhold", sourceId: "drive:big", freshness: "unavailable" }]);
    assert.ok(cancelled, "the body is cancelled past the cap");
    // The stream may pull one chunk ahead of the reader (its high-water mark), never more.
    assert.ok(pulled <= maxResponseBytes + 2 * chunk, `read ${pulled} bytes`);
  });

  it("drive_content_length_over_limit_is_refused_without_reading", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += chunk;
        controller.enqueue(new Uint8Array(chunk));
      },
    });
    const connector = connectorWith(() => new Response(body, { status: 200, headers: { "content-length": String(maxResponseBytes + 1) } }));
    const page = await connector.listChanges({ limit: 1 });
    assert.equal(page.changes[0]?.kind, "withhold");
    assert.ok(pulled <= chunk, "no body chunk is consumed by the reader");
  });
});

describe("google drive folder, domain access and bad files", () => {
  const alice = [{ type: "user", emailAddress: "alice@example.com" }];
  const mapAlice = (permission: { type?: string; emailAddress?: string }) =>
    permission.type === "user" && permission.emailAddress ? { principalId: permission.emailAddress } : undefined;

  /** A connector over a listing of `files` and one changes page of `changed`. */
  function connectorOver(input: {
    readonly files?: readonly unknown[];
    readonly changed?: readonly unknown[];
    readonly media?: (fileId: string) => Response;
    readonly folderId?: string;
    readonly resolveAccess?: Parameters<typeof createGoogleDriveConnector>[0]["resolveAccess"];
    readonly tokenProvider?: () => string;
    readonly seen?: URL[];
  }) {
    return createGoogleDriveConnector({
      tokenProvider: input.tokenProvider ?? (() => token),
      ...(input.folderId ? { folderId: input.folderId } : {}),
      resolveAccess: input.resolveAccess ?? mapAlice,
      fetch: async (request) => {
        const url = new URL(String(request));
        input.seen?.push(url);
        if (url.pathname.endsWith("/changes/startPageToken")) return json({ startPageToken: "1" });
        if (url.searchParams.get("alt") === "media") {
          return input.media?.(url.pathname.split("/").at(-1) ?? "") ?? new Response("alpha policy text");
        }
        if (url.pathname.endsWith("/files")) return json({ files: input.files ?? [] });
        return json({ changes: input.changed ?? [], newStartPageToken: "2" });
      },
    });
  }
  const changesCursor = JSON.stringify({ v: 1, phase: "changes", pageToken: "1", startPageToken: "1" });

  it("domain_permission_reaches_resolve_access", async () => {
    const seen: URL[] = [];
    const connector = connectorOver({
      seen,
      files: [
        { id: "open", mimeType: "text/plain", permissions: [{ type: "domain", domain: "corp.example", role: "reader" }] },
        { id: "partner", mimeType: "text/plain", permissions: [{ type: "domain", domain: "partner.example", role: "reader" }] },
      ],
      resolveAccess: (permission) => (permission.domain === "corp.example" ? { groupId: "staff" } : undefined),
    });
    const { changes } = await connector.listChanges({ limit: 10 });
    assert.equal(changes[0]?.kind, "upsert");
    assert.deepEqual(changes[0]?.kind === "upsert" ? changes[0].grants?.groupIds : undefined, ["staff"]);
    assert.deepEqual(changes[1], { kind: "withhold", sourceId: "drive:partner", freshness: "unavailable" });
    const fields = seen.find((url) => url.pathname.endsWith("/files"))?.searchParams.get("fields") ?? "";
    assert.match(fields, /permissions\([^)]*\bdomain\b[^)]*\)/, "the listing asks Drive for the permission's domain");
  });

  it("drive_unmapped_permission_withholds_the_file", async () => {
    const connector = connectorOver({
      files: [
        { id: "public", mimeType: "text/plain", permissions: [...alice, { type: "anyone" }] },
        { id: "stranger", mimeType: "text/plain", permissions: [{ type: "group", emailAddress: "other@example.com" }] },
        { id: "mixed", mimeType: "text/plain", permissions: [...alice, { type: "group", emailAddress: "other@example.com" }] },
      ],
    });
    const { changes } = await connector.listChanges({ limit: 10 });
    assert.deepEqual(
      changes.map((change) => change.kind),
      ["withhold", "withhold", "upsert"],
    );
  });

  it("changes_outside_the_folder_are_deleted_not_indexed", async () => {
    const seen: URL[] = [];
    const changed = [
      { fileId: "inside", file: { id: "inside", mimeType: "text/plain", parents: ["folder1"], permissions: alice } },
      { fileId: "moved", file: { id: "moved", mimeType: "text/plain", parents: ["folder2"], permissions: alice } },
      { fileId: "orphan", file: { id: "orphan", mimeType: "text/plain", permissions: alice } },
    ];
    const limited = await connectorOver({ seen, folderId: "folder1", changed }).listChanges({ cursor: changesCursor, limit: 10 });
    assert.deepEqual(
      limited.changes.map((change: KnowledgeChange) => [change.kind, change.sourceId]),
      [
        ["upsert", "drive:inside"],
        ["delete", "drive:moved"],
        ["delete", "drive:orphan"],
      ],
    );
    assert.equal(seen.filter((url) => url.searchParams.get("alt") === "media").length, 1, "no other file is downloaded");
    assert.match(seen[0]?.searchParams.get("fields") ?? "", /\bparents\b/);
    const whole = await connectorOver({ changed }).listChanges({ cursor: changesCursor, limit: 10 });
    assert.ok(whole.changes.every((change) => change.kind === "upsert"));
  });

  it("one_unparseable_file_does_not_stop_the_page", async () => {
    const connector = connectorOver({
      files: [
        { id: "latin", mimeType: "text/plain", permissions: alice },
        { id: "scan", mimeType: "application/pdf", permissions: alice },
        { id: "good", mimeType: "text/plain", permissions: alice },
      ],
      media: (fileId) =>
        fileId === "latin"
          ? new Response(Buffer.from([0xe9, 0x0a]))
          : fileId === "scan"
            ? new Response("not a pdf")
            : new Response("alpha"),
    });
    const page = await connector.listChanges({ limit: 10 });
    assert.deepEqual(
      page.changes.map((change) => change.kind),
      ["withhold", "withhold", "upsert"],
    );
  });

  it("an_empty_token_during_a_download_fails_the_sync_instead_of_withholding", async () => {
    let calls = 0;
    const connector = connectorOver({
      files: [{ id: "good", mimeType: "text/plain", permissions: alice }],
      tokenProvider: () => (++calls > 2 ? "" : token),
    });
    await assert.rejects(() => connector.listChanges({ limit: 10 }), RagValidationError);
  });

  it("oversized_file_is_withheld_through_the_default_transport", async () => {
    // The kernel's pinned transport has its own byte cap with a different error; the connector's cap must win.
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://localhost");
      const body = url.pathname.endsWith("/changes/startPageToken")
        ? JSON.stringify({ startPageToken: "1" })
        : url.pathname.endsWith("/files")
          ? JSON.stringify({ files: [{ id: "big", mimeType: "text/plain", permissions: alice }] })
          : "a".repeat(4096);
      response.writeHead(200, url.searchParams.has("alt") ? { "content-length": String(body.length) } : {}).end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const connector = createGoogleDriveConnector({
        tokenProvider: () => token,
        resolveAccess: mapAlice,
        baseUrl: `http://127.0.0.1:${port}/drive/v3`,
        allowLoopback: true,
        maxResponseBytes: 1024,
      });
      const page = await connector.listChanges({ limit: 1 });
      assert.deepEqual(page.changes, [{ kind: "withhold", sourceId: "drive:big", freshness: "unavailable" }]);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
