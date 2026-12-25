import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createMemoryCheckpointStore } from "@arnilo/prism-extensions/workflows";
import { createMemoryVectorStore } from "@arnilo/prism-memory-system/core";
import type { RagGitConnectorConfig, RagPackageOptions } from "../index.js";
import { cleanup, commit, found, git, provides, ragAgent, repository, STAFF, staffOnly, storedIds, tempDir } from "./connector-fixtures.js";

afterEach(cleanup);

function handbook(path: string, extra: Partial<RagGitConnectorConfig> = {}): RagGitConnectorConfig {
  return { id: "handbook", kind: "git", path, grants: STAFF, ...extra };
}

async function setup(connector: RagGitConnectorConfig, options: RagPackageOptions = {}, checkpoints = createMemoryCheckpointStore()) {
  const store = options.store ?? createMemoryVectorStore();
  const rag = await ragAgent({ connectors: [connector] }, { authorizationFor: staffOnly, store }, [
    provides({ "rag.checkpoints": checkpoints }),
  ]);
  return { ...rag, store, checkpoints };
}

describe("git connector", () => {
  it("git_sync_indexes_then_deletes_a_removed_file", async () => {
    const root = await repository({ "keep.md": "# Keep\n\nThe kept policy.", "docs/gone.md": "# Gone\n\nThe removed policy." });
    const { sync, store, status } = await setup(handbook(root));
    const [first] = await sync();
    assert.deepEqual([first?.state, first?.upserted, first?.deleted], ["indexed", 2, 0]);
    assert.deepEqual(await found(store, "policy"), ["git:handbook/docs/gone.md", "git:handbook/keep.md"]);
    assert.deepEqual(await found(store, "policy", ["sales"]), [], "the grants are enforced");

    await rm(join(root, "docs/gone.md"));
    await commit(root, {});
    const [second] = await sync();
    assert.deepEqual([second?.upserted, second?.deleted, second?.skipped], [0, 1, 0]);
    assert.deepEqual(await found(store, "policy"), ["git:handbook/keep.md"]);
    const [entry] = (await status()).sources;
    assert.deepEqual([entry?.id, entry?.kind, entry?.state], ["handbook", "git", "indexed"]);
  });

  it("git_cursor_resumes_from_the_last_commit", async () => {
    const root = await repository({ "a.md": "Alpha policy.", "b.md": "Beta policy." });
    const first = await setup(handbook(root));
    await first.sync();
    const embedded = first.embeddings.calls();
    assert.deepEqual((await first.sync())[0]?.pages, 1);
    assert.equal(first.embeddings.calls(), embedded, "no commit, no embedding");
    await first.agent.dispose();

    // A new process with the same stores: only the changed file is read.
    await commit(root, { "b.md": "Beta policy, revised." });
    const second = await setup(handbook(root), { store: first.store }, first.checkpoints);
    const [report] = await second.sync();
    assert.deepEqual([report?.state, report?.upserted, report?.skipped, report?.deleted], ["indexed", 1, 0, 0]);
    assert.equal(second.embeddings.calls(), 1);
  });

  it("git_pages_one_commit_while_the_branch_moves", async () => {
    const root = await repository({ "a.md": "Alpha policy.", "b.md": "Beta policy.", "c.md": "Gamma policy." });
    const { agent, sync, store, status } = await setup(handbook(root, { pageSize: 1, maxPages: 1 }));
    await agent.commands.run("rag:reindex", {});
    const [partial] = (await status()).sources;
    assert.deepEqual([partial?.state, partial?.code, partial?.files], ["partial", "more_pages", 1]);
    assert.deepEqual(await storedIds(store), ["git:handbook/a.md"]);
    await rm(join(root, "b.md"));
    await commit(root, { "0.md": "Zero policy." });
    await sync();
    assert.deepEqual(
      await storedIds(store),
      ["git:handbook/a.md", "git:handbook/b.md", "git:handbook/c.md"],
      "the listed commit is finished first",
    );
    await sync();
    assert.deepEqual(await storedIds(store), ["git:handbook/0.md", "git:handbook/a.md", "git:handbook/c.md"]);
  });

  it("git_renamed_file_moves", async () => {
    const root = await repository({ "old.md": "The travel policy." });
    const { sync, store } = await setup(handbook(root));
    await sync();
    await rename(join(root, "old.md"), join(root, "new.md"));
    await commit(root, {});
    await sync();
    assert.deepEqual(await storedIds(store), ["git:handbook/new.md"]);
  });

  it("git_restart_without_cursor_deletes_missing_files", async () => {
    const root = await repository({ "keep.md": "The kept policy.", "gone.md": "The removed policy." });
    const first = await setup(handbook(root));
    await first.sync();
    await first.agent.dispose();
    await rm(join(root, "gone.md"));
    await commit(root, {});
    const second = await setup(handbook(root), { store: first.store }, createMemoryCheckpointStore());
    const [report] = await second.sync();
    assert.equal(report?.deleted, 1);
    assert.deepEqual(await storedIds(first.store), ["git:handbook/keep.md"]);
    assert.equal(second.embeddings.calls(), 0, "the kept file is not embedded again");
  });

  it("git_listing_interrupted_by_a_restart_starts_over", async () => {
    const root = await repository({ "a.md": "Alpha policy.", "b.md": "Beta policy.", "c.md": "Gamma policy." });
    const connector = handbook(root, { pageSize: 1, maxPages: 1 });
    const first = await setup(connector);
    await first.agent.commands.run("rag:reindex", {});
    assert.deepEqual(await storedIds(first.store), ["git:handbook/a.md"]);
    await first.agent.dispose();
    const second = await setup(connector, { store: first.store }, first.checkpoints);
    const [report] = await second.sync();
    assert.deepEqual([report?.state, report?.deleted], ["indexed", 0], "a file the first process listed is not taken for a missing one");
    assert.equal((await storedIds(first.store)).length, 3);
  });

  it("git_worktree_config_pointing_elsewhere_is_refused", async () => {
    const root = await repository({ "a.md": "Alpha policy." });
    git(root, "config", "core.worktree", await tempDir());
    const { sync, store } = await setup(handbook(root));
    const [report] = await sync();
    assert.match(report?.message ?? "", /not the top level/);
    assert.deepEqual(await storedIds(store), []);
  });

  it("git_cursor_over_an_empty_store_lists_again", async () => {
    const root = await repository({ "a.md": "Alpha policy." });
    const first = await setup(handbook(root));
    await first.sync();
    await first.agent.dispose();
    const second = await setup(handbook(root), {}, first.checkpoints);
    await second.sync();
    assert.deepEqual(await storedIds(second.store), ["git:handbook/a.md"]);
  });

  it("git_rewritten_history_resyncs", async () => {
    const root = await repository({ "a.md": "Alpha policy.", "b.md": "Beta policy." });
    const { sync, store } = await setup(handbook(root));
    await sync();
    // The clone is made again from other history: the saved commit no longer exists.
    await rm(join(root, ".git"), { recursive: true });
    await rm(join(root, "a.md"));
    git(root, "init", "-q", "-b", "main");
    await commit(root, {});
    const [report] = await sync();
    assert.equal(report?.state, "indexed");
    assert.deepEqual(await storedIds(store), ["git:handbook/b.md"]);
  });

  it("changed_grants_reach_unchanged_documents", async () => {
    const root = await repository({ "a.md": "Alpha policy." });
    const first = await setup(handbook(root));
    await first.sync();
    await first.agent.dispose();
    const second = await setup(handbook(root, { grants: { groupIds: ["sales"] } }), { store: first.store }, first.checkpoints);
    await second.sync();
    assert.deepEqual(await found(first.store, "policy", ["staff"]), []);
    assert.deepEqual(await found(first.store, "policy", ["sales"]), ["git:handbook/a.md"]);
    assert.equal(second.embeddings.calls(), 0);
  });

  it("changed_glob_removes_files_it_no_longer_matches", async () => {
    const root = await repository({ "a.md": "Alpha policy.", "b.txt": "Beta policy.", "c.js": "// not a document" });
    const first = await setup(handbook(root));
    await first.sync();
    assert.deepEqual(await storedIds(first.store), ["git:handbook/a.md", "git:handbook/b.txt"]);
    await first.agent.dispose();
    const second = await setup(handbook(root, { glob: "**/*.md" }), { store: first.store }, first.checkpoints);
    await second.sync();
    assert.deepEqual(await storedIds(first.store), ["git:handbook/a.md"]);
  });

  it("git_hostile_config_is_refused", async () => {
    const root = await repository({ "a.md": "Alpha policy." });
    const marker = join(await tempDir(), "ran");
    await writeFile(
      join(root, ".git/config"),
      `${await readFile(join(root, ".git/config"), "utf8")}\n[core]\n\tfsmonitor = touch ${marker}\n`,
    );
    const { sync, store, notes } = await setup(handbook(root));
    const [report] = await sync();
    assert.equal(report?.state, "failed");
    assert.deepEqual(await storedIds(store), []);
    await assert.rejects(readFile(marker), /ENOENT/, "the configured program did not run");
    assert.equal(JSON.stringify([report, notes()]).includes(marker), false, "the config value is not reported");
  });

  it("git_symlink_is_not_indexed", async () => {
    const secret = join(await tempDir(), "secret.md");
    await writeFile(secret, "The secret policy.");
    const root = await repository({ "a.md": "Alpha policy.", "later.md": "Later policy." });
    await symlink(secret, join(root, "link.md"));
    await commit(root, {});
    const { sync, store } = await setup(handbook(root));
    await sync();
    assert.deepEqual(await storedIds(store), ["git:handbook/a.md", "git:handbook/later.md"]);
    await rm(join(root, "later.md"));
    await symlink(secret, join(root, "later.md"));
    await commit(root, {});
    await sync();
    assert.deepEqual(await storedIds(store), ["git:handbook/a.md"], "a file that became a link is deleted");
  });

  it("git_path_with_space_is_indexed", async () => {
    const root = await repository({ "my notes.md": "The spaced policy.", "café.md": "The accented policy." });
    const { sync, store } = await setup(handbook(root));
    await sync();
    const page = await store.listByThread?.({ tenantId: "prism", resourceId: "rag", threadId: "default", limit: 10 });
    assert.deepEqual(page?.records.map((record) => record.metadata?.path).sort(), ["café.md", "my notes.md"]);
    assert.ok((await storedIds(store)).every((id) => /^git:handbook\/sha256-[0-9a-f]{32}$/.test(id)));
    await rm(join(root, "my notes.md"));
    await commit(root, {});
    assert.equal((await sync())[0]?.deleted, 1);
  });

  it("git_bad_file_is_withheld_and_the_sync_goes_on", async () => {
    const root = await repository({ "good.md": "The good policy.", "bad.md": "The first policy." });
    const { sync, store } = await setup(handbook(root));
    await sync();
    await commit(root, { "bad.md": new Uint8Array([0xe9, 0xff]), "huge.md": "x".repeat(1_048_577) });
    const [report] = await sync();
    assert.deepEqual([report?.state, report?.code, report?.withheld], ["partial", "documents_withheld", 2]);
    assert.deepEqual(await found(store, "policy"), ["git:handbook/good.md"], "the old text of the broken file is not readable");
  });

  it("git_subdirectory_and_missing_ref_are_refused", async () => {
    const root = await repository({ "docs/a.md": "Alpha policy." });
    const sub = await setup(handbook(join(root, "docs")));
    assert.equal((await sub.sync())[0]?.state, "failed");
    assert.deepEqual(await storedIds(sub.store), []);
    const missing = await setup(handbook(root, { ref: "--output=/tmp/x" }));
    const [report] = await missing.sync();
    assert.match(report?.message ?? "", /no commit at/);
  });

  it("git_bare_repository_is_indexed", async () => {
    const root = await repository({ "a.md": "Alpha policy." });
    const bare = join(await tempDir(), "bare.git");
    git(root, "clone", "-q", "--bare", root, bare);
    const { sync, store } = await setup(handbook(bare, { ref: "main" }));
    assert.equal((await sync())[0]?.state, "indexed");
    assert.deepEqual(await storedIds(store), ["git:handbook/a.md"]);
  });
});
