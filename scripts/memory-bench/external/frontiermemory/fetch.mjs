/**
 * Plan 220.1 Task 11: the pinned FrontierMemory checkout, its locked environment, the 15 target tasks and the corpus.
 *
 * FrontierMemory (Letta, `letta-ai/frontiermemory`, Apache-2.0; the tasks keep their upstream licences,
 * `THIRD_PARTY_NOTICES.md`) is untrusted upstream code and data. Everything lives under its own cache directory
 * (`$PRISM_CACHE_DIR/frontiermemory`, default `~/.cache/prism/frontiermemory`), never in the Prism tree:
 *
 * - `code-<commit>`: the checkout at the pinned commit; its `LICENSE`, `THIRD_PARTY_NOTICES.md` and `tasks.json` are
 *   checked by hash, and any other tree (changed HEAD, local changes, a `.env`) is refused;
 * - `env-<locks hash>`: a Python 3.12 venv built only from `lock/requirements.lock` (`--require-hashes`; Harbor 0.24.0 as
 *   upstream pins it, `huggingface_hub`, `podman-compose`), plus a `.pth` naming the checkout's `src` (what upstream's
 *   `pip install -e .` does), so upstream's scorer and memory check import from the pinned code;
 * - `tasks-v1.2`: the Harbor Hub dataset `letta-ai/frontier-memory@v1.2`; each task folder must match the pinned Harbor
 *   task checksum (dirhash sha256; upstream's `tasks.json` `release` map), with none missing or extra;
 * - `corpus-v1.2`: the gated Hugging Face corpus (`letta-ai/frontier-memory-corpus`, tag `v1.2`, CC BY 4.0, evaluation
 *   only, never republished). It needs an `HF_TOKEN` whose account accepted the terms; every file must match
 *   `SHA256SUMS` and that file's sha256 must be the pinned release digest.
 *
 * A re-fetch over an existing directory re-verifies it and refuses a changed file. A new pin is a criteria amendment.
 *
 * ```sh
 * timeout 3600 bun scripts/memory-bench/external/frontiermemory/fetch.mjs            # code, env, tasks
 * HF_TOKEN=... timeout 3600 bun scripts/memory-bench/external/frontiermemory/fetch.mjs --corpus
 * ```
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";

const LOCK = new URL("./lock/requirements.lock", import.meta.url).pathname;

/** The pins (checkout of 2026-12-08). A new pin is a criteria amendment, never a silent update. */
export const FRONTIERMEMORY_PIN = Object.freeze({
  code: Object.freeze({
    repository: "https://github.com/letta-ai/frontiermemory",
    commit: "e3fb91b76776749453a21169e209b81a6af5406b",
    /** sha256 of `LICENSE` (Apache License 2.0). */
    licenseSha256: "c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4",
    /** sha256 of `THIRD_PARTY_NOTICES.md` (the per-task upstream licences). */
    noticesSha256: "4c7a65465346b6d5d31adbc3dd56129775e7d7cb723aac1c4f0cbf76b9d57ad3",
    /** sha256 of `tasks.json` (the task checksums below are its `release` map). */
    tasksJsonSha256: "8c40478e75b580f465be5adec31cd3ff1345b9dccd43cae8a14cbf5cb0e618a6",
  }),
  python: "3.12",
  uv: "0.13.8",
  harbor: "0.24.0",
  tasks: Object.freeze({
    dataset: "letta-ai/frontier-memory@v1.2",
    /** Harbor's task checksum (dirhash sha256 of the task folder), as downloaded from Harbor Hub. */
    checksums: Object.freeze({
      "apex-brightpath-market-share": "eb36c7457049127234839cb997b7bf478c7bee08812b95477c73b459bd7a8ca2",
      "apex-brightpath-seat-surplus": "78cf6c5c272fadf448e5e3d14df61d6ea7f25372dc4a241f9a0e45251c52c6ff",
      "apex-eurogrid-curtailment": "431d9231a1a527552ad633a6a98028e0fca9444c865c9ce5f88643d01e8d9c3a",
      "automationbench-marketing-content-gap-analysis": "4f495ebf4ae0fe79e419b6bcab3279128cb7f1d5b5b63653958a4483ea9aa726",
      "automationbench-sales-chatgpt-proposal-customization": "f4f5c3d1b622ce1031d9f2ee6e30fe7710d01b4ec781703ccdaf6b0a152a319b",
      "automationbench-sales-partnership-contract": "7700382a4a072577ef7650bdd7d22f7d7fc7c599ff979c9db712678af7108983",
      "awilix-release-tier-explicit": "0abdf756ab7d36d3c0ce378dc930b691ce3d34ebaf739b989b76ba7ce362185f",
      "awilix-release-tier-implicit": "58d61d3eecd59595081eb7522abefbbdd45c2bef6e2387852235904c1f1a0f35",
      "build-word2vec-pipeline": "ce75a9ff4c7dfafa7dca2bc5176f4252ebb02a3f96269a0e095730bf18ad49b5",
      "cattrs-compositional-changelog": "9d1ad9eaa43bc5bbc7b63aaecb73305fc1044c83637affe9b621d55eb48cc9ae",
      "cookie-store-compositional-changelog": "7956ee6960a36d980eeb9d53a5272ca4e3dba95a888e6463f7e22fcdf9a07df9",
      "customer-delivery-contextual-preferences": "7740ffa31853def89b28da88dccfb330114ed74e45a25e79936ad658a16ed920",
      "dapt-intrusion-detection-workflow-learning": "5ecb42ddbb44c21ae93355c8fe73473a36eb19215d7fbc5c5d2bee1fc29fb8a1",
      "enterpriseops-csm-26d1b04a": "17075d84843c2f07ea0a862f66b057bd0b9e9b11e567c42ca04a348fcecf49e6",
      "enterpriseops-teams-2725d17f": "4e53d681e00466d3018ab246700e89f984db27e7e678b5706c93656574944ff9",
    }),
  }),
  corpus: Object.freeze({
    repo: "letta-ai/frontier-memory-corpus",
    revision: "v1.2",
    /** sha256 of the release's `SHA256SUMS` (upstream `corpus.py` `RELEASE_DIGESTS["v1.2"]`): 800 trajectories. */
    digest: "5ae336b7354a4cf32be050ac2ccb30c5df7d7e10279a77a65b7d2d9a9794cc60",
    files: 800,
    /** The checkout's one-trajectory smoke corpus (`smoke/corpus`), the offline run's input. */
    smokeDigest: "8af6564e6252b583704589e07e18181881b490283d7c499db6892758f798cc7a",
  }),
});

export const FRONTIERMEMORY_TASK_IDS = Object.freeze(Object.keys(FRONTIERMEMORY_PIN.tasks.checksums));

export class FrontierMemoryFetchError extends Error {
  constructor(message) {
    super(message);
    this.name = "FrontierMemoryFetchError";
  }
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;

/** The committed lock's hash (it names the environment directory). */
export const frontierMemoryLockHash = () => sha256(readFileSync(LOCK));

/** The cache root: `$PRISM_CACHE_DIR/frontiermemory` (default `~/.cache/prism/frontiermemory`). */
export function frontierMemoryCacheRoot(env = process.env) {
  return join(env.PRISM_CACHE_DIR ?? join(homedir(), ".cache/prism"), "frontiermemory");
}

/** Where a pin lives on disk. */
export function frontierMemoryPaths(pin = FRONTIERMEMORY_PIN, root = frontierMemoryCacheRoot(), lockHash = frontierMemoryLockHash()) {
  const env = join(root, `env-${lockHash.slice(0, 16)}`);
  return {
    root,
    code: join(root, `code-${pin.code.commit}`),
    env,
    venv: join(env, "venv"),
    python: join(env, "venv", "bin", "python"),
    bin: join(env, "venv", "bin"),
    bootstrap: join(root, `bootstrap-uv-${pin.uv}`),
    pythonInstalls: join(root, "python"),
    uvCache: join(root, "uv-cache"),
    marker: join(env, "ready.json"),
    tasks: join(root, `tasks-${pin.corpus.revision}`),
    corpus: join(root, `corpus-${pin.corpus.revision}`),
    hfHome: join(root, "hf-home"),
  };
}

function assertPin(pin) {
  if (!HEX40.test(pin.code.commit)) throw new FrontierMemoryFetchError("pin: code commit must be a full 40-hex commit");
  for (const key of ["licenseSha256", "noticesSha256", "tasksJsonSha256"])
    if (!HEX64.test(pin.code[key])) throw new FrontierMemoryFetchError(`pin: ${key} must be 64-hex`);
  if (!HEX64.test(pin.corpus.digest)) throw new FrontierMemoryFetchError("pin: corpus digest must be 64-hex");
}

const git = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 300_000 }).trim();

function checkFile(dir, name, expected, label) {
  const path = join(dir, name);
  if (!existsSync(path)) throw new FrontierMemoryFetchError(`checkout has no ${name}`);
  const hash = sha256(readFileSync(path));
  if (hash !== expected) throw new FrontierMemoryFetchError(`${label} sha256 ${hash} does not match the pin`);
  return hash;
}

/** Refuse any tree but the pinned one: HEAD, a clean tree, no `.env`, and the licence, notices and task list by hash. */
export function verifyFrontierMemoryCode({ pin = FRONTIERMEMORY_PIN, dir }) {
  assertPin(pin);
  if (!existsSync(join(dir, ".git"))) throw new FrontierMemoryFetchError(`${dir} is not a checkout`);
  const head = git(["rev-parse", "HEAD"], dir);
  if (head !== pin.code.commit) throw new FrontierMemoryFetchError(`checkout HEAD ${head} is not the pinned ${pin.code.commit}`);
  if (git(["status", "--porcelain", "--untracked-files=normal"], dir)) throw new FrontierMemoryFetchError("checkout has local changes");
  if (existsSync(join(dir, ".env"))) throw new FrontierMemoryFetchError("checkout carries a .env");
  const license = readFileSync(join(dir, "LICENSE"), "utf8");
  if (!license.includes("Apache License") || !license.includes("Version 2.0"))
    throw new FrontierMemoryFetchError("LICENSE is not the Apache License 2.0");
  checkFile(dir, "LICENSE", pin.code.licenseSha256, "LICENSE");
  checkFile(dir, "THIRD_PARTY_NOTICES.md", pin.code.noticesSha256, "THIRD_PARTY_NOTICES.md");
  checkFile(dir, "tasks.json", pin.code.tasksJsonSha256, "tasks.json");
  // The pinned checksums are upstream's own release map.
  const release = JSON.parse(readFileSync(join(dir, "tasks.json"), "utf8")).release ?? {};
  if (JSON.stringify(Object.entries(release).sort()) !== JSON.stringify(Object.entries(pin.tasks.checksums).sort()))
    throw new FrontierMemoryFetchError("tasks.json release checksums differ from the pin");
  return { commit: head, licenseSha256: pin.code.licenseSha256 };
}

/** Clone (or re-verify) the pinned checkout. */
export function fetchFrontierMemoryCode({ pin = FRONTIERMEMORY_PIN, dir } = {}) {
  assertPin(pin);
  const target = resolve(dir);
  if (!existsSync(join(target, ".git"))) {
    execFileSync("git", ["clone", "--quiet", "--no-checkout", pin.code.repository, target], { stdio: "ignore", timeout: 600_000 });
    git(["-c", "advice.detachedHead=false", "checkout", "--quiet", pin.code.commit], target);
  }
  return verifyFrontierMemoryCode({ pin, dir: target });
}

const run = (command, args, options = {}) =>
  execFileSync(command, args, { stdio: ["ignore", "inherit", "inherit"], timeout: 1_800_000, ...options });

/** The environment the build tools see: no credentials, no user site, the cache directories. */
function buildEnv(paths) {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: homedir(),
    LANG: "C.UTF-8",
    UV_CACHE_DIR: paths.uvCache,
    UV_PYTHON_INSTALL_DIR: paths.pythonInstalls,
    UV_NO_CONFIG: "1",
    PIP_DISABLE_PIP_VERSION_CHECK: "1",
  };
}

const pthPath = (paths, pin) => join(paths.venv, "lib", `python${pin.python}`, "site-packages", "frontiermemory_checkout.pth");

/** Build (or re-verify) the locked environment; a finished build is recorded in `ready.json`. */
export function buildFrontierMemoryEnv({ pin = FRONTIERMEMORY_PIN, paths = frontierMemoryPaths(pin) } = {}) {
  const lockHash = frontierMemoryLockHash();
  if (existsSync(paths.marker)) {
    const ready = JSON.parse(readFileSync(paths.marker, "utf8"));
    if (ready.lock === lockHash && ready.commit === pin.code.commit) return verifyFrontierMemoryEnv({ pin, paths });
    throw new FrontierMemoryFetchError(`${paths.env} was built from another lock; remove it to rebuild`);
  }
  const env = buildEnv(paths);
  mkdirSync(paths.env, { recursive: true });
  const uv = join(paths.bootstrap, "bin", "uv");
  if (!existsSync(uv)) {
    run("python3", ["-m", "venv", paths.bootstrap], { env });
    run(join(paths.bootstrap, "bin", "pip"), ["install", "--quiet", `uv==${pin.uv}`], { env });
  }
  if (!existsSync(paths.python)) run(uv, ["venv", "--quiet", "--python", pin.python, paths.venv], { env });
  run(uv, ["pip", "sync", "--quiet", "--require-hashes", "--python", paths.python, LOCK], { env });
  writeFileSync(pthPath(paths, pin), `${join(paths.code, "src")}\n`);
  const verified = verifyFrontierMemoryEnv({ pin, paths });
  writeFileSync(
    paths.marker,
    `${JSON.stringify({ commit: pin.code.commit, lock: lockHash, builtAt: new Date().toISOString() }, null, 2)}\n`,
  );
  return verified;
}

/** The pieces the runner uses: harbor at the pinned version, podman-compose, and the `.pth` naming the checkout. */
export function verifyFrontierMemoryEnv({ pin = FRONTIERMEMORY_PIN, paths = frontierMemoryPaths(pin) } = {}) {
  const missing = [paths.python, join(paths.bin, "harbor"), join(paths.bin, "podman-compose")].filter((path) => !existsSync(path));
  if (missing.length) throw new FrontierMemoryFetchError(`environment incomplete: ${missing.join(", ")}`);
  const pth = pthPath(paths, pin);
  if (!existsSync(pth) || readFileSync(pth, "utf8").trim() !== join(paths.code, "src"))
    throw new FrontierMemoryFetchError("the venv's .pth does not name the pinned checkout");
  const version = execFileSync(paths.python, ["-I", "-c", "import importlib.metadata as m; print(m.version('harbor'))"], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
    timeout: 60_000,
  }).trim();
  if (version !== pin.harbor) throw new FrontierMemoryFetchError(`harbor ${version} is not the pinned ${pin.harbor}`);
  return { env: paths.env, harbor: version };
}

/** Harbor's task checksum (dirhash sha256) of one task folder, from the pinned environment's `dirhash`. */
export function harborTaskChecksum(dir, { paths = frontierMemoryPaths() } = {}) {
  return execFileSync(paths.python, ["-I", "-c", "import sys; from dirhash import dirhash; print(dirhash(sys.argv[1], 'sha256'))", dir], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
    timeout: 300_000,
  }).trim();
}

/**
 * Every task folder under `dir` must be a pinned task with the pinned checksum, with none missing or extra. `checksum`
 * is injectable (tests); the default is Harbor's dirhash from the pinned environment.
 */
export function verifyFrontierMemoryTasks({ pin = FRONTIERMEMORY_PIN, dir, checksum = (taskDir) => harborTaskChecksum(taskDir) }) {
  if (!existsSync(dir)) throw new FrontierMemoryFetchError(`${dir} holds no tasks`);
  const present = readdirSync(dir).filter((name) => lstatSync(join(dir, name)).isDirectory());
  const expected = Object.keys(pin.tasks.checksums);
  const missing = expected.filter((name) => !present.includes(name));
  const extra = present.filter((name) => !expected.includes(name));
  if (missing.length || extra.length)
    throw new FrontierMemoryFetchError(
      `task folders differ from the pin: missing ${missing.join(", ") || "none"}, extra ${extra.join(", ") || "none"}`,
    );
  const changed = expected.filter((name) => checksum(join(dir, name)) !== pin.tasks.checksums[name]);
  if (changed.length) throw new FrontierMemoryFetchError(`tasks changed: ${changed.join(", ")}`);
  return { tasks: expected.length };
}

/** Download (or re-verify) the 15 tasks from Harbor Hub into a staging folder, verify, then move into place. */
export function fetchFrontierMemoryTasks({ pin = FRONTIERMEMORY_PIN, paths = frontierMemoryPaths(pin) } = {}) {
  if (existsSync(paths.tasks))
    return verifyFrontierMemoryTasks({ pin, dir: paths.tasks, checksum: (dir) => harborTaskChecksum(dir, { paths }) });
  const staging = `${paths.tasks}.staging`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  // Harbor writes `<out>/<dataset name>/<task>`; HOME points at the staging folder so nothing lands in the user's home.
  run(join(paths.bin, "harbor"), ["dataset", "download", pin.tasks.dataset, "-o", staging], {
    cwd: staging,
    env: { ...buildEnv(paths), HOME: staging, PATH: `${paths.bin}:/usr/bin:/bin` },
  });
  const downloaded = join(staging, pin.tasks.dataset.split("/")[1].split("@")[0]);
  const verified = verifyFrontierMemoryTasks({ pin, dir: downloaded, checksum: (dir) => harborTaskChecksum(dir, { paths }) });
  renameSync(downloaded, paths.tasks);
  rmSync(staging, { recursive: true, force: true });
  return verified;
}

/** The corpus's files below `inputs/`, as `SHA256SUMS` names them (posix paths relative to the corpus root). */
function corpusFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      if (stat.isDirectory()) walk(path);
      else out.push(relative(root, path).split("\\").join("/"));
    }
  };
  if (existsSync(join(root, "inputs"))) walk(join(root, "inputs"));
  return out.sort();
}

/**
 * Upstream's `verify_corpus` (`frontier_memory/corpus.py`), ported: every file under `inputs/` matches `SHA256SUMS`,
 * none missing or extra, and the digest (the sha256 of `SHA256SUMS`) is the pinned one. Returns the file list.
 */
export function verifyFrontierMemoryCorpus({ dir, digest }) {
  const sumsPath = join(dir, "SHA256SUMS");
  if (!existsSync(sumsPath)) throw new FrontierMemoryFetchError(`${sumsPath} is missing`);
  const sums = readFileSync(sumsPath);
  const actualDigest = sha256(sums);
  if (actualDigest !== digest) throw new FrontierMemoryFetchError(`corpus digest ${actualDigest} is not the pinned ${digest}`);
  const expected = new Map();
  for (const line of sums.toString("utf8").split("\n")) {
    if (!line) continue;
    const at = line.indexOf("  ");
    expected.set(line.slice(at + 2), line.slice(0, at));
  }
  const actual = corpusFiles(dir);
  const missing = [...expected.keys()].filter((name) => !actual.includes(name));
  const extra = actual.filter((name) => !expected.has(name));
  if (missing.length || extra.length)
    throw new FrontierMemoryFetchError(
      `corpus files differ from SHA256SUMS: missing ${missing.slice(0, 5).join(", ")}, extra ${extra.slice(0, 5).join(", ")}`,
    );
  const changed = actual.filter((name) => sha256(readFileSync(join(dir, name))) !== expected.get(name));
  if (changed.length) throw new FrontierMemoryFetchError(`corpus files changed: ${changed.slice(0, 5).join(", ")}`);
  return { digest: actualDigest, files: actual };
}

/** The checkout's smoke corpus, verified against its pin (the offline run's input). */
export function frontierMemorySmokeCorpus({ pin = FRONTIERMEMORY_PIN, paths = frontierMemoryPaths(pin) } = {}) {
  const dir = join(paths.code, "smoke", "corpus");
  return { dir, ...verifyFrontierMemoryCorpus({ dir, digest: pin.corpus.smokeDigest }) };
}

/**
 * Fetch (or re-verify) the gated corpus with upstream's own `fetch_corpus` (pinned revision, allow-listed files), then
 * re-verify it here. The token reaches only that subprocess, never argv or a file.
 */
export function fetchFrontierMemoryCorpus({
  pin = FRONTIERMEMORY_PIN,
  paths = frontierMemoryPaths(pin),
  token = process.env.HF_TOKEN,
} = {}) {
  if (existsSync(join(paths.corpus, "SHA256SUMS"))) {
    const verified = verifyFrontierMemoryCorpus({ dir: paths.corpus, digest: pin.corpus.digest });
    if (verified.files.length !== pin.corpus.files)
      throw new FrontierMemoryFetchError(`corpus holds ${verified.files.length} files, not ${pin.corpus.files}`);
    return { digest: verified.digest, files: verified.files.length };
  }
  if (!token)
    throw new FrontierMemoryFetchError(
      `the corpus is gated: accept its terms at https://huggingface.co/datasets/${pin.corpus.repo} and set HF_TOKEN for this fetch`,
    );
  const staging = `${paths.corpus}.staging`;
  rmSync(staging, { recursive: true, force: true });
  run(
    paths.python,
    [
      "-I",
      "-c",
      "import sys; from frontier_memory.corpus import fetch_corpus; from pathlib import Path; print(fetch_corpus(Path(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4]))",
      staging,
      pin.corpus.repo,
      pin.corpus.revision,
      pin.corpus.digest,
    ],
    { env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", HF_TOKEN: token, HF_HOME: paths.hfHome, HF_HUB_DISABLE_TELEMETRY: "1" } },
  );
  // snapshot_download leaves its own cache folder beside the files; the corpus is `inputs/` and `SHA256SUMS` only.
  rmSync(join(staging, ".cache"), { recursive: true, force: true });
  const verified = verifyFrontierMemoryCorpus({ dir: staging, digest: pin.corpus.digest });
  if (verified.files.length !== pin.corpus.files)
    throw new FrontierMemoryFetchError(`corpus holds ${verified.files.length} files, not ${pin.corpus.files}`);
  renameSync(staging, paths.corpus);
  return { digest: verified.digest, files: verified.files.length };
}

/** Fetch the checkout, build the environment, fetch the tasks; the corpus only when asked (it is gated). */
export function fetchFrontierMemory({ pin = FRONTIERMEMORY_PIN, root = frontierMemoryCacheRoot(), corpus = false } = {}) {
  const paths = frontierMemoryPaths(pin, root);
  const code = fetchFrontierMemoryCode({ pin, dir: paths.code });
  const env = buildFrontierMemoryEnv({ pin, paths });
  const tasks = fetchFrontierMemoryTasks({ pin, paths });
  const smoke = frontierMemorySmokeCorpus({ pin, paths });
  return {
    paths,
    codeRevision: code.commit,
    licenseSha256: code.licenseSha256,
    lock: frontierMemoryLockHash(),
    harbor: env.harbor,
    tasks: tasks.tasks,
    smokeCorpus: { digest: smoke.digest, files: smoke.files.length },
    ...(corpus ? { corpus: fetchFrontierMemoryCorpus({ pin, paths }) } : {}),
  };
}

if (import.meta.main) {
  const result = fetchFrontierMemory({ corpus: process.argv.includes("--corpus") });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
