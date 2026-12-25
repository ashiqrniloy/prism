import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRecord } from "../util/index.js";
import { redactOutput } from "./install.js";
import { resolveRegistryUrl } from "./outdated.js";
import type { ProvenanceResult, VerifyProvenance } from "./provenance.js";

/** One package's report is about 18 KB; output over this counts as a failure, never as a short answer. */
const MAX_NPM_OUTPUT = 4 * 1024 * 1024;
const NPM_TIMEOUT_MS = 60_000;

export interface NpmProvenanceOptions {
  /** The `npm` executable. Default: `npm` on `PATH`. */
  readonly npm?: string | undefined;
  /** npm's environment. Default: the parent's, as for `bun add`, because a private registry needs its auth. */
  readonly env?: NodeJS.ProcessEnv | undefined;
  /** The registry given to `bun add`, when one was. */
  readonly registry?: string | undefined;
}

interface Ran {
  readonly failure?: "ENOENT" | "timeout" | "overflow" | "other";
  readonly stdout: string;
}

function runNpm(options: NpmProvenanceOptions, cwd: string): Promise<Ran> {
  // `--prefix` stops npm from looking for a project, and its `.npmrc`, in the directories above.
  const args = ["audit", "signatures", "--json", "--include-attestations", `--prefix=${cwd}`];
  return new Promise((resolve) => {
    execFile(
      options.npm ?? "npm",
      args,
      { cwd, env: options.env ?? process.env, timeout: NPM_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: MAX_NPM_OUTPUT },
      (error, stdout) => {
        if (error === null) return resolve({ stdout });
        const { code, killed } = error as { code?: unknown; killed?: boolean };
        const failure =
          code === "ENOENT" ? "ENOENT" : code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "overflow" : killed ? "timeout" : "other";
        resolve({ failure, stdout });
      },
    );
  });
}

interface DerItem {
  readonly tag: number;
  readonly body: Buffer;
}

/** The elements directly inside a DER value. */
function der(bytes: Buffer): DerItem[] {
  const items: DerItem[] = [];
  let at = 0;
  while (at < bytes.length) {
    const tag = bytes.readUInt8(at++);
    let length = bytes.readUInt8(at++);
    if (length & 0x80) {
      const size = length & 0x7f;
      length = bytes.readUIntBE(at, size);
      at += size;
    }
    if (at + length > bytes.length) throw new Error("truncated certificate");
    items.push({ tag, body: bytes.subarray(at, at + length) });
    at += length;
  }
  return items;
}

/**
 * Text extensions of a Sigstore signing certificate, by the last part of `1.3.6.1.4.1.57264.1.<n>`. It walks the
 * structure instead of searching for the id: a signer chooses the bytes of its own public key and could plant one there.
 */
function sigstoreExtension(certificate: Buffer, id: number): string | undefined {
  const oid = Buffer.from([0x2b, 0x06, 0x01, 0x04, 0x01, 0x83, 0xbf, 0x30, 0x01, id]);
  const body = (item: DerItem | undefined): Buffer => {
    if (item === undefined) throw new Error("malformed certificate");
    return item.body;
  };
  const tbs = der(body(der(body(der(certificate)[0]))[0]));
  const extensions = der(body(der(body(tbs.find((item) => item.tag === 0xa3)))[0]));
  for (const extension of extensions) {
    const parts = der(extension.body);
    if (body(parts[0]).equals(oid)) return body(der(body(parts.at(-1)))[0]).toString("utf8");
  }
  return undefined;
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** Reads the source out of one package's verified attestations, or says why there is none. */
function sourceOf(attested: Record<string, unknown>, sha512: string): ProvenanceResult {
  const refuse = (reason: string): ProvenanceResult => ({ verified: false, reason });
  const bundles = Array.isArray(attested.attestationBundles) ? attested.attestationBundles : [];
  for (const item of bundles) {
    const { bundle } = item as { bundle: any };
    const statement = JSON.parse(Buffer.from(bundle.dsseEnvelope.payload, "base64").toString("utf8"));
    if (!text(statement.predicateType).startsWith("https://slsa.dev/provenance/")) continue;
    if (!statement.subject.some((subject: any) => subject?.digest?.sha512 === sha512))
      return refuse("its provenance is for different package contents than Bun installed");
    const material = bundle.verificationMaterial;
    const certificate = Buffer.from((material.certificate ?? material.x509CertificateChain.certificates[0]).rawBytes, "base64");
    // From the certificate, because the statement is only what the signer wrote.
    const repository = sigstoreExtension(certificate, 12);
    const config = sigstoreExtension(certificate, 18);
    if (!repository || !config?.startsWith(`${repository}/`)) return refuse("its signing certificate names no source repository");
    const workflow = statement.predicate?.buildDefinition?.externalParameters?.workflow;
    if (isRecord(workflow) && (workflow.repository !== repository || config !== `${repository}/${workflow.path}@${workflow.ref}`))
      return refuse("its provenance names another source than its signing certificate");
    const path = isRecord(workflow) ? text(workflow.path) : config.slice(repository.length).replace(/^\/+/, "").split("@")[0];
    return { verified: true, source: `${repository.replace(/^https:\/\//, "")} (${path})` };
  }
  return refuse("the registry has no provenance for it");
}

/**
 * The CLI's provenance verifier: `npm audit signatures` checks the registry signature and the Sigstore attestation of
 * the exact version, in a temporary directory so nothing in the managed one (its `.npmrc` can name a registry) is
 * read. npm never looks at installed files, so the attested digest is then compared with the one in `bun.lock`.
 * Needs npm 11.12 or later and network access.
 */
export function npmProvenanceVerifier(options: NpmProvenanceOptions = {}): VerifyProvenance {
  return async ({ name, version, tarballIntegrity, packagesDir }) => {
    const refuse = (reason: string): ProvenanceResult => ({ verified: false, reason });
    if (tarballIntegrity === undefined) return refuse("it did not come from a registry (bun.lock holds no sha512 for it)");
    const work = await mkdtemp(join(tmpdir(), "prism-provenance-"));
    let ran: Ran;
    try {
      // The smallest tree npm audits: one exact dependency and the package.json of its installed copy.
      await writeFile(join(work, "package.json"), JSON.stringify({ private: true, dependencies: { [name]: version } }));
      const dir = join(work, "node_modules", ...name.split("/"));
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "package.json"), JSON.stringify({ name, version }));
      ran = await runNpm(options, work);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
    if (ran.failure === "ENOENT") return refuse("npm was not found");
    if (ran.failure === "timeout") return refuse(`npm did not answer within ${NPM_TIMEOUT_MS / 1000}s`);
    if (ran.failure === "overflow") return refuse("npm wrote more output than expected");

    let report: unknown;
    try {
      report = JSON.parse(ran.stdout);
    } catch {
      // Handled below as an unreadable answer.
    }
    if (!isRecord(report)) return refuse("npm gave no readable answer");
    if (isRecord(report.error)) {
      return refuse(`npm failed: ${redactOutput(text(report.error.summary) || text(report.error.code), options.env)}`);
    }
    const { invalid, missing, verified } = report;
    if (Array.isArray(invalid) && invalid.length > 0) return refuse("npm found an invalid signature or attestation");
    if (Array.isArray(missing) && missing.length > 0) return refuse("the registry has no signature for it");
    if (ran.failure !== undefined || !Array.isArray(invalid) || !Array.isArray(missing)) return refuse("npm gave no readable answer");
    // Older versions ignore the flag and answer the same way for "attested" and "not attested".
    if (!Array.isArray(verified)) return refuse("npm 11.12.0 or later is needed");
    const attested = verified.find((entry) => isRecord(entry) && entry.name === name && entry.version === version);
    if (attested === undefined) return refuse("the registry has no provenance for it");

    let result: ProvenanceResult;
    try {
      result = sourceOf(attested, Buffer.from(tarballIntegrity.slice("sha512-".length), "base64").toString("hex"));
    } catch {
      return refuse("its provenance could not be read");
    }
    const checked = text(attested.registry).replace(/\/+$/, "");
    const used = (await resolveRegistryUrl(packagesDir, name, options as { registry?: string; env?: NodeJS.ProcessEnv })).replace(
      /\/+$/,
      "",
    );
    return result.verified && checked !== used
      ? { ...result, reason: `npm checked ${checked}, and Bun installed the same bytes from ${used}` }
      : result;
  };
}
