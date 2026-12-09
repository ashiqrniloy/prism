# Phase 20 Part B — coding tools: writes that keep bytes, modes and links, protected paths, a working `git_commit`, and usable sandboxes

## Objectives

- Stop `write` and `edit` from changing what they were not asked to change. `atomicWriteUtf8File` (`packages/tools/coding/src/agent/atomic-write.ts:9-23`) writes a fresh temp file and renames it over the target, so a `0600` file becomes `0644`, a `0755` script loses its execute bit, an edited symlink is replaced by a regular file (the link target is left unchanged while the tool reports success), and a hardlink peer keeps the old content (tools-coding TC-S3).
- Stop `edit` from corrupting files it cannot represent. It decodes the whole file with `buffer.toString("utf-8")` (`agent/edit.ts:267`), so every invalid byte becomes U+FFFD on write-back, and it normalises every line ending in the file (`agent/edit-diff.ts:16-30`, `agent/edit.ts:270-285`), so untouched lines show up in `git diff` (tools-coding TC-D1, TC-D2).
- Give the root protected paths. Inside the coding roots, `.env`, `.npmrc`, `.github/workflows/*`, `.husky/*`, `.prism/*` and `package.json` are read and written with no ask (`src/hard-deny.ts:77-106`) (tools-coding TC-S4).
- Make `git_commit` work, or not offer it. The package passes `ToolsOptions` to `createGitTools` (`src/index.ts:216`), which has no `commitIdentity`, so every commit fails with "commitIdentity name and email are required for git commit" (`agent/git.ts:798-801`), while the tool is sent to the model every turn (tools-coding TC-D3).
- Make the sandbox backends usable: a lexical root check for container roots (tools-coding TC-D4), writes over about 96 KiB that work and are atomic (tools-coding TC-D5), and `grep`, `read` and `edit` that do not spend two to four sandbox execs per file (tools-coding TC-P1).

## Expected Outcome

- `write` and `edit` keep the target's permission bits, write through a symlink to the file it names (after the hard-deny hook has already checked that file's realpath), and keep hardlinks shared. A new file gets the process umask's default mode, as `writeFile` gives today.
- `edit` refuses a file that is not valid UTF-8 or has a NUL byte in its first 8 KiB, with an error that names the reason and changes nothing. A successful edit changes only the bytes of the matched regions; every other byte, including each line's own ending, is unchanged.
- The `tool.call` hard-deny hook checks every path argument against a protected-path list after realpath. The package ships default read and write lists; the host adds entries through `protectedPaths`. A protected read or write asks (`.git/` writes deny). `grep` and `glob` skip read-protected files when they walk a directory.
- `git_commit` uses `git.commitIdentity` from config, else the repository's identity, else the user's global identity. With none, `git_commit` is not registered and an `info` status note says why. The workspace service uses the same identity.
- With a container backend, path arguments are checked lexically against the sandbox root (`/workspace`), not realpathed on the host. A package-built sandbox is closed on agent dispose.
- Sandbox `write`/`edit` of any size up to the existing input cap succeed, write to a temp file and rename, and keep the target's mode. Sandbox `grep` costs one exec to find candidate files plus one exec per batch of files read; `read` costs one exec.

This plan implements roadmap **Phase 20 Part B** (the Phase 20 entry is written by plan 241 Task 2; it is not in `roadmap.md` until that task runs). Ships in 0.15.0; this plan bumps no version and publishes nothing (plan 252 does). It changes one package (`@arnilo/prism-tools/coding`): config fields, the hard-deny hook, the file writer and the sandbox operations. It adds no kernel contract and creates or moves no package, so **there is no phase review task**. It runs after plan 241, which makes the hook's path resolver resolve `~`, `@` and `file://` exactly as `read`/`write`/`edit` do (tools-coding TC-S1) and closes the `.git/config` route to host commands (tools-coding TC-S2); Tasks 3 and 5 edit the same files (`src/hard-deny.ts`, `src/targets.ts`) and build on what 241 leaves there. Plan 253 (after 0.15.0) replaces the coding package's containment copies with a kernel contained-path resolver; nothing here pre-empts it. Plan 258 holds the rest of the coding findings (TC-S5–S8, TC-D6–D9, TC-P2, TC-P3, TC-C1); plan 275 holds the coding features. Every assumption below was read on 2026-12-05 at `86ca1fba` plus the uncommitted tree; the probe scripts named in References are in the git-ignored `code-reviews/2026-12-05-non-memory/probes/tools-coding/` folder, so each scenario is restated in full and each defect task turns its probe into a named test first.

Code-reality findings recorded while drafting (2026-12-05):

- TC-D4 is latent from package config today. `sandbox: "docker"` always fails closed (`src/sandbox.ts:54`), and `sandbox: "e2b"` calls `createE2BSandbox({})` (`src/sandbox.ts:53`), which throws "createE2BSandbox requires apiKey or client" (`security/e2b-sandbox.ts:731-733`) before anything else, so no container backend reaches `selected.tools` and `toolRoot` never becomes `/workspace`. Task 5 fixes the hook for container roots and adds the one config field that lets `sandbox: "e2b"` build (an `e2b.apiKey` credential ref); that field needs the owner's approval (see Task 5).
- Every package-built sandbox has a lifetime cap of 100 execs. `DEFAULT_MAX_COMMANDS = 100` (`security/sandbox-limits.ts:16`) is checked against a counter that is never reset (`security/native-sandbox.ts:407-411`, `docker-sandbox.ts:650-654`, `e2b-sandbox.ts:505-512`), and the package passes no limits (`src/sandbox.ts:52-53`). With `sandbox: "native"` every file-tool call goes through `execFile` (`src/sandbox.ts:71-85`), and `read` costs three execs, so the file tools stop working after about thirty reads. Task 7 handles this with TC-P1, under the enabling rule: cutting execs per call does not make sandbox mode usable while the cap stays at 100 for the agent's lifetime.

Owner decisions this plan needs: (1) Task 5's `e2b.apiKey` config field, without which `sandbox: "e2b"` stays unreachable from config (**approved 2026-12-06**); (2) Task 7's default `maxCommands` for package-built sandboxes (proposed 10,000); (3) whether a host may waive one shipped protected-path default (Task 3 ships no waiver; hosts can only add entries).

Cost knobs: none added. Protected paths add one host `ask` per protected call; Task 3 documents it.

## Tasks

- [x] Task 1: Atomic writes keep the file's mode, write through symlinks, and keep hardlinks
  - Acceptance Criteria:
    - Functional:
      - `atomicWriteUtf8File` `lstat`s the target first. For a regular file it creates the temp file with mode `0600`, writes, `chmod`s the temp to the target's permission bits (`mode & 0o7777`), then renames over the target.
      - A symlink target is followed: the write goes to `realpath(target)` (temp file in that directory, rename over the real file), and the link stays a link. A dangling symlink is refused with `Error("write target is a dangling symlink: <path>")`; the tool returns it as an error result and writes nothing.
      - A target with `nlink > 1` is written in place (open with truncate, write, `fsync`) so every hardlink sees the new content. This path is not atomic; the doc comment and README say so.
      - A new file is created with `0o666 & ~process.umask()`, which is what `writeFile` gives today. (Executed as: the temp file for a new target is opened with `0o666` and the kernel applies the umask, so `process.umask()` is never called; there is no prior mode to protect.)
      - Abort before the rename unlinks the temp file, as today.
      - `write`, `edit` and `language/intelligence.ts:636` (rename edits) all use it, so all three gain the behavior.
    - Performance: one extra `lstat` per write, plus one `realpath` only for a symlink target.
    - Code Quality: one function; no new export. Owner and group are not preserved (a non-root process cannot `chown`); the doc comment says so.
    - Security: a secret file never passes through a world-readable mode: the temp file is `0600` until `chmod`. Following a symlink cannot reach outside the roots, because the hard-deny hook already realpaths every target (`src/hard-deny.ts:59`, via `realpathNearest`) and denies an outside realpath; this task adds a test that pins that ordering.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/coding/src/agent/atomic-write.ts:1-23`; callers `agent/write.ts:54`, `agent/edit.ts:96`, `agent/language/intelligence.ts:636`
      - `src/hard-deny.ts:42-61` (realpath containment), `src/security/path-containment.ts:21-36` (`realpathNearest`)
      - Node `fs/promises` `lstat`, `realpath`, `chmod`, `open(path, "r+")` (Bun implements the same API)
    - Options Considered:
      - Write in place always (no temp file) — rejected: a crash or abort mid-write leaves a truncated file; the temp-and-rename durability is why the helper exists.
      - Refuse symlink targets — rejected: editing a file through an in-root symlink is ordinary (for example `CLAUDE.md -> AGENTS.md`), and the hook already checked the realpath.
      - Copy owner and group too — rejected: needs privileges the process does not have.
    - Chosen Approach:
      - `lstat`, follow a link to its realpath, keep the mode with a `0600` temp and `chmod` before rename, and write in place only for multiply-linked files.
    - API Notes and Examples:
      ```ts
      // unchanged signature
      await atomicWriteUtf8File(target, content, { signal });
      // 0600 secret stays 0600; run.sh 0755 stays 0755; link.txt -> real.txt updates real.txt, link stays a link
      ```
    - Files to Create/Edit:
      - `packages/tools/coding/src/agent/atomic-write.ts`: the change above
      - `packages/tools/coding/src/agent/__tests__/atomic-write.test.ts`: new cases
      - `packages/tools/coding/src/__tests__/hard-deny.test.ts`: the symlink-out-of-root ordering test
      - `packages/tools/coding/README.md` ("Cost, security, and failure behavior"), `CHANGELOG.md`
    - References:
      - tools-coding TC-S3; probe `probes/tools-coding/p3.ts` (cases 1 and 2)
  - Test Cases to Write:
    - `write_keeps_0600_mode` (the probe's first case): a `0600` file written by `write` is still `0600`. Fails if the temp file's mode is not copied.
    - `edit_keeps_execute_bit`: a `0755` script edited by `edit` is still `0755`.
    - `edit_through_symlink_updates_the_target_and_keeps_the_link`: `link.txt -> real.txt`; after `edit`, `link.txt` is still a symlink and `real.txt` has the new text. Fails if the rename replaces the link.
    - `dangling_symlink_is_refused`.
    - `hardlink_peer_sees_the_edit`: `h1` and `h2` are one inode; editing `h1` changes `h2`.
    - `temp_file_is_never_world_readable`: a write aborted after the temp file is created leaves no temp file, and a spy on `open` sees mode `0600`.
    - `symlink_to_outside_root_is_denied_before_the_tool_runs` (hard-deny): `ws/out.txt -> ../outside.txt`; the hook denies `write {path:"out.txt"}`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — what `write`/`edit` do to mode, links and hardlinks
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`: "Cost, security, and failure behavior" (mode kept, symlinks followed, hardlinked files written in place)
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-06):
    - `packages/tools/coding/src/agent/atomic-write.ts` rewritten, same signature and no new export. `lstat` the target; a symlink is resolved with `realpath` (ENOENT → `write target is a dangling symlink: <path>`) and the realpath is `lstat`ed again; a regular file with `nlink > 1` is written in place (`open(r+)`, `truncate(0)`, `writeFile`, `sync`); otherwise the temp `.prism-write-<16 hex>` is opened `wx` with `0o600` (existing target) or `0o666` (new file, umask applies), written, `fchmod`ed to `mode & 0o7777`, abort-checked, then renamed. Any failure unlinks the temp. The helper uses the `node:fs/promises` default object (`fs.open`, …) so the test can spy on `open`.
    - The abort signal is no longer passed into the write itself (a `FileHandle.writeFile` call); it is checked after the `lstat` and after the temp is written, before the rename, which is the same abort point as before. The in-place hardlink path checks the signal only before opening.
    - A directory target still fails at the rename and leaves no temp (existing test unchanged).
    - Tests: `src/agent/__tests__/atomic-write.test.ts` gains `write_keeps_0600_mode`, `edit_keeps_execute_bit`, `edit_through_symlink_updates_the_target_and_keeps_the_link`, `dangling_symlink_is_refused` (helper error text and the `write` tool's error result, nothing written), `hardlink_peer_sees_the_edit`, `new_file_gets_the_umask_default_mode` (added: pins the new-file rule), `temp_file_is_never_world_readable` (spies `open`, sees `0o600`, aborts after the temp opens, target unchanged, no temp left). `src/__tests__/hard-deny.test.ts` gains `symlink_to_outside_root_is_denied_before_the_tool_runs` (`ws/out.txt -> ../outside.txt`, relative `write {path:"out.txt"}` denied). Against the old helper, 6 of the 7 new atomic-write cases fail (the umask case passes on both); all pass now.
    - Checks: `bun run --filter @arnilo/prism-tools test` 1326 pass / 0 fail; `bun run typecheck` clean; biome clean on the touched files; `bun test --timeout=0 src/__tests__/docs.test.ts` 69 pass. No export changed, so no baseline regeneration and no retired-name sweep.
    - Docs: `packages/tools/coding/README.md` "Cost, security, and failure behavior" (mode kept, symlinks followed, dangling refused, hardlinked files written in place and not atomic, owner/group not kept); `CHANGELOG.md` `## [Unreleased]` Security, behavior-changing entry.
    - For later tasks: Task 6's sandbox write should match this behavior (mode kept, symlink followed); Task 2 writes through this helper unchanged.

- [x] Task 2: `edit` refuses files it cannot represent and changes only the matched bytes
  - Acceptance Criteria:
    - Functional:
      - Before matching, `edit` checks the buffer: a NUL byte in the first 8 KiB (the existing `isBinaryBuffer`, `agent/repository/path.ts:92-98`) returns the error result `edit refuses binary file <path>`; bytes that are not valid UTF-8 (`new TextDecoder("utf-8", { fatal: true })` throws) return `edit refuses <path>: not valid UTF-8; use write to replace the whole file`. Nothing is written in either case.
      - Matching still runs on LF-normalised text, with the BOM stripped, exactly as today, so `oldText` written with `\n` still matches a CRLF file.
      - The result is spliced into the original text: each matched region in normalised offsets is mapped back to original offsets, and only those spans are replaced. Inserted text takes the line ending of the region it replaces (the first ending inside the region; if the region has none, the ending of the line it sits on; if the file has no line ending, `\n`). Every byte outside the matched spans is unchanged, including CRLF, LF and lone CR endings and the BOM.
      - `metadata.diff`, `metadata.patch` and the preview are still computed on normalised text, as today.
    - Performance: the offset map stores only the positions of removed `\r` characters (one per CRLF), so its size is the CRLF count, not the file size. Matching cost is unchanged.
    - Code Quality: `normalizeToLF`/`restoreLineEndings`/`detectLineEnding` are internal (`scripts/compat-baseline/arnilo__prism-tools.txt` lists none of them); delete `restoreLineEndings` and `detectLineEnding` if no caller is left (`graft callers`), with no alias.
    - Security: no change to path handling; the error text names the path the model passed, never file bytes.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/coding/src/agent/edit.ts:261-291` (read, decode, normalise, apply, restore, write), `agent/edit-diff.ts:16-30` (line-ending helpers), `:156` (`applyEditsToNormalizedContent`)
      - `agent/repository/path.ts:92-98` (`isBinaryBuffer`, 8 KiB sniff)
      - WHATWG `TextDecoder` `fatal` option (Bun and Node implement it)
    - Options Considered:
      - Detect the encoding (Latin-1, UTF-16) and round-trip it — rejected for this plan: detection is guesswork for 8-bit encodings and would add a dependency; refusing with a pointer to `write` keeps the file intact.
      - Keep normalising and restore the majority ending — rejected: a mixed file still changes on lines the model never touched.
    - Chosen Approach:
      - Refuse early, match on normalised text, splice into the original through a CR-removal offset map.
    - API Notes and Examples:
      ```ts
      // "a\nb\r\nc\rd\n" with edit a -> A  becomes "A\nb\r\nc\rd\n" (was "A\nb\nc\nd\n")
      // "a\r\nb\nc\n"   with edit a -> A  becomes "A\r\nb\nc\n"    (was "A\r\nb\r\nc\r\n")
      ```
    - Files to Create/Edit:
      - `packages/tools/coding/src/agent/edit.ts`, `packages/tools/coding/src/agent/edit-diff.ts`
      - `packages/tools/coding/src/agent/__tests__/edit.test.ts`, `edit-diff.test.ts`
      - `packages/tools/coding/README.md` (`edit` row), `CHANGELOG.md`
    - References:
      - tools-coding TC-D1, tools-coding TC-D2; probe `probes/tools-coding/p3.ts` (cases 3 and 4). TC-D2 is rated medium; it is here because the brief allocates it with TC-D1 and the same lines change.
  - Test Cases to Write:
    - `latin1_file_is_refused_unchanged` (the probe): `// été\nint x;` stored as Latin-1, edit `int x;` → error result; the file's bytes are identical (fails today: `é` becomes `EF BF BD`).
    - `binary_file_with_nul_is_refused` (the probe's `00 FF FE 41 42 0A`).
    - `mixed_endings_outside_the_match_are_kept`: `"a\nb\r\nc\rd\n"` → `"A\nb\r\nc\rd\n"`.
    - `crlf_first_file_does_not_convert_lf_lines`: `"a\r\nb\nc\n"` → `"A\r\nb\nc\n"`.
    - `inserted_lines_take_the_region_ending`: in a CRLF file, `newText: "x\ny"` is written as `x\r\ny`.
    - `bom_is_kept`.
    - `multi_edit_offsets_map_correctly_after_crlf`: two edits after several CRLF lines land on the right bytes.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — `edit` refuses non-UTF-8 and binary files, and keeps line endings
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`: the `edit` row in the tool reference
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-06):
    - `agent/edit.ts`: after the size checks, `isBinaryBuffer(buffer)` → `edit refuses binary file <path>`; then a module-level `TextDecoder("utf-8", { fatal: true, ignoreBOM: true })` decodes (`ignoreBOM` keeps the BOM so `stripBom` still sees it); a throw → `edit refuses <path>: not valid UTF-8; use write to replace the whole file`. Both return before matching and write nothing. The write is now `bom + spliceReplacementsIntoOriginal(content, applied.replacements)`; diff/patch/preview still use the normalised `baseContent`/`newContent`. Header doc comment says so.
    - `agent/edit-diff.ts`: `applyEditsToNormalizedContent` also returns `replacements` (the matched regions sorted by offset, LF `newText`); `TextReplacement` is exported from the module. New `spliceReplacementsIntoOriginal(original, replacements)`: `removedCrPositions` records the normalised offset of each CRLF's removed `\r` (array size = CRLF count; a lone CR is a same-length substitution and needs no entry), and a normalised offset `n` maps to `n + #{p < n}`, which puts a region start before a CRLF's `\r` and a region end after its `\n`, so a pair is never split. Inserted text takes the first ending at or after the region start (inside the region if it has one, else the ending of the line it sits on); an unterminated last line takes the ending before it; a file with no ending uses `\n`. `detectLineEnding` and `restoreLineEndings` are deleted (no caller left; not in `arnilo__prism-tools.txt`, only in the stale `prism-coding-agent`/`prism-coding-tools` baselines of retired packages), no alias.
    - Tests: `edit-diff.test.ts` gains `mixed_endings_outside_the_match_are_kept`, `crlf_first_file_does_not_convert_lf_lines`, `inserted_lines_take_the_region_ending` (CRLF line, ending inside the region, lone CR, unterminated last line, no ending), `multi_edit_offsets_map_correctly_after_crlf`; the old `detectLineEnding/restoreLineEndings` test is reduced to `normalizeToLF`. `edit.test.ts` gains `latin1_file_is_refused_unchanged` (bytes identical), `binary_file_with_nul_is_refused` (the probe's `00 FF FE 41 42 0A`), `bom_is_kept` (BOM plus mixed endings), and an edit-tool `mixed_endings_outside_the_match_are_kept` that also checks the patch is on normalised text. The existing "BOM + CRLF preserved" test still passes. The new cases were not run against the old code; they fail there by construction (old code decoded lossily and rewrote every ending to the first one).
    - Checks: `bun test` on `edit.test.ts` + `edit-diff.test.ts` 53 pass; `bun run --filter @arnilo/prism-tools test` 1333 pass / 1 fail, the one failure being `hard_deny_decision_budget` (a wall-clock budget, 1,000 decisions < 50 ms, measured 53–77 ms with load average ~25 on this machine; Task 2 does not touch the hook, and it passed once in a targeted rerun); `bun run typecheck` clean; biome clean on the four touched files; `bun test --timeout=0 src/__tests__/docs.test.ts` 69 pass; `bun scripts/release.mjs gate`: no `@arnilo/prism-tools` compat change (its only line is the pre-existing range bump for plan 252; the other failures are pre-existing memory compat, tarball and kernel budget lines). No baseline regeneration, no retired-name sweep (internal helpers only).
    - Docs: README `edit` row (refusals, endings and BOM kept); `CHANGELOG.md` `## [Unreleased]` Fixed, behavior-changing entry.
    - For later tasks: Task 6/7's sandbox `edit` goes through the same `edit.ts` flow, so it gets the refusals and the splice unchanged; the refusal reads the whole buffer, so Task 7's one-exec read must still return the full file bytes.

- [x] Task 3: Protected paths inside the roots, with shipped defaults the host can extend
  - Acceptance Criteria:
    - Functional:
      - New config field `protectedPaths?: { read?: readonly ProtectedPathEntry[]; write?: readonly ProtectedPathEntry[] }`, where an entry is a pattern string or `{ pattern, decision?: "ask" | "deny" }` (default `"ask"`). Host entries are added to the shipped defaults; they do not replace them. `guard: "off"` and a loaded policy package do not turn protected paths off.
      - Pattern forms, all relative to the root that contains the path and matched case-insensitively: a name with no `/` (one optional `*` wildcard, for example `.env`, `.env.*`, `*.pem`) matches the path's basename at any depth; a pattern ending in `/` (for example `.github/workflows/`) matches that directory wherever its segments appear as a contiguous run, the directory itself included, and every path under it (so `.git/` covers `sub/.git/config` and a worktree's `.git` file, as plan 241's rule did); any other pattern with a `/` is an exact root-relative path. (Amended at execution: "at any depth from the root" read as anchored at the root would have dropped 241's nested-`.git` deny.) An invalid pattern (empty, absolute, containing `..`, more than one `*`, over 256 characters) or more than 128 entries per list fails `createAgent` with `prism-tools-coding: protectedPaths.<list>[i] …`.
      - Shipped read defaults (decision `ask`): `.env`, `.env.*` (except `.env.example`, `.env.sample`, `.env.template`), `.npmrc`, `.pypirc`, `.netrc`, `.git-credentials`, `*.pem`, `*.key`, `id_rsa*`, `id_ed25519*`, `id_ecdsa*`, `.aws/`, `.ssh/`, `.docker/config.json`, `.kube/config`.
      - Shipped write defaults: every read default, plus `.github/workflows/`, `.gitlab-ci.yml`, `.circleci/`, `.husky/`, `.prism/`, `.claude/`, `package.json`, `.gitattributes`, `.gitmodules` (decision `ask`), and `.git/` (decision `deny`). If plan 241 left a separate `.git/` write check in `src/hard-deny.ts`, this task replaces it with the `.git/` default entry and keeps 241's test passing, so there is one mechanism.
      - The hard-deny hook applies the lists after the containment check, on the realpath the containment check computed (`realpathNearest`), so an in-root symlink to `.env` is matched as `.env`. Read-effect tools (`read`, `grep`, `glob`, `diagnostics`) check the read list; `write`, `edit`, `delete`, `move` (both `from` and `to`) check the write list. The strictest decision of all matches wins (`deny` over `ask`). The ask reason names the list and the pattern, never file content: `read of a protected path (.env)`.
      - `grep` and `glob` walking a directory skip files that match the read list, and report the count as `filesSkippedProtected` in the result metadata. A file named directly in `path` is decided by the hook, as above. The predicate travels as `skipPath` on the repository request; a backend that does not honor it (no `filesSkippedProtected` in its result: host index, sandbox operations, custom backends) has its skipped files dropped by the tool after the fact.
      - `shell` is not covered (it can read any file); the README says so and points to the sandbox and to the guard.
      - Secret redaction in tool output is not reimplemented here. The README points to `@arnilo/prism-extensions/guardrail-packs` `output-secrets` with `stages: ["output", "tool_result"]`, which already redacts secret shapes in tool results.
    - Performance: patterns compile once at setup into a basename set, a basename-wildcard list, a directory-prefix list and an exact-path set; a decision is one `relative()` plus at most one pass over the segments and the lists. No glob engine (the package's glob matcher backtracks, tools-coding TC-S7, plan 258).
    - Code Quality: one module `src/protected-paths.ts` holding the defaults as data and the matcher; the hook calls it. No duplicate containment helper (plan 253 consolidates those).
    - Security: an ask outranks an `allow` from `approval` in the `tool.call` combination (`src/hooks/bus.ts`, deny > rewrite > ask), so a protected path asks even with `approval({ mode: "auto" })`. With no `host.ui` answer the run suspends, as every ask does. Matching is on the realpath, so `..`, symlinks and the `~`/`@`/`file://` forms (resolved by plan 241) cannot route around it.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/coding/src/hard-deny.ts:42-106`, `src/targets.ts:25-37` (`PATH_ARG_KEYS`), `:93-109`
      - `src/hooks/bus.ts` (`tool.call` combination), `packages/extensions/approval/src/index.ts:166` (approval reads `coding.targets`)
      - `packages/tools/coding/src/agent/repository/walk.ts:14,78`, `path.ts:68-70` (`shouldSkipName`), `search.ts:150,204`, `glob.ts:29,89`
      - `packages/extensions/guardrail-packs/README.md` (`output-secrets` pack, `tool_result` stage)
      - REPORT §7.3 "Protected paths" row (planned here, per the brief)
    - Options Considered:
      - Deny protected paths outright — rejected: a coding agent legitimately edits `package.json` and CI files; asking keeps the human in the loop without blocking the work. `.git/` stays a deny, as plan 241 set it.
      - Let the host replace the defaults — rejected for this plan: the brief and REPORT §7.3 ask for defaults the host extends. Whether a host may waive a single default entry is an owner decision named in the header; this plan ships none.
      - Reuse `compileGlob` — rejected: it backtracks exponentially (TC-S7) and `**` semantics are wider than needed.
      - Enforce in each tool instead of the hook — rejected: the hook is the package's one decision point (plan 233), and approval reads the same targets.
    - Chosen Approach:
      - A small fixed-form matcher, defaults as data, enforced in the hard-deny hook after realpath, plus a skip predicate in the repository walk for directory scans.
    - API Notes and Examples:
      ```jsonc
      { "root": "/srv/app",
        "protectedPaths": {
          "read":  ["config/secrets.yaml"],
          "write": [{ "pattern": "migrations/", "decision": "deny" }] } }
      ```
      ```ts
      export type ProtectedPathEntry = string | { readonly pattern: string; readonly decision?: "ask" | "deny" };
      export const DEFAULT_PROTECTED_READ: readonly ProtectedPathEntry[];
      export const DEFAULT_PROTECTED_WRITE: readonly ProtectedPathEntry[];
      ```
    - Files to Create/Edit:
      - `packages/tools/coding/src/protected-paths.ts`: new (defaults, compile, match)
      - `packages/tools/coding/src/hard-deny.ts`: apply the lists after containment; return the realpath from the containment check so it is computed once
      - `packages/tools/coding/src/config.ts`: `protectedPaths` type and schema
      - `packages/tools/coding/src/index.ts`: compile at setup, pass to the hook and to the repository options
      - `packages/tools/coding/src/agent/repository/walk.ts`, `types.ts`, `search.ts`, `glob.ts`: an optional `skipPath(absPath)` predicate and the `filesSkippedProtected` count (tentative: the walk may already expose a filter that fits; confirm with `graft skeleton`)
      - `packages/tools/coding/src/__tests__/protected-paths.test.ts`: new
      - `packages/tools/coding/src/index.ts` exports and `scripts/compat-baseline/arnilo__prism-tools.txt` (additive: `ProtectedPathEntry`, `DEFAULT_PROTECTED_READ`, `DEFAULT_PROTECTED_WRITE`, `ToolsCodingConfig.protectedPaths`, the search/glob result field); regenerate with `bun scripts/release.mjs gate --update-baseline`, diff and attribution in the task note
      - `packages/hosts/host-builder/data/api.json`: regenerate with `bun scripts/host-builder-index.mjs` (tentative: only if the index lists the changed types)
      - `packages/tools/coding/README.md`, `docs/coding-security.md`, `CHANGELOG.md`
      - `apps/prism-agent/src/host/coding.ts`: no code change expected; its suite must stay green (its scenarios do not touch protected files; confirm in the note)
    - References:
      - tools-coding TC-S4; REPORT §2.2 row "No protected paths inside the root"; REPORT §7.3 "Protected paths" row; plan 241 (TC-S1 resolver, TC-S2 `.git/` handling)
  - Test Cases to Write:
    - `read_of_dotenv_asks` (the finding's scenario): `read {path:".env"}` returns `{ ask }` naming `.env`. Fails today (no decision).
    - `write_to_workflow_asks`, `write_to_package_json_asks`, `write_under_dot_git_is_denied`.
    - `symlink_to_dotenv_is_matched_on_its_realpath`: `ws/cfg -> .env`; `read {path:"cfg"}` asks.
    - `host_entry_extends_defaults`: a host `read` entry asks and `.env` still asks.
    - `deny_beats_ask_across_lists`: `move {from:".env", to:".git/x"}` is denied.
    - `env_example_is_not_protected`.
    - `ask_survives_approval_auto`: with `approval({ mode: "auto" })` loaded, `read .env` still asks.
    - `grep_directory_scan_skips_protected_files`: with `includeHidden: true`, a match inside `.env` is not returned and `filesSkippedProtected` is 1.
    - `invalid_protected_pattern_fails_the_load_naming_the_entry`.
    - `ask_reason_names_the_pattern_not_the_content`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a config field, new asks on default paths, a result field
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`: `protectedPaths` in Configuration (both default lists in full), "Hard denies and the `coding.targets` service", and "Cost, security, and failure behavior" (one ask per protected call; `shell` not covered; redaction through guardrail-packs)
      - `docs/coding-security.md`: protected paths beside the root containment paragraph
      - `CHANGELOG.md`: `## [Unreleased]`, Security (behavior-changing)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-06):
    - New `packages/tools/coding/src/protected-paths.ts`: `DEFAULT_PROTECTED_READ`/`DEFAULT_PROTECTED_WRITE` as data, `compileProtectedPaths(config)` compiles defaults + host entries once into a basename map, a basename-wildcard list (prefix/suffix), a directory-run list and an exact-path map; `match(relativePath)` returns the strictest `{ pattern, decision }`. Matching is case-insensitive (macOS/Windows filesystems; asking more is the safe side). The `.env.*` wildcard skips `.env.example`/`.sample`/`.template` (a fixed exception set keyed on that pattern, so a host `.env.*` entry gets the same exceptions). Validation errors name the host's own index (`protectedPaths.read[1] has an empty, . or .. segment`); `*` is allowed only in a bare file name; more than 128 host entries in a list fails. The config schema also caps each list at 128 and each pattern at 256 (`anyOf` string / `{ pattern, decision }`, `additionalProperties: false`).
    - `src/hard-deny.ts`: the containment checker now returns the realpath relative to every root that holds it (`/`-separated); the hook picks the read list for `read`/`grep`/`glob`/`diagnostics` and the write list for `write`/`edit`/`delete`/`move`, returns `{ deny }` on the first deny match, otherwise `{ ask: "<list> of a protected path (<pattern>)" }` after all paths are checked. Plan 241's `GIT_DIR_GUARDED_TOOLS`/`hasGitSegment` are deleted; the `.git/` default entry replaces them and keeps the reason `path is inside a git directory`, so `writes_under_any_git_dir_are_denied` passes unchanged. `HardDenyOptions.protectedPaths` (default: the shipped lists) is the one new option.
    - `src/index.ts`: compiles once at setup (an invalid entry fails `createAgent`), passes the lists to the hook, and sets `options.repository.skipPath` from the read list; the sandbox selection receives the same `options.repository`. `src/config.ts`: `protectedPaths` type and schema.
    - Repository: `RepositoryPathSkip` type; `skipPath` on `RepositorySearchRequest`/`RepositoryGlobRequest`, on `GrepToolOptions`/`GlobToolOptions`, on `ToolsOptions.repository` and the sandbox composition's `repository` option; optional `filesSkippedProtected` on both results. `searchLocal`/`globLocal` (local and git-aware backends) skip in the walk without reading. The tools pass `skipPath` and, when the result lacks `filesSkippedProtected`, drop skipped paths with the internal `filterSkippedPaths` (keeping a file named directly as `path`). `grep` and `glob` metadata gain `filesSkippedProtected`. No walk change was needed (`walk.ts` untouched).
    - Tests: new `src/__tests__/protected-paths.test.ts` (15): the ten planned cases plus `grep_skips_protected_files_from_a_backend_that_ignores_skip_path`, `guard_off_keeps_protected_paths` and `package_grep_skips_protected_files_and_host_entries` (package wiring, host read entry, no secret in the transcript). `ask_survives_approval_auto` runs a real agent with `approval({ mode: "auto" })`: one confirm, denied → no content, approved → content. The new tests were not run against the old code; they fail there by construction (no decision, no skip).
    - Reference host: `apps/prism-agent/src/__tests__/hooks-trust.test.ts` `reference_host_model_write_cannot_enable_a_hook` had the model write `.prism/hooks.json` under approval `edits` and asserted it landed; that write now asks and, with no host UI, is not written. The test now asserts that, then plants the file (as an approved write would) and keeps the run-2 refusal. No host code change.
    - Checks: `bun run typecheck` clean; `bun run --filter @arnilo/prism-tools test` 1347 pass / 2 fail, both wall-clock budgets (`hard_deny_decision_budget`, the PDF max-page envelope) at load average 55–87. A microbenchmark puts the matcher at about 1 ms per 1,000 decisions against 80–125 ms per 1,000 for the pre-existing `realpath` under this load, so the budget miss is load, not this task. `@arnilo/prism-extensions` 1257 pass / 1 fail (the field-policy microbenchmark, wall-clock, package untouched). `@arnilo/prism-agent` 81 pass after the test change. `docs.test.ts` 69 pass; `security:threat-suites` 52 pass; biome clean on the touched files (import order fixed where these edits caused it); `bun scripts/host-builder-index.mjs` regenerated (`api.json` gains the new exports; it also took in other uncommitted work already in the tree, as 241 recorded), `--check` fresh. `bun scripts/release.mjs gate`: no `@arnilo/prism-tools` compat finding; its only line is the pre-existing range bump (plan 252); memory-system compat, tarball and kernel budget lines pre-existing.
    - Baseline diff (`bun scripts/release.mjs gate --update-baseline`), `arnilo__prism-tools.txt`, additive only, all this task: `+ DEFAULT_PROTECTED_READ`, `+ DEFAULT_PROTECTED_WRITE`, `+ compileProtectedPaths`, `+ ProtectedPathDecision`, `+ ProtectedPathEntry`, `+ ProtectedPathList`, `+ ProtectedPathMatch`, `+ ProtectedPaths`, `+ ProtectedPathsConfig`, `+ RepositoryPathSkip`; widened: `GlobToolOptions`/`GrepToolOptions` (`skipPath?`), `HardDenyOptions` (`protectedPaths?`), `RepositoryGlobRequest`/`RepositorySearchRequest` (`skipPath?`), `RepositoryGlobResult`/`RepositorySearchResult` (`filesSkippedProtected?`), `SandboxCodingToolsOptions.repository` and `ToolsOptions.repository` (`skipPath?`), `ToolsCodingConfig` (`protectedPaths?`). No removals. The same run rewrote `arnilo__prism.txt`, `arnilo__prism-ai.txt` and `arnilo__prism-extensions.txt` from other uncommitted work (provider-kit `allowFinalUsageWithoutDone`, bedrock `endpoint`/`guardrail`, extensions), none from this task, left as the tree states them; `arnilo__prism-memory-system.txt` was restored to HEAD, as plan 241 Task 8 kept that shape change out. Plan 252 regenerates on the release tree.
    - No retired name (the removed constants were internal), no sweep.
    - Docs: README Configuration row (`protectedPaths`), new "Protected paths" subsection under "Hard denies and the `coding.targets` service" (pattern forms, both default lists in full, ask reason, approval interaction, `grep`/`glob` skip), the `.git` bullet now names the list entry, "Cost, security, and failure behavior" (one ask per protected call, `shell` not covered, redaction through guardrail-packs `output-secrets` with `stages: ["output", "tool_result"]`); `docs/coding-security.md` (the "reads and in-root writes never ask" sentence corrected, protected paths described); `CHANGELOG.md` `## [Unreleased]` Security, behavior-changing.
    - For later tasks: Task 5's `containment: "sandbox"` must produce the same root-relative `/`-separated paths for `protectedPaths.*.match` (the hook already takes them from the containment result). Task 7's sandbox `search` should honor `request.skipPath` (and return `filesSkippedProtected`) so protected files are never read; until then the tool drops their matches after the read.

- [x] Task 4: `git_commit` gets an identity or is not registered
  - Acceptance Criteria:
    - Functional:
      - New config field `git.commitIdentity?: { name: string; email: string }` (each 1–256 characters, no newline or NUL; schema-validated, a bad value fails the load naming the field).
      - At setup, when git tools are enabled and not read-only, the package resolves one identity in this order: `git.commitIdentity`; the repository's `git config --get user.name`/`user.email` (today's `configuredIdentity`, `workspace/service.ts:200-213`); the user's global identity from `git config --global --get`, run with `HOME` set to `os.homedir()` and `XDG_CONFIG_HOME` passed through when set, on top of `SAFE_GIT_ENV`.
      - The resolved identity goes to `createGitTools(cwd, { ...options, commitIdentity })` and to `createWorkspaceService` (a new `commitIdentity` option that wins over its own lookup), so worktree commits and `git_commit` agree.
      - With no identity, `git_commit` is not registered (the other git tools are), and an `info` status note says `git_commit is not registered: no commit identity (set git.commitIdentity or git config user.name/user.email)`.
    - Performance: at most four `git config --get` calls at setup, none per turn.
    - Code Quality: one resolver function in the package entry (or `agent/git-identity.ts`); the workspace service stops reading identity itself when one is passed.
    - Security: `git config --get` reads values and runs no helper, hook or filter; the global read adds only `HOME`/`XDG_CONFIG_HOME` to the environment of those calls, never to other git invocations. The identity is not a secret; it appears in the status note only as "set" or "not set".
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/coding/src/index.ts:209-223` (`cwdTools`, `createGitTools(cwd, options)` at `:216`), `src/config.ts:70-73` (`ToolsCodingGitConfig` has only `enabled`)
      - `packages/tools/coding/src/agent/git.ts:303,798-830`, `agent/git-tools.ts:28,64,343-360`
      - `packages/tools/coding/src/workspace/service.ts:196-232` (`configuredIdentity`, `gitFor`)
      - `packages/tools/coding/src/agent/git-exec.ts:46-56` (`SAFE_GIT_ENV`, no `HOME`)
      - `packages/tools/coding/README.md:66` (`git_commit` row); `apps/prism-agent/src/host/coding.ts:43` (passes `principal`, no identity)
    - Options Considered:
      - Keep registering `git_commit` and document the failure — rejected: a tool the model is offered every turn and that can never succeed wastes turns.
      - Invent an identity (`Prism Agent <agent@localhost>`) — rejected: commits under a made-up author are misleading; `configuredIdentity`'s comment already says "never invented".
      - Run all git tools with `HOME` set — rejected: that would load the user's global hooks, filters and fsmonitor settings, which plan 241 is closing.
    - Chosen Approach:
      - Config first, then repository, then a narrowly scoped global read; no identity means no tool.
    - API Notes and Examples:
      ```jsonc
      { "root": "/srv/app", "git": { "commitIdentity": { "name": "Release Bot", "email": "bot@example.com" } } }
      ```
    - Files to Create/Edit:
      - `packages/tools/coding/src/config.ts`, `src/index.ts`, `src/workspace/service.ts`
      - `packages/tools/coding/src/agent/git-identity.ts`: new (internal, not exported)
      - `packages/tools/coding/src/agent/git.ts`: `commitTree` commits under `commitIdentity` (added at execution: the workspace's worktree commits ignored it)
      - `packages/tools/coding/src/__tests__/package.test.ts`, `task5.test.ts`: tool-list assertions set `git.commitIdentity` (added at execution)
      - `packages/tools/coding/src/__tests__/git-commit-identity.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-tools.txt` (additive: `ToolsCodingGitConfig.commitIdentity`, the workspace option); regenerate with `bun scripts/release.mjs gate --update-baseline`
      - `packages/tools/coding/README.md`, `CHANGELOG.md`
      - `apps/prism-agent/src/host/coding.ts`: none expected; its tests must stay green (confirm whether any scenario lists `git_commit` in a tool-count assertion)
    - References:
      - tools-coding TC-D3; probe `probes/tools-coding/p4.ts` (last block); REPORT §2.3 row "`git_commit` can never succeed"
  - Test Cases to Write:
    - `git_commit_without_identity_is_not_registered` (the probe): package with `git` enabled, a scratch repo with no identity and `HOME` pointed at an empty dir → no `git_commit` tool and the `info` note. Fails today (registered, always errors).
    - `configured_identity_commits`: `git.commitIdentity` set → `git_commit {paths:["a.txt"], message:"x"}` succeeds and the commit's author is the configured one.
    - `repository_identity_is_used_when_config_is_absent`.
    - `global_identity_is_used_when_repo_has_none`: `HOME` points at a temp dir with a `.gitconfig`.
    - `global_hooks_are_not_loaded`: that `.gitconfig` also sets `core.fsmonitor` to a marker command; no marker file appears after `git_status`.
    - `workspace_service_uses_the_resolved_identity`.
    - `bad_commit_identity_fails_the_load_naming_the_field`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a config field, and `git_commit` registration
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`: Configuration (`git.commitIdentity`), "Git, checks, todo, ask-user, and principal" (resolution order, unregistered without identity)
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-06):
    - New `packages/tools/coding/src/agent/git-identity.ts` (`resolveCommitIdentity`, internal: not exported from the package): config, else the repository's `git config --get user.name`/`user.email` (safe env, no `HOME`, so no global config), else `git config --global --get` with `HOME` and `XDG_CONFIG_HOME` (when set) added to those two calls only. At most four `git config --get` calls (plus the bound runner's repo-config preflight before each), all at setup; a value with a newline or NUL, a non-zero exit, or a runner error counts as unset. `HOME` is read from `process.env.HOME` first, then `os.homedir()`: Bun's `homedir()` keeps the value from process start, so a test could not point it at a temp dir (Node's reads `HOME` anyway, so behavior is the same).
    - `src/index.ts`: resolves once at setup when git tools would be registered (not read-only, no sandbox tool set, `git.enabled !== false`) or the workspace service is enabled; passes the identity to `createGitTools` for every cwd (worktrees included) and to `createWorkspaceService`. With no identity, `git_commit` is filtered out of the git set and the `info` note is emitted (only when git tools are on). `src/config.ts`: `ToolsCodingGitConfig.commitIdentity` with schema `minLength 1`, `maxLength 256`, `pattern ^[^\n\r\u0000]+$`, `required` both, `additionalProperties: false`.
    - Prerequisite fix found in execution: the workspace service's worktree `commit` and `merge` build commits with `commitTree` (`agent/git.ts`), which ignored `commitIdentity` and relied on the repository's config, so a configured or global identity never reached worktree commits. `commitTree` now passes `-c user.name=… -c user.email=…` when `commitIdentity` is set, as `commit` does. `workspace/service.ts`: new `commitIdentity` option; when given, `configuredIdentity()` returns it and runs no lookup.
    - Tests: new `src/__tests__/git-commit-identity.test.ts` (7, the planned cases; each sets `HOME` to an empty temp dir and unsets `XDG_CONFIG_HOME`, restored after). `git_commit_without_identity_is_not_registered` fails on the old code by construction (the tool was always registered). Existing tool-list assertions that include `git_commit` (`package.test.ts` effects, documented list and the 13-tool count; `task5.test.ts` `git_tools_carry_declared_effects`) now set `git.commitIdentity`, so they no longer depend on the machine's global git config. The reference host (`apps/prism-agent`) has no `git_commit` count assertion; its suite is 81 pass with no change. A host on a machine without any git identity now loses `git_commit` until it sets `git.commitIdentity`.
    - Checks: `bun run typecheck` clean; `bun run --filter @arnilo/prism-tools test` 1355 pass / 1 fail, the wall-clock `hard_deny_decision_budget` at load average ~50 (passes alone, as Task 3 recorded); git, workspace and the new suite 53 pass; `@arnilo/prism-agent` 81 pass; `@arnilo/prism-hosts` 1001 pass; `docs.test.ts` 69 pass; biome clean on the touched files (also fixed the `config.ts` import order). `bun scripts/host-builder-index.mjs` regenerated (`api.json` takes in other uncommitted work too, as before), `--check` fresh.
    - Baseline diff (`bun scripts/release.mjs gate --update-baseline`), `arnilo__prism-tools.txt`, additive only, all this task: widened `ToolsCodingGitConfig` (`commitIdentity?`) and `WorkspaceServiceOptions` (`commitIdentity?`). No removals. The run also rewrote `arnilo__prism.txt`, `arnilo__prism-ai.txt`, `arnilo__prism-extensions.txt` and `arnilo__prism-memory-system.txt` from other uncommitted work; those were restored to their pre-run state. The gate's remaining lines (the `@arnilo/prism-tools` range bump, plan 252) are pre-existing.
    - No retired name, no sweep. Docs: README Configuration row (`git.commitIdentity`), the `git_commit` row in "What it changes", a "Commit identity" paragraph in "Git, checks, todo, ask-user, and principal"; `CHANGELOG.md` `## [Unreleased]` Fixed, behavior-changing.

- [x] Task 5: Container sandboxes: a lexical root check in the hook, a reachable `e2b` backend, and close on dispose
  - Acceptance Criteria:
    - Functional:
      - `createHardDenyHook` takes `containment: "host" | "sandbox"` (default `"host"`). With `"sandbox"`, each path is resolved with `posix.resolve(sandboxRoot, value)` (after plan 241's prefix handling) and is inside when it equals the root or starts with `root + "/"`; no host `realpath` is called. Protected paths (Task 3) match on that lexical path.
      - `index.ts` passes `"sandbox"` when the selected backend is a container (`docker`, `e2b`); `native` shares the host tree and keeps `"host"`.
      - With a container backend, `roots` (extra host roots) and skill directories are not offered as roots, because the sandbox cannot see them; a non-empty `roots` produces a `warn` status note naming the field.
      - New config field `e2b?: { apiKey: string; template?: string }`, where `apiKey` is a credential ref only (`env:`/`keyring:`; a literal fails config validation, as `forge.token` does). `sandbox: "e2b"` resolves it through `prism.credentials.resolve` and passes it to `createE2BSandbox`; without it the backend still fails closed with the existing warning, now naming `e2b.apiKey`. **Owner decision:** approve this field. Without it, `sandbox: "e2b"` stays unreachable from config, and the hook fix ships with only its unit tests.
      - A package-built sandbox adapter that has `close` is closed through `prism.onDispose` (`src/packages/api.ts:271-272`).
    - Performance: the lexical check is string work only; no syscall per path.
    - Code Quality: `selectCodingSandbox` returns the adapter (or a `close` callback) and the containment mode; no second sandbox kind table.
    - Security: the in-sandbox operations already refuse a path outside `/workspace` (`assertSandboxPath`, `security/sandbox-fs-operations.ts:84-97`), so the lexical hook check adds the deny the model sees and the approval package's `coding.targets` decision, and does not widen anything. The API key never appears in a status note, error, event or `inspect()` (E2B errors are already redacted with `createSecretRedactor`, `e2b-sandbox.ts:757`).
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/coding/src/index.ts:151-166,269-286` (sandbox selection, targets, hook), `src/sandbox.ts:51-100`
      - `packages/tools/coding/src/hard-deny.ts:42-61` (host realpath; no resolved root means deny)
      - `packages/tools/coding/src/security/e2b-sandbox.ts:730-760` (`createE2BSandbox` requires `apiKey` or `client`; error redaction), `:719-723` (`close`)
      - `packages/tools/coding/src/security/sandbox-fs-operations.ts:75-97` (`/workspace` default, `assertSandboxPath`)
      - `packages/tools/coding/src/__tests__/sandbox-config.test.ts:21-60`
    - Options Considered:
      - Create `/workspace` on the host — rejected: wrong tree, and on a devcontainer host it checks unrelated files.
      - Skip the hook for container backends — rejected: approval's `coding.targets` decision and the model-visible deny both come from the hook.
      - Leave `e2b` unreachable and only fix the hook — kept as the fallback if the owner declines the config field.
    - Chosen Approach:
      - A containment mode on the hook chosen by the backend kind, the one missing config field for `e2b`, and dispose wiring.
    - API Notes and Examples:
      ```jsonc
      { "root": "/srv/app", "sandbox": "e2b", "e2b": { "apiKey": "env:E2B_API_KEY" } }
      ```
    - Files to Create/Edit:
      - `packages/tools/coding/src/hard-deny.ts`, `src/targets.ts` (posix resolution for sandbox mode), `src/index.ts`, `src/sandbox.ts`, `src/config.ts`
      - `packages/tools/coding/src/__tests__/hard-deny.test.ts`; new `src/__tests__/sandbox-e2b-package.test.ts` (the e2b/config/dispose cases, kept apart because it wraps `createE2BSandbox` through Bun's module mock) instead of `sandbox-config.test.ts` (changed at execution)
      - `packages/tools/coding/src/index.ts` also stops serving the workspace service under a container backend (added at execution, see Notes)
      - `scripts/compat-baseline/arnilo__prism-tools.txt` (additive: `HardDenyOptions.containment`, `CodingTargetsOptions.containment`, `SelectedCodingSandbox.containment`/`close`, `ToolsCodingConfig.e2b`, `ToolsCodingE2BConfig`); regenerate with `bun scripts/release.mjs gate --update-baseline`
      - `packages/tools/coding/README.md` ("Hosted sandboxes", Configuration), `docs/coding-security.md`, `CHANGELOG.md`
    - References:
      - tools-coding TC-D4; probe `probes/tools-coding/p7.ts` (with `/workspace` absent on the host, `read {path:"src/a.ts"}` returned `read denied: path outside coding roots (/workspace)`); the code-reality finding in the header
  - Test Cases to Write:
    - `container_root_relative_path_is_allowed_without_host_workspace` (the probe): hook with `containment: "sandbox"` and root `/workspace` allows `read {path:"src/a.ts"}`. Fails today.
    - `container_root_escape_is_denied_lexically`: `../etc/passwd` and `/etc/passwd` are denied.
    - `container_mode_does_not_touch_the_host_tree`: a spy on `realpath` records no call.
    - `native_backend_keeps_host_containment`.
    - `e2b_api_key_must_be_a_ref`: a literal fails config validation; the error does not contain the value.
    - `e2b_backend_builds_with_a_ref` (with the `e2b` peer stubbed through the module loader, tentative: `mock.module` in Bun) and `e2b_adapter_is_closed_on_dispose`.
    - `extra_roots_warn_with_a_container_backend`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — config fields and the hook's behavior under a container backend
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`: Configuration (`e2b`), "Hard denies and the `coding.targets` service" (lexical check under a container)
      - `docs/coding-security.md`: one sentence on container roots
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-06):
    - Owner approved the `e2b` config field (2026-12-06). `src/config.ts`: `ToolsCodingE2BConfig { apiKey; template? }` (exported type), schema `apiKey` `x-prism-secret` (a literal fails validation, as `forge.token`), `template` 1–256 chars with no whitespace, `required: ["apiKey"]`, `additionalProperties: false`.
    - `src/hard-deny.ts`: `HardDenyOptions.containment` (`"host"` default); `"sandbox"` uses a new `createLexicalChecker` (string work only: `posix.resolve(root, path)`, inside when equal to the root or under `root + "/"`), yielding the same relative paths the protected-path match uses. `src/targets.ts`: `CodingTargetsOptions.containment`; under `"sandbox"` roots and arguments resolve with `posix.resolve` after `expandPath` (the tools' `~`/`@`/`file://` handling), never the host `read` variant fallbacks.
    - `src/sandbox.ts`: `selectCodingSandbox` takes `e2b: { apiKey?, template?, client? }` (`client` lets a host or test inject an E2B client) and returns `containment` (`"sandbox"` when the tool root is `/workspace`, `"host"` for native and failures) and `close`. No `apiKey` and no `client` fails closed with `e2b.apiKey is not set (an env: or keyring: ref)` in the warning. A composition that fails after the adapter is built now closes the adapter.
    - `src/index.ts`: resolves `e2b.apiKey` through `prism.credentials.resolve` (a throw or empty value counts as unset, plus a `warn` note naming the field, never the value); registers `prism.onDispose` for `selected.close` (also when tool wiring failed after building); passes `containment` to targets and the hook; under `"sandbox"` passes no extra roots and no skill list, with a `warn` note when `roots` is non-empty.
    - Finding fixed in execution: once `e2b` builds, setup failed with `ENOENT ... posix_spawn '/usr/bin/git'` because the workspace service (and commit-identity lookup) ran host git with cwd `/workspace`, which does not exist on the host. Under a container backend the workspace service is now not served, with an `info` note (`workspace service unavailable: worktrees are host checkouts and sandbox "e2b" runs in a container`); identity is then not resolved (git tools are already off with any sandbox tool set). README's workspace section says so.
    - Tests: `hard-deny.test.ts` gains five (`container_root_relative_path_is_allowed_without_host_workspace` — fails on the old code by construction, the absent root fails realpath; `container_root_escape_is_denied_lexically`, including the `/workspace-other` sibling prefix; `container_mode_does_not_touch_the_host_tree` — proven with a host symlink `link -> /etc` under the root that the host check denies and the lexical check allows, instead of a `realpath` spy; `container_protected_paths_match_the_lexical_path`; `native_backend_keeps_host_containment`). New `sandbox-e2b-package.test.ts` (6: `e2b_api_key_must_be_a_ref`, `e2b_without_api_key_fails_closed_naming_the_field`, `e2b_backend_builds_with_a_ref` — end to end through a mock provider: `../etc/passwd` is `hook_denied` naming `/workspace`, `src/a.ts` is not — `e2b_adapter_is_closed_on_dispose`, `extra_roots_warn_with_a_container_backend`, `select_reports_sandbox_containment_for_e2b`). The `e2b` peer is not installed here, so the file wraps `createE2BSandbox` with `mock.module`, injecting a fake client only while a test sets it; otherwise the wrapper is the real function, so other suites in the process are unaffected (the full package run is green).
    - Checks: `bun run typecheck` clean; `bun run --filter @arnilo/prism-tools test` 1367 pass / 0 fail; `@arnilo/prism-agent` 81 pass; `src/__tests__/docs.test.ts` 69 pass on re-run (one load-related failure at load average ~40 on the first run); `hard_deny_decision_budget` and the process-leak test failed once each under that load when run through `bun test ./packages/tools/coding/src`, and pass alone and in the package's own runner. Biome clean on the touched files. `bun scripts/host-builder-index.mjs` regenerated, `--check` fresh.
    - Baseline diff (`bun scripts/release.mjs gate --update-baseline`), `arnilo__prism-tools.txt`, additive only, all this task: `CodingTargetsOptions.containment?`, `HardDenyOptions.containment?`, `SelectedCodingSandbox.close?`/`containment`, `ToolsCodingConfig.e2b?`, new `ToolsCodingE2BConfig`. No removals. The run also rewrote other baselines from unrelated uncommitted work; those were restored. Remaining gate lines (version ranges, tarball/kernel budgets) are pre-existing (plan 252).
    - No retired name, no sweep. Docs: README Configuration (`sandbox` row, `e2b.apiKey`, `e2b.template`), "Hard denies and the `coding.targets` service" (container paragraph), Enterprise `e2b` bullet, workspace section (no service under a container); `docs/coding-security.md` one sentence; `CHANGELOG.md` `## [Unreleased]` Fixed, behavior-changing.
    - For Tasks 6–7: the e2b backend is now reachable from config, so their e2b stub-client tests can reuse the `fakeClient` shape in `sandbox-e2b-package.test.ts`; `docker` still fails closed from config.

- [x] Task 6: Sandbox writes of any size, written to a temp file and renamed
  - Acceptance Criteria:
    - Functional:
      - `SandboxExecFileRequest` gains `stdin?: Uint8Array`, and `DisposableSandbox` gains `readonly supportsStdin?: boolean`. The Docker adapter passes it through its runner's existing `stdin` (`security/docker-cli.ts:23,198-208`) with `docker exec -i`; the native adapter writes it to the child's stdin; the E2B adapter runs the command with `background: true, stdin: true`, then `sendStdin`, `closeStdin`, `wait`. Each shipped adapter sets `supportsStdin: true` only if that path works (for E2B, only if the pinned `e2b@2.49.1` handle has `closeStdin`; otherwise it leaves the flag unset).
      - `writeFile` in `createSandboxFilesystemOperations` writes in one exec when `supportsStdin` is true: `cat > "$tmp"`, copy the target's mode when it exists (`stat -c %a`), follow a symlink target (`readlink -f`), then `mv -f "$tmp" "$target"`. The temp name is `"<dir>/.prism-write-<16 hex>"`, created in the target's directory.
      - Without `supportsStdin` (a host's own adapter), it falls back to argv chunks of at most 48 KiB raw (64 KiB base64), well under Linux's 128 KiB single-argument limit, written to the same temp name and renamed at the end.
      - Abort or a failed chunk removes the temp file (one `rm -f`) and leaves the target unchanged.
    - Performance: a write is one exec with stdin, or `ceil(bytes / 48 KiB) + 1` execs without.
    - Code Quality: `WRITE_CHUNK_BYTES` becomes 48 KiB with a comment that names `MAX_ARG_STRLEN`; the write and append scripts are replaced by `write-temp`, `append-temp` and `commit` entries in `SANDBOX_FS_SCRIPTS`.
    - Security: content still never reaches a shell as code: it is stdin data or a positional argument decoded by `base64 -d`. The temp file lives beside the target inside the sandbox root; the rename target is checked with `assertSandboxPath` as today.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/coding/src/security/sandbox-fs-operations.ts:35-50` (scripts), `:72-73` (`WRITE_CHUNK_BYTES = 256 KiB`), `:249-285` (`writeFile`: first chunk `>`, later chunks `>>`)
      - `packages/tools/coding/src/security/sandbox.ts:13-22` (`SandboxExecFileRequest`), `:120-150` (`DisposableSandbox`)
      - `packages/tools/coding/src/security/native-sandbox.ts:185-191` (args go straight to `spawn`), `docker-sandbox.ts:642-680`, `e2b-sandbox.ts:499-540` (`argvCommand` into `commands.run`), `:575` (existing `stdin: true` use in `startProcess`)
      - E2B JavaScript SDK (`/e2b-dev/e2b`, fetched 2026-12-05): `commands.run(cmd, { background: true, stdin: true })` returns a handle with `sendStdin`, `closeStdin`, `wait`
      - Linux `MAX_ARG_STRLEN` (32 pages, 131,072 bytes)
    - Options Considered:
      - Smaller argv chunks only — rejected as the only path: an 8 MiB edit target is about 171 execs, which on E2B is 171 network round trips and on every backend runs into the exec cap (Task 7).
      - `cat > "$target"` with no temp file — rejected: an abort leaves a truncated file, which is half of the finding.
    - Chosen Approach:
      - Stdin when the adapter declares it, small chunks otherwise, always temp-and-rename.
    - API Notes and Examples:
      ```ts
      await sandbox.execFile({ file: "/bin/sh", args: ["-c", SANDBOX_FS_SCRIPTS.writeTemp, "prism-sandbox-fs", tmp, target], stdin: bytes });
      ```
    - Files to Create/Edit:
      - `packages/tools/coding/src/security/sandbox.ts`, `sandbox-fs-operations.ts`, `native-sandbox.ts`, `docker-sandbox.ts`, `e2b-sandbox.ts`
      - `packages/tools/coding/src/security/__tests__/sandbox-fs-operations.test.ts`, `native-sandbox.test.ts`, `e2b-sandbox.test.ts` (stub client), `docker-sandbox.test.ts` (runner stub)
      - `packages/tools/coding/src/security/docker-cli.ts` (an `EPIPE` guard on a Buffer stdin; added at execution)
      - `packages/tools/coding/src/security/__tests__/workspace-consistency.test.ts` (its in-memory stub learns the new scripts; added at execution)
      - `scripts/compat-baseline/arnilo__prism-tools.txt` (additive: `stdin`, `supportsStdin`, changed `SANDBOX_FS_SCRIPTS` keys); regenerate with `bun scripts/release.mjs gate --update-baseline`. The `SANDBOX_FS_SCRIPTS.write`/`append` keys are removed: name them in the task note; they are object keys, not exports, so no retired-names entry.
      - `docs/coding-security.md` (`createSandboxFilesystemOperations` row), `CHANGELOG.md`; `docs/limits.md` and `scripts/limits-inventory.json` (the `WRITE_CHUNK_BYTES` row; added at execution)
    - References:
      - tools-coding TC-D5; probe `probes/tools-coding/p11.ts` (a 90 KiB chunk passed as one argument works; 100 KiB and 256 KiB fail with `E2BIG`)
  - Test Cases to Write:
    - `native_write_of_150_kib_succeeds` (the probe's scenario, on the native backend where it runs): fails today with `E2BIG`.
    - `chunked_fallback_never_passes_an_argument_over_64_kib`: a stub adapter without `supportsStdin` records every argument length.
    - `aborted_write_leaves_the_target_unchanged_and_no_temp_file`: abort after the first chunk; the target keeps its old content.
    - `sandbox_write_keeps_mode_and_follows_symlink` (native backend).
    - `e2b_exec_with_stdin_sends_and_closes_stdin` (stub client).
    - `docker_exec_with_stdin_uses_dash_i` (runner stub).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — an optional field on a public adapter interface, and write behavior in sandbox mode
    - Docs pages to create/edit:
      - `docs/coding-security.md`: custom `DisposableSandbox` adapters may set `supportsStdin`; what happens without it
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-06):
    - `security/sandbox.ts`: `SandboxExecFileRequest.stdin?: Uint8Array`, `DisposableSandbox.supportsStdin?: boolean` (documented: unset means `stdin` is ignored and writes fall back to argv chunks).
    - Adapters, each `supportsStdin = true`: native pipes stdin into the spawned `unshare … sh -c 'exec "$@"'` chain only when a request carries it (otherwise still `"ignore"`); Docker adds `-i` after `exec` and hands the bytes to the runner's existing `stdin`; E2B runs `background: true, stdin: true`, sends stdin in 64 KiB pieces (`E2B_STDIN_CHUNK_BYTES`, so no single envd request carries a whole large write), `closeStdin`, then `wait`, and kills the handle if sending fails. Verified against the `e2b@2.49.1` tarball (`dist/index.d.ts:5725,5734`): `CommandHandle` has `sendStdin` and `closeStdin`. `E2BCommandHandle` gains `closeStdin?`; a handle without either fails with `sandbox command handle does not support stdin`. Both native and `docker-cli` ignore `EPIPE` on stdin (the exit code reports a command that stopped reading).
    - `sandbox-fs-operations.ts`: `SANDBOX_FS_SCRIPTS.write`, `.append` **and `.truncate`** are removed (truncate was only the empty-write path, now the same temp-and-rename; object keys, not exports, no retired-names entry) and replaced by `writeTemp` (`$1` temp, `$2` target, `$3` root: `mkdir -p` the temp's dir, `cat > tmp`, then commit), `appendTemp` (`$1` base64, `$2` temp) and `commit` (`$1` temp, `$2` target, `$3` root). `writeTemp`/`commit` are typed `string` (built with `join`) so the compat baseline stays one line per export. The parent `mkdir` moved into the scripts, so a stdin write is exactly one exec (Task 7's `edit_is_two_execs_with_stdin` relies on it) and a fallback write is `ceil(bytes / 48 KiB) + 1` (an empty write is one `appendTemp` with `""` plus the commit). `WRITE_CHUNK_BYTES` = 48 KiB with the `MAX_ARG_STRLEN` comment. Cleanup (`remove` of the temp) runs without the caller's signal, so an aborted write still removes it.
    - Commit additions beyond the plan text, both fail-closed: a symlink target is followed only when its `readlink -f` stays under the `readlink -f` of the workspace root (the old `> "$2"` redirect wrote through any link; under a container backend the hook's check is lexical, so this is the only place a link out of `/workspace` is seen), and a directory target is refused (`mv -f tmp dir` would have moved the temp into it). `stat -c %a` is GNU/BusyBox; an image without it fails the write rather than silently dropping the mode.
    - Tests (all named cases plus three): `native_write_of_150_kib_succeeds` (one exec with stdin; the same sandbox with `supportsStdin` hidden runs the real `appendTemp`/`commit` scripts: 5 execs for 150 KiB, plus an empty write; no temp left; fails on the old code by construction: one 256 KiB chunk is a ~341 KiB argument), `sandbox_write_keeps_mode_and_follows_symlink` (`0750` script, `0600` file through a link that stays a link, both stdin and fallback), `sandbox write refuses a symlink that resolves outside the root, and a directory target` (native), `chunked_fallback_never_passes_an_argument_over_64_kib` (200 KiB: 5 `appendTemp` + 1 `commit`, largest argument ≤ 64 KiB), `aborted_write_leaves_the_target_unchanged_and_no_temp_file`, `failed commit removes the temp file and keeps the target`, `e2b_exec_with_stdin_sends_and_closes_stdin` (150 KiB → three sends, close, wait; no stdin keeps the foreground run), `e2b stdin failure kills the command and surfaces the error`, `docker_exec_with_stdin_uses_dash_i` (runner stub; no `-i` without stdin). The in-memory stubs in `sandbox-fs-operations.test.ts` and `workspace-consistency.test.ts` emulate the new scripts.
    - Checks: `bun test packages/tools/coding/src/security` + sandbox-config/e2b-package: 146 pass / 2 skip (e2b live) / 0 fail; `bun run typecheck` clean for `@arnilo/prism-tools` (the other workspaces exit 0); `bun run --filter @arnilo/prism-tools test` 1374 pass / 2 fail at load average ~27: `hard_deny_decision_budget` (53.7 ms vs 50, flips pass/fail when rerun alone; same flake as Task 5) and `work` document-reader's max-page envelope (passes alone); neither touches this task's files. `src/__tests__/docs.test.ts` 69 pass. Biome clean on touched code (two `organizeImports` notes on `security/index.ts` and the untouched `../agent/index.js` import block are pre-existing). `bun scripts/host-builder-index.mjs` regenerated (it also picks up other uncommitted work in the tree). `bun scripts/limits-inventory.mjs`: the `WRITE_CHUNK_BYTES` stale-default finding cleared (31 others pre-existing).
    - Baseline diff (`bun scripts/release.mjs gate --update-baseline`), `arnilo__prism-tools.txt` only, all this task: `DisposableSandbox` + `readonly supportsStdin?: boolean`; `SandboxExecFileRequest` + `readonly stdin?: Uint8Array`; `SANDBOX_FS_SCRIPTS` loses `write`, `append`, `truncate` and gains `writeTemp: string`, `appendTemp`, `commit: string`. No export removed. Remaining gate lines (version ranges, tarball and kernel budgets) are pre-existing (plan 252).
    - Docs: `docs/coding-security.md` (`createSandboxFilesystemOperations` row: temp-and-rename, `supportsStdin`, the fallback cost), `docs/limits.md` (`WRITE_CHUNK_BYTES` 48 KiB), `CHANGELOG.md` `## [Unreleased]` Fixed, behavior-changing.
    - For Task 7: E2B templates built on an envd without `closeStdin` fail the write with the SDK's "rebuild your template" error (surfaced, not silent); if that shows up in practice, the adapter could probe once and clear `supportsStdin`. The one-exec write is in place for `edit_is_two_execs_with_stdin`.

- [x] Task 7: Sandbox `grep`, `read` and `edit` in a few execs, and an exec cap the host sets
  - Acceptance Criteria:
    - Functional:
      - Sandbox `search` (literal mode, the only mode it supports) runs one exec `grep -rlsF [-i] [--exclude-dir=…] -e <query> -- <start>` to list candidate files (amended at execution: no `-I`, so a binary file with the query is still read and counted as binary, as on the host), applies the walk's exclude, hidden-name (every segment), depth, glob and protected-path (Task 3: `request.skipPath`, counted in `filesSkippedProtected`, so the tool's after-the-fact filter stops applying) filters to that list, then reads the candidates in batches with one exec per batch (a script that prints a `<kind> <size>` header line per path, in argument order, then exactly the file's bytes, and only the header for a file over `maxFileBytes`). Matching, context lines, binary skip and every `truncatedBy` value stay in JS, so the matches equal the host search of the same tree (amended: the host's, not "today's" sandbox search, which used start-relative paths and an unsorted find order).
      - If the `grep` exec exits 2 (an image whose `grep` lacks a flag), search falls back to listing every file and reading them in batches; the result metadata says `fallback: "no-grep"`.
      - A batch holds at most 200 paths and at most `maxScanBytes` of declared size; the deadline and abort are checked between batches.
      - `read` uses one exec (`stat`, size check and bounded `dd` in one script that prints the size on its first line). `edit` uses that read plus one write (Task 6).
      - The package passes `maxCommands` to the sandbox it builds: new config field `sandboxLimits?: { maxCommands?: number }` (integer, at least 1). **Owner decision (2026-12-06): no cap by default** for package-built sandboxes (the proposal was 10,000); the host's value is the cap (plan 239 rule); the library default for hand-built adapters stays 100.
    - Performance: a 2,000-file search is 1 + ceil(candidates / 200) execs instead of 4,000; a read is 1 exec instead of 3.
    - Code Quality: the batch reader is one function shared by search and list (`list` also stats per entry today, `sandbox-fs-operations.ts:451-458`, and moves to the batch form).
    - Security: the query is a positional argument after `-e` and the path after `--`, never interpolated into the script. Candidate paths from `grep` are re-checked with `assertSandboxPath`.
  - Approach:
    - Documentation Reviewed:
      - `packages/tools/coding/src/security/sandbox-fs-operations.ts:403-417` (`listAbsPaths`), `:420-480` (`list`), `:482-570` (`search`: `statFile` then `readFile` per path), `:204-237` (`readFile`, `statFile`)
      - `packages/tools/coding/src/security/sandbox-limits.ts:16` (`DEFAULT_MAX_COMMANDS = 100`), `native-sandbox.ts:404-412`, `docker-sandbox.ts:650-654`, `e2b-sandbox.ts:505-512` (lifetime counter)
      - `packages/tools/coding/src/sandbox.ts:51-53` (no limits passed), `docs/limits.md:589` (the `DEFAULT_MAX_COMMANDS` row)
      - POSIX `grep` options `-r` (GNU, BusyBox and BSD all support it), `-l`, `-F`, `-i`, `-e`; `-I` is GNU and BusyBox (the fallback covers images without it)
    - Options Considered:
      - Do all matching in the sandbox with `grep -rn -C` — rejected: context, `maxLineBytes`, case folding and binary rules would differ by image; prefilter in the sandbox and match in JS keeps one behavior.
      - Use `rg` — rejected: not in every image; the prefilter has a fallback instead.
      - Keep the cap at 100 and count only shell execs — rejected: the cap is a backend-level resource limit and the file tools are real execs; a host-set value is the honest knob.
    - Chosen Approach:
      - One prefilter exec, batched reads, one-exec reads, and a host-set exec cap with a workable package default.
    - API Notes and Examples:
      ```jsonc
      { "root": "/srv/app", "sandbox": "native", "sandboxLimits": { "maxCommands": 20000 } }
      ```
    - Files to Create/Edit:
      - `packages/tools/coding/src/security/sandbox-fs-operations.ts`, `src/sandbox.ts`, `src/config.ts`, `src/index.ts`
      - `packages/tools/coding/src/security/__tests__/sandbox-fs-operations.test.ts`, `src/__tests__/sandbox-config.test.ts`
      - Added at execution: `agent/repository/search.ts` (`literalMatcherSpec`), `agent/repository/types.ts` (`RepositorySearchResult.fallback`), `agent/grep.ts` (metadata), `security/__tests__/sandbox-batch-ops.test.ts`, `security/__tests__/memory-fs-scripts.ts`, `security/__tests__/workspace-consistency.test.ts` (its stub), `scripts/limits-inventory.json`, `docs/coding-security.md`
      - `scripts/compat-baseline/arnilo__prism-tools.txt` (additive: `ToolsCodingConfig.sandboxLimits`, `SANDBOX_FS_SCRIPTS` keys); regenerate with `bun scripts/release.mjs gate --update-baseline`
      - `packages/tools/coding/README.md` (Configuration, "Cost, security, and failure behavior": what one exec costs per backend and the cap), `docs/limits.md` (the `DEFAULT_MAX_COMMANDS` row names the package default), `CHANGELOG.md`
    - References:
      - tools-coding TC-P1; the exec-cap code-reality finding in the header
  - Test Cases to Write:
    - `search_over_2000_files_uses_few_execs` (the finding's scenario, with a counting stub adapter over a real temp tree): at most 1 + 10 execs; fails today with 4,000.
    - `search_results_match_host_search`: the same tree searched through the sandbox path and through the host repository operations gives the same matches.
    - `grep_exit_2_falls_back_and_says_so`.
    - `oversize_files_are_counted_not_read`.
    - `read_is_one_exec`, `edit_is_two_execs_with_stdin`.
    - `package_sandbox_passes_max_commands`: with `sandboxLimits.maxCommands: 5`, the sixth exec fails with `sandbox exceeded maxCommands (5)`; without the field, the package default applies.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a config field and sandbox exec counts
    - Docs pages to create/edit:
      - `packages/tools/coding/README.md`: `sandboxLimits`, per-backend exec cost
      - `docs/limits.md`: the `DEFAULT_MAX_COMMANDS` row
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-06):
    - Owner decision: a package-built sandbox has **no exec cap** unless `sandboxLimits.maxCommands` is set. The adapters take a positive safe integer, so "no cap" is `PACKAGE_SANDBOX_MAX_COMMANDS = Number.MAX_SAFE_INTEGER` (`src/sandbox.ts`, internal). `selectCodingSandbox` gains `limits?: { maxCommands? }` and passes it to `createNativeSandbox`/`createE2BSandbox`; config `sandboxLimits` (`additionalProperties: false`, `maxCommands` integer ≥ 1) with the exported type `ToolsCodingSandboxLimitsConfig`.
    - `sandbox-fs-operations.ts`: `SANDBOX_FS_SCRIPTS.read`, `.stat` and `.kind` are removed (object keys, not exports; no retired-names entry) and replaced by `readSized` (`$1` path, `$2` max: size line then `head -c`; exit 3 = missing, so `ENOENT` stays distinct from a directory or unreadable file), `batch` (`$1` max file bytes or `-1` for headers only, `$2` scan budget, then paths; per path `f <size>` + exactly `<size>` bytes, padded with NULs if the file shrank so the stream never desyncs, `F <size>` over the max, `S <size>` over the remaining budget and stop, `l`/`d`/`o`/`n`) and `grepList` (`exec grep "$@"`, argv built in JS). `head -c` is GNU/BusyBox/BSD; `dd` is no longer used for reads.
    - One-exec read without changing the tools: `access` (read/edit only; `move` keeps `test -e`) and `statFile` run `readSized` and keep the result as a probe; the next `statFile`/`readFile`/`readText` on the same path reuses it when it holds every byte the call may return. The probe is dropped by `setImmediate` (so it never outlives the event-loop turn; the tools call `access` → `readText` / `access` → `statFile` → `readFile` with only microtasks between), by any write, delete, move or lstat, and on use. The first 8 MiB are fetched (`SANDBOX_READ_PROBE_BYTES`, the edit-target and search-file default); a larger read is its own exec. A missed reuse costs an exec, never a stale read across calls.
    - Prefilter exactness (beyond the plan text): it runs only when the matcher is literal. The `grep` tool always passes a matcher, so `literalMatcher` now tags what it builds (`literalMatcherSpec`, a `WeakMap` in `agent/repository/search.ts`, not exported from the package barrel); a regex matcher lists every file (`find`, plus the start itself so a file start is searched) and reads the same batches with no `fallback` flag. A case-insensitive query with non-ASCII letters, or one containing U+FFFD, skips the prefilter (grep's case folding and byte matching differ from JS there); for an ASCII case-insensitive query, `-e İ` / `-e K` are added when the needle has `i`/`k`, the only two code points whose JS lower case contains an ASCII letter (scanned all of Unicode). `--exclude-dir` gets `.*` (unless hidden is included or the start is hidden) and each exclude name without glob characters; it is an optimisation, the JS segment filter decides. An image without `--exclude-dir` exits 2 and takes the fallback.
    - Search semantics now follow `searchLocal`: candidate order is the walk's (fewer segments first, names sorted), so the scan budget stops at the same file (`S` → `scannedBytes = maxScanBytes`, `truncatedBy: "scan"`); matches are sorted by path/line/column at the end and a full list is `truncatedBy: "matches"`; match paths are relative to the search root (the old sandbox search used the `path` argument as the base). Counters differ from the host by design: `scannedFiles`/`scannedEntries`/`filesSkippedBinary`/`filesSkippedProtected` count candidates only. `list` moved to header-only batches and now reports `symlink`/`other` kinds (was "directory" for anything that was not a readable file); a vanished entry is dropped. `sandboxLstat` (delete/move) is one batch exec instead of two.
    - `RepositorySearchResult.fallback?: "no-grep"` (public type, additive) and the `grep` tool's metadata carry it.
    - Tests: new `security/__tests__/sandbox-batch-ops.test.ts` (a counting adapter that runs the real scripts with the host's `/bin/sh` over a temp tree): `search_over_2000_files_uses_few_execs` (2,000 files, 100 hits: ≤ 11 execs, first is `grepList`; the old code spends 4,000), `search_results_match_host_search` (11 requests: case-sensitive with context, case-insensitive, `i`/`k` against `İ`/`K`, non-ASCII `café`, hidden, glob, sub-path, file start, a `-e` query; deep-equal to `createLocalRepositoryOperations`), `search honors skipPath and counts the skipped candidates`, `grep_exit_2_falls_back_and_says_so`, `oversize_files_are_counted_not_read` (the batch returned < 100 bytes for a 10 KB file), `search stops at the scan budget like the host walk`, `list reads kinds and sizes in one batch exec`, `read_is_one_exec`, `edit_is_two_execs_with_stdin` (CRLF kept), `the read probe is not reused across event-loop turns`. `src/__tests__/sandbox-config.test.ts`: `package_sandbox_passes_max_commands` (native via `selectCodingSandbox`; cap 5 → the sixth `read` fails with `sandbox exceeded maxCommands (5)`; no field → 101 reads pass; skipped without unprivileged `unshare`) and `sandbox_limits_config_is_validated` (0, 1.5, an unknown key). The two in-memory stubs share the new `security/__tests__/memory-fs-scripts.ts` emulation of the three scripts.
    - Checks: `bun test packages/tools/coding/src/security` + `sandbox-config`: 152 pass / 2 skip (e2b live) / 0 fail; `bun run typecheck` clean; `bun run --filter @arnilo/prism-tools test` (load average ~55): only 5 s timeouts in `process sessions … 200 spawn/exit cycles`, the document reader's max-page envelope and `a plain Uint8Array extracts like a Buffer`, which pass with `--timeout=30000` and do not touch this task's files; the rerun with `--timeout=30000` gave 1387 pass / 1 fail, the `hard_deny_decision_budget` timing flake recorded in Tasks 5 and 6; `src/__tests__/docs.test.ts` 69 pass; biome clean on touched files; `bun scripts/limits-inventory.mjs` back to the 31 pre-existing findings after adding `SANDBOX_READ_PROBE_BYTES` and `BATCH_MAX_ARG_BYTES` (JSON and `docs/limits.md`); `bun scripts/host-builder-index.mjs` regenerated, `--check` fresh.
    - Baseline diff (`bun scripts/release.mjs gate --update-baseline`), this task's lines in `arnilo__prism-tools.txt` (the file also carries other uncommitted tasks' lines): `ToolsCodingConfig` + `sandboxLimits?`; new `ToolsCodingSandboxLimitsConfig`; `RepositorySearchResult` + `fallback?: "no-grep"`; `SANDBOX_FS_SCRIPTS` loses `read`, `stat`, `kind` and gains `readSized: string`, `batch: string`, `grepList`. No export removed. Remaining gate lines (version ranges, tarball and kernel budgets) are pre-existing (plan 252).
    - Docs: `packages/tools/coding/README.md` (`sandboxLimits.maxCommands` row; a cost bullet with per-backend exec cost and per-tool exec counts), `docs/coding-security.md` (the `createSandboxFilesystemOperations` row), `docs/limits.md` (`DEFAULT_MAX_COMMANDS` names the package default; two new rows), `CHANGELOG.md` `## [Unreleased]` Fixed, behavior-changing.

## Verification (whole plan)

- `bun run build:core`
- `bun run typecheck`
- `bun run --filter @arnilo/prism-tools test`
- `bun run --filter @arnilo/prism-extensions test` (approval reads `coding.targets`)
- `bun run --filter @arnilo/prism-agent test`
- `bun run security:threat-suites`
- `bun scripts/host-builder-index.mjs --check` (regenerate if the changed types are listed)
- `bun test --timeout=0 src/__tests__/docs.test.ts`
- `bun scripts/retired-names.mjs --generate` and `bun test scripts/retired-names.test.mjs`
- `bun run test`
- `bun scripts/release.mjs gate`

## Compromises Made

- A file with more than one hardlink is written in place, not atomically (Task 1). A crash or abort during that write can leave it truncated. Owner and group are not kept on any write, because a non-root process cannot `chown`. Priority: P3. Recorded in plans/backlog.md.
- `edit` refuses a file that is not valid UTF-8 and does not round-trip other encodings (Task 2). The model has to use `write` for Latin-1 or UTF-16 files. Priority: P3. Recorded in plans/backlog.md.
- Protected paths do not cover `shell`, which can still read or write any file (Task 3). The README points to the sandbox and the guard. Priority: P2. Recorded in plans/backlog.md.
- A host can add protected-path entries but cannot waive a shipped default (Task 3). The owner decision on a waiver is still open. Priority: P3. Recorded in plans/backlog.md.
- A repository backend that ignores `skipPath` (host index, custom backends) still reads protected files during a `grep`/`glob` scan; the tool drops their matches afterwards (Task 3). Only the local and sandbox backends skip without reading. Priority: P3. Recorded in plans/backlog.md.
- Under a container backend, extra `roots`, skill directories and the workspace service are not offered (Task 5). Worktrees are host checkouts the container cannot see. Priority: P3. Recorded in plans/backlog.md.
- The sandbox write keeps the mode with `stat -c %a`, which is GNU/BusyBox only (Task 6). An image without it fails every write instead of dropping the mode. Priority: P3. Recorded in plans/backlog.md.
- A package-built sandbox has no exec cap unless the host sets `sandboxLimits.maxCommands` (Task 7, owner decision). A runaway agent can run unbounded sandbox commands. Priority: P3. Recorded in plans/backlog.md.
- The sandbox `grep` prefilter runs only for literal queries (Task 7). Regex queries, and case-insensitive queries with non-ASCII letters or U+FFFD, list and read every file in batches. Its `scannedFiles`/`scannedEntries`/skip counters count candidates only, so they differ from the host search. Priority: P3. Recorded in plans/backlog.md.

## Further Actions

- Run the plan's whole-plan verification list on a quiet machine (P2). The task notes record per-task checks only, with load-related timeouts (process-session spawn cycles, the document reader's max-page envelope) that passed with a longer timeout. Recorded in plans/backlog.md.
- Regenerate the compat baselines and `packages/hosts/host-builder/data/api.json` on the release tree, and clear the `@arnilo/prism-tools` range bump, tarball and kernel budget gate lines (P2). Tasks 3–7 restored other plans' baseline rewrites and left these lines. Owner: plan 252. Recorded in plans/backlog.md.
- Make `sandbox: "docker"` reachable from config (P3). Task 5 made `e2b` buildable; `docker` still fails closed. Recorded in plans/backlog.md.
- Have the E2B adapter probe once for `closeStdin` and clear `supportsStdin` when the envd lacks it (P3). Today such a template fails every write with the SDK's "rebuild your template" error (Task 6). Recorded in plans/backlog.md.
