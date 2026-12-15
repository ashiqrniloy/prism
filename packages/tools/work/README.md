# @arnilo/prism-tools/work

First-party work tools for Prism: Office documents, spreadsheets, diagrams, M365/Google connectors, and a bounded document reader, as one package with a `definePackage` entry and the 0.12 family subpaths kept for direct imports.

```ts
import toolsWork from "@arnilo/prism-tools/work";
import { createAgent } from "@arnilo/prism";

const agent = await createAgent({
  model,
  packages: [toolsWork({ root: process.cwd() })],
});
```

## What it registers

| Group | Tools | Effects | Enabled by |
| --- | --- | --- | --- |
| Office documents | `office_parse`, `office_import`, `office_diff`, `office_preview` | `read` | `office.enabled` (default `true`) |
| Office documents | `office_generate`, `office_patch` | `write` | `office.enabled` (default `true`) |
| Sandbox exec | `work_exec` | `execute` | `work.enabled` (default `true`) plus a host `work.sandbox` service |
| Connectors (reads) | `m365_*` / `gws_*` list and get tools | `network` | a configured `connectors.*.credential` ref |
| Connectors (writes) | `*_draft_*` | `network` + `external` | a configured credential plus the host services below |

`office_parse` / `office_import` return results tagged `trust: "untrusted_external"`, which the kernel
wraps in its envelope (`docs/tools.md`).

The mail read tools return the shared `WorkMailMessage` shape for both providers: `subject`, `from`, `to`, `cc`,
`receivedAt` and `preview`. `m365_mail_get` and `gws_mail_get` also return `body`, plain text: an HTML body
(Graph `body.contentType: "html"`, or a Gmail message with only a `text/html` part) is converted to text, with
`<script>`, `<style>`, `<head>`, `<title>` and `<template>` content and comments dropped. Gmail fields come from
`payload.headers`, and the body from the first `text/plain` part (depth first), else the first `text/html` part.
The body is cut at `limits.maxMailBodyBytes` (default 65,536 UTF-8 bytes) on a character boundary, with
`bodyTruncated: true`. List tools return no body. The Graph HTTP adapter asks Graph for text bodies
(`Prefer: outlook.body-content-type="text"`). Mail content is untrusted and stays inside the kernel envelope.

The package entry builds the CLI connector adapters; `m365_file_get` needs a host-built
`createMicrosoft365HttpAdapter`. Graph answers `/drive/items/{id}/content` with a 302 to a pre-authenticated
download URL, so that adapter's `file.get` follows one redirect: the location must be `https:`, carry no userinfo,
and name a host that equals or ends with `.` + an entry of `downloadHosts` (default `["sharepoint.com", "1drv.com"]`).
The hop is sent without the `Authorization` header, SSRF-checked and pinned like the first request (a `resolver`
option replaces system DNS for it), and bounded by the same `maxFileBytes`. A second redirect, a non-`https:`
location or an unlisted host fails with `ERR_PRISM_WORK_HTTP` "Connector download redirect refused (<reason>)".
Every other op still refuses redirects; with the default fetch a refused redirect, SSRF denial or timeout reads
"Connector request failed (redirect | ssrf_denied | fetch_timeout)".

`work_exec` runs an argv command inside the host-injected `WorkSandbox`; without that service the package notes why and registers the rest.
It returns `value: { exitCode, truncated }` and, as text, the first `work.maxOutputBytes` (default 65,536) bytes of
combined stdout/stderr, UTF-8 decoded with invalid bytes replaced; later output is counted and dropped, and
`truncated: true` says so. The result is tagged `trust: "untrusted_external"` (sandbox processes read workspace
files), so the kernel wraps it in its envelope. A non-zero exit is a normal result. The run's abort signal and a
`work.timeoutMs` wall timeout (default 120,000) reach the sandbox; the tool also enforces the timeout itself, and a
timeout or abort is an error result reading `work_exec timed out after <n>ms` or `work_exec aborted`.

### Host services for connector writes

A connector write tool drafts, waits for the host to approve, then runs once. The package registers it only when the host provides what that takes, as services from a host package listed before `toolsWork`:

| Service | Type | Needed by |
| --- | --- | --- |
| `work.idempotency` | `IdempotencyStore` (`createMemoryIdempotencyStore()` or a durable store) | every write tool |
| `work.approval` | `WorkApprovalGate` (`isApproved(draft)`) | every write tool, unless `work.drafts` is given |
| `work.drafts` | `WorkDraftStore`, passed to both CLI adapters as `draftStore`; the host approves a draft by marking it `approved` | every write tool, unless `work.approval` is given |
| `work.recipients` | `ExternalRecipientPolicy` (`allow(address)`; with none, every recipient is denied) | `m365_mail_draft_send`, `gws_mail_draft_send`, `m365_file_draft_share`, `gws_file_draft_share` |

A write tool whose services are missing is not registered, and setup writes one `info` note naming the missing services and the number of tools dropped; the read tools register as before. Write tools declare `effect: { kind: "external_mutation", idempotency: "tool_managed" }`, so they also need agent `ownership`: the kernel derives each call's idempotency key from it and refuses the call without it. `createWorkTools`, the library function, is unchanged: a host that builds its own tool list passes `approval`, `idempotencyStore` and `externalRecipients` itself.

```ts
const hostServices = definePackage({
  name: "my-host-work-services",
  version: "1.0.0",
  requires: { api: 3 },
  setup: (prism) => {
    prism.services.provide("work.idempotency", createMemoryIdempotencyStore());
    prism.services.provide("work.approval", { isApproved: (draft) => approvals.has(draft.draftId) });
    prism.services.provide("work.recipients", { allow: (address) => address.endsWith("@corp.example") });
  },
});
const agent = await createAgent({ model, ownership: { tenantId }, packages: [hostServices(), toolsWork({ root, connectors })] });
```

The bounded document reader is **not** a tool: it is provided as the `work.reader` service so `@arnilo/prism-tools/coding`'s `read` tool can consume it.

The vendored Hermes MIT skills (`docx`, `xlsx`, `powerpoint`, `pdf`) are registered by `loadWorkSkills()` from `vendor/hermes-agent/skills/productivity`, each declaring `requiresTools: work_exec` (`WORK_SKILL_REQUIRES_TOOLS`). They teach `python`, `openpyxl`, `python-docx`, `pypdf` and `soffice` run through the sandbox and never name an `office_*` tool, so a request without `work_exec` (no `work.sandbox` service) hides them. The vendored bytes are unchanged and pinned by `vendor-lock.json`; their 9.6-12.5 KB bodies are the one recorded size exception to the package-skill body cap. The vendored bodies name their scripts by relative path, so `loadWorkSkills` prepends one line to each skill's instructions: "Scripts for this skill are in `<skillsRoot>/skills/productivity/<name>/scripts`; run them with work_exec, …". `skillsRoot` defaults to `/opt/prism-work/skills`, where `sandbox/Dockerfile` copies the skills; a host with its own image sets `work.skillsRoot`.

The sandbox image (`sandbox/Dockerfile`) installs the pdf skill's libraries at pinned versions: `pypdf`, `reportlab`, `pdfplumber` and `pypdfium2`. PyMuPDF is not installed (AGPL-3.0), so the pdf skill's OCR fast path (`extract_pymupdf.py`) is unavailable in that image.

## Config

| Field | Default | Notes |
| --- | --- | --- |
| `root` | — | **Required.** Absolute workspace root the file-touching tools stay inside. Host or user scope only. |
| `office.enabled` | `true` | `false` registers no `office_*` tool. |
| `office.maxBytes` | document cap default | OOXML byte cap. |
| `work.enabled` | `true` | `false` drops `work_exec`. The whole `work` key is host or user scope only. |
| `work.maxOutputBytes` | `65536` | Bytes of combined output `work_exec` returns (positive integer; the host value is the cap). |
| `work.timeoutMs` | `120000` | Wall timeout of one `work_exec` call. |
| `work.skillsRoot` | `/opt/prism-work/skills` | Absolute path of the vendored skills inside the sandbox; named in each skill's script-root line. |
| `reader.formats` | all four | `["pdf", "docx", "xlsx", "pptx"]` subset. A format whose optional peer is missing is dropped with one warn note. The whole `reader` key is host or user scope only. |
| `reader.maxBytes` / `maxPages` / `maxTextBytes` | reader defaults | Hard caps. |
| `reader.ocr` | off | `{ provider: "mistral", apiKey: "env:MISTRAL_API_KEY" }`; **one external call per page**. |
| `connectors.microsoft365` | none | `{ credential: "keyring:m365", binary?, configDir, identity, allowedOps? }`. The whole `connectors` key is host or user scope only. |
| `connectors.google` | none | `{ credential: "keyring:gws", binary?, configDir, identity, allowedOps? }`. |
| `env` | `{}` | Non-token env for the sandbox. `M365_*` / `GOOGLE_*` names are refused. Host or user scope only. |

`connectors.*.credential` and `reader.ocr.apiKey` are ref-only (`env:NAME` or `keyring:NAME`) and resolved through `prism.credentials.resolve`; a literal fails config validation and a resolved value is redacted from events, notes, logs, errors, and tool results. A credential that resolves to a JSON object is injected as the connector's token env map; any other value becomes the provider's default access-token variable.

Work resolves a connector's credential for the calling tool on every operation. With the [keyring's principal namespace](../../extensions/keyring/README.md#per-principal-secrets), callers use their own grants and a refreshed grant takes effect on the next call. Work warns when the setup check cannot resolve a ref. Keyring-backed tools can still register and require the ref to resolve at call time. A missing `env:` ref at setup skips that connector. A call whose credential is unavailable fails before invoking the CLI or sending a request.

Custom token providers receive the live tool context as the optional third argument to `tokenEnv(identity, signal, caller)`. Pass that context unchanged when resolving a ref through the credentials slot.

## Optional peers

| Peer | Unlocks | Missing |
| --- | --- | --- |
| `mammoth` | `docx` reader format | that format is dropped with a note |
| `pdf-parse` | `pdf` reader format | that format is dropped with a note |
| `@firecrawl/anydoc` | `/document-extraction` local Markdown conversion | `createDocumentExtractor()` throws at call time |

## Direct subpath imports

The family shares type names (`validateByteCap`, `CellValue`) across libraries, so a single flat barrel cannot re-export them unambiguously. The root entry holds the `definePackage` surface; the libraries stay importable as subpaths:

`@arnilo/prism-tools/work/{connectors,connectors/drafts,connectors/google-workspace,connectors/microsoft365,documents,sheets,diagrams,document-extraction,document-reader,sandbox,skills,tools}`

## Install

```bash
bun add @arnilo/prism @arnilo/prism-tools
```

## Security and cost

- File tools stay inside `root`. Every path argument (`office_*` `path`/`outputPath`, `*_file_get` `destPath`, upload `sandboxPath`) is resolved by the kernel's `resolveContainedPath` and the tool acts on the returned path, so a symlink in the root (from a checked-out repository or from `work_exec`) cannot carry a read or write outside it; a refusal is `ERR_PRISM_WORK_INPUT` "path escapes the configured root". `createLocalWorkFilesystem` opens with `O_NOFOLLOW`, so a link swapped in after the check fails with `ELOOP`. A filesystem whose `root` lives inside a container (it does not exist on the host) sets `rootKind: "remote"` and is contained lexically; a host root that does not resolve refuses every path.
- Uploads (`m365_file_draft_upload`, `gws_file_draft_upload`) name their source only as a contained `sandboxPath` or an `artifact`; there is no `filePath` parameter. A draft built from `sandboxPath` records the resolved `filePath` and its `contentHash`. At execution every adapter re-resolves that `filePath` through its `filesystem` option (the package passes the `root` filesystem; an adapter without one refuses `filePath`), reads it under the byte cap and checks the hash: a file changed after approval fails with `ERR_PRISM_WORK_DRAFT_DIGEST` and nothing is sent. The CLI adapters then hand the vendor binary a private `0600` copy of the verified bytes in a fresh temp directory, removed after the call, never the original path. Cost: one extra temp-file write per CLI upload, bounded by `maxFileBytes`.
- Connector credentials and the OCR key are ref-only and redacted everywhere after resolution.
- The worker pool starts lazily and is closed in `onDispose`.
- OOXML is bounded before it is inflated. Every Office parse (`office_*` tools, the reader's DOCX/XLSX/PPTX parsers, `parseDocument`/`importDocument`) first reads the ZIP central directory and refuses ZIP64, more than 8,192 entries, declared uncompressed sizes over `maxUncompressedBytes` (default 64 MiB, in total and per part), and a part over 1 MiB whose compression ratio exceeds `maxCompressionRatio` (default 200). It then inflates each XML part the parser reads under its declared size, one part at a time (a part that inflates past it is refused), and counts worksheet cells against `maxCells`, `word/document.xml` paragraphs against `maxBlocks + maxCells`, and slide parts against `maxSlides`, before the library builds anything. Each refusal is a `DocumentsCapError` naming the limit and the part. Both caps are `DocumentCaps` fields (`resolveDocumentCaps`); the host's value is the cap. The check costs one extra inflate of the read parts: about 12% of the parse time on a 500,000-cell sheet.
- OCR is off by default and costs one external Mistral call per page when enabled.

## Optional Office peers

Install `@office-open/docx@0.14.5`, `@office-open/pptx@0.14.5`, `@office-open/xlsx@0.14.5`, `@office-open/xml@0.14.5`, `ajv` and `fast-xml-parser@5.12.1` for Office tools and OOXML reading. Missing peers produce a status note and disable Office tools; connectors and skills still register. Direct documents, sheets and diagrams library imports require their peers. See the [bundle footprint](../README.md#dependencies-and-footprint).
