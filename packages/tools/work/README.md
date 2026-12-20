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

The package entry builds the CLI connector adapters by default; `connectors.<provider>.transport: "http"`
builds `createMicrosoft365HttpAdapter` / `createGoogleWorkspaceHttpAdapter` instead, with the same credential (the
token is read from the credential's `M365_ACCESSTOKEN` / `GOOGLE_ACCESS_TOKEN` entry, or its plain value), and adds
`m365_file_get` / `gws_file_get`, which the CLIs cannot serve:

```jsonc
{ "connectors": { "microsoft365": { "credential": "env:M365_TOKEN", "transport": "http", "identity": { … } } } }
```

Retries: the HTTP adapters retry a read (`GET`) that answers `429` or `503` up to `limits.maxRetries` times
(default 2), waiting the `Retry-After` delay (capped at `limits.timeoutMs`) or 500 ms × 2^attempt with jitter. A
write (`POST`, `PATCH`, `PUT`, `DELETE`) is never retried by the connector; its retry is the next tool call, through
the idempotency claim, which allows `maxRetries + 1` attempts on a retryable failure. The CLI adapters do not
retry. A claim key or kernel call key over `limits.maxIdempotencyKeyBytes` (default 256 UTF-8 bytes) is refused with
`ERR_PRISM_WORK_LIMIT` before the claim.

CLI calls: one runner runs at most `limits.maxConcurrency` (default 2) `m365` / `gws` processes at once. A call
past it waits in a FIFO queue of at most `limits.maxQueuedCalls` (default 32); one more fails with
`ERR_PRISM_WORK_BUSY`, which a write records as retryable (nothing was spawned, the draft stays approved). A queued
call whose signal aborts leaves the queue, and `timeoutMs` counts from spawn, not from the wait. `minVersion` is
compared numerically (`v10.2.0` satisfies `9.0.0`; a pre-release sorts before its release); a version that is not
`major.minor.patch` fails with `ERR_PRISM_WORK_VERSION`.

CLI arguments: a model value never becomes a CLI option. The `m365` argv passes every model value as one
`--name=value` token (the CLI for Microsoft 365's documented form for values that start with `-`), so
`bodyContents: "- item one"` is sent as written. `bodyContentType` must be `Text` or `HTML` and a share `type`
must be `view` or `edit`, as in the HTTP adapter. `gws` is not yet verified to read `--name=value` for every option
(live leg `work/gws-argv-live`), so its argv keeps `--name value` and refuses with `ERR_PRISM_WORK_INPUT` a model
value outside `--params`/`--json` that starts with `-` (the `+send` fields and the upload path). A refused value
starts no process.

Graph answers `/drive/items/{id}/content` with a 302 to a pre-authenticated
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

Draft lifecycle: a write creates a draft (`pending_approval`), or resumes the one named by `draftId`. Once approved, the call claims the idempotency record `draft:<provider>:<draftId>@<revision>` (the kernel's per-call key is stored on it as `callKey`), moves the draft `approved → executing` by compare-and-set on the token read with it, runs the operation, and marks it `executed`. A second call on the same draft revision runs nothing: it returns `status: "duplicate"`, with the first result (`resourceId`) when this process's idempotency store recorded it, or fails with `ERR_PRISM_WORK_IDEMPOTENCY_UNKNOWN` when the first outcome is unknown. The claim covers calls sharing one idempotency store; the compare-and-set covers sessions sharing a durable `work.drafts` store. A call without `draftId` creates its draft under an id derived from the kernel key, so a replay of the same call (after a crash or resume) finds its own draft instead of sending again. An `executing` draft cannot be updated or approved.

Failure classes: a failed run is classified by what is known to have reached the provider. `WorkToolError` carries `status` (the HTTP status, when the provider answered) and `retryAfterMs` (from `Retry-After`, seconds or an HTTP date).

| Class | When | Draft | Claim record | Message suffix |
| --- | --- | --- | --- | --- |
| retryable | HTTP `401`, `408`, `429`; `ERR_PRISM_WORK_CREDENTIAL` | back to `approved`; the next call sends | `failed_retryable` | `; retry later` |
| terminal | any other HTTP `4xx`; `ERR_PRISM_WORK_INPUT`, `_POLICY`, `_LIMIT`, `_ARGV`, `_FORBIDDEN`, `_SPAWN`, `_VERSION`, `_CAPABILITY` | `rejected`; change it (a new revision) to send | `failed_terminal` with the code | `; the draft was not sent` |
| unknown | HTTP `5xx`, a network error or timeout after the request was sent, a CLI non-zero exit, an over-limit answer to an OK response | `unknown`; needs reconciliation | `unknown` | none |

An unknown outcome is never retried automatically, so a message is not sent twice on a guess.

Draft resume: every write tool accepts `draftId` and `revision` (the schema requires no field, since a resume passes only `draftId`; a call without `draftId` must carry the tool's required fields, else `ERR_PRISM_WORK_INPUT`). A call that got `pending_approval` is finished later by calling the same tool with `{ draftId, revision }` once the host approves. No write tool offers an `idempotencyKey` argument: the kernel supplies the key.

Paging: a list tool returns `{ items, nextCursor?, truncated?, untrusted: true }`. `nextCursor` means the provider has more; pass it back as `cursor` with the same arguments to get the next page. The cursor is the provider's page token only (Graph: the `$skiptoken` value, or the `$skip` count, of `@odata.nextLink`; Google: `nextPageToken`), base64url-encoded with the tool's name: a cursor from another tool, or a malformed one, is `ERR_PRISM_WORK_INPUT`. No URL from the model or the provider is fetched: the adapter rebuilds the next request on its own origin, and a Graph next link on another origin or path is not followed (the page says `truncated: true` instead). The m365 CLI adapter returns whole lists and no cursor. `truncated: true` means a cap cut the result and the items past it are not in the page: a page over `limits.maxItemsPerPage`, a whole m365 CLI list or a `pageAll` result past `limits.maxAggregateItems`, or a `gws --page-all` stream past `limits.maxPaginationPages`. A `pageAll` Drive list over HTTP that reaches `maxPaginationPages` with pages left returns a `nextCursor` instead.

```ts
const hostServices = definePackage({
  name: "my-host-work-services",
  version: "1.0.0",
  requires: { api: 2 },
  setup: (prism) => {
    prism.services.provide("work.idempotency", createMemoryIdempotencyStore());
    prism.services.provide("work.approval", { isApproved: (draft) => approvals.has(draft.draftId) });
    prism.services.provide("work.recipients", { allow: (address) => address.endsWith("@corp.example") });
  },
});
const agent = await createAgent({ model, ownership: { tenantId }, packages: [hostServices(), toolsWork({ root, connectors })] });
```

The bounded document reader is **not** a tool: it is provided as the `work.reader` service so `@arnilo/prism-tools/coding`'s `read` tool can consume it. The service exists only when the `reader` key is set (for example `reader: {}`); `reader.formats` then defaults to all four formats.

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
| `reader` | none | Set it (`{}` is enough) to provide the `work.reader` service; without it there is no reader. |
| `reader.formats` | all four | `["pdf", "docx", "xlsx", "pptx"]` subset. A format whose optional peer is missing is dropped with one warn note. The whole `reader` key is host or user scope only. |
| `reader.maxBytes` / `maxPages` / `maxTextBytes` | reader defaults | Hard caps. |
| `reader.extractTimeoutMs` | 30,000 | Deadline in ms for one PDF/Office extraction on the worker pool. Past it the extraction fails and its worker is terminated and replaced. The OCR parser is not bounded by it (it has its own `timeoutMs`). |
| `reader.ocr` | off | `{ provider: "mistral", apiKey: "env:MISTRAL_API_KEY" }`; **one external call per page**. |
| `connectors.microsoft365` | none | `{ credential: "keyring:m365", transport?, binary?, configDir, identity, allowedOps? }`. The whole `connectors` key is host or user scope only. |
| `connectors.google` | none | `{ credential: "keyring:gws", transport?, binary?, configDir, identity, allowedOps? }`. |
| `connectors.*.transport` | `"cli"` | `"cli"` runs the `m365` / `gws` binary (needs `configDir`); `"http"` calls Graph / the Google APIs directly (needs only `credential` and `identity`) and adds `*_file_get`. |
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

Most subpaths back a tool the package registers. Three have no tool; they are kept for hosts that call them directly (owner decision, plan 265 Task 16):

| Subpath | Tool that uses it | Purpose |
| --- | --- | --- |
| `./work/sheets` | none: no tool uses it; for hosts that call it directly | `parseWorkbook` (XLSX) and `parseCsv` with decimal-safe cells and typed column inference |
| `./work/diagrams` | none: no tool uses it; for hosts that call it directly | draw.io XML: canonicalize, validate and embed diagrams |
| `./work/document-extraction` | none: no tool uses it; for hosts that call it directly | `createDocumentIngest`, the RAG ingestion adapter (local Markdown conversion through `@firecrawl/anydoc`) |

XLSX has one reader. `parseWorkbook` (`./work/sheets`) and `parseDocument`/`importDocument` (`./work/documents`, the `office_*` tools) both read the workbook through the same bounded row reader, which runs the OOXML bounds below before the library parse, and then type its cells: `parseWorkbook` keeps numeric text exact and infers column types; the document model reads numbers as numbers.

## Install

```bash
bun add @arnilo/prism @arnilo/prism-tools
```

## Security and cost

- File tools stay inside `root`. Every path argument (`office_*` `path`/`outputPath`, `*_file_get` `destPath`, upload `sandboxPath`) is resolved by the kernel's `resolveContainedPath` and the tool acts on the returned path, so a symlink in the root (from a checked-out repository or from `work_exec`) cannot carry a read or write outside it; a refusal is `ERR_PRISM_WORK_INPUT` "path escapes the configured root". `createLocalWorkFilesystem` opens with `O_NOFOLLOW`, so a link swapped in after the check fails with `ELOOP`. A filesystem whose `root` lives inside a container (it does not exist on the host) sets `rootKind: "remote"` and is contained lexically; a host root that does not resolve refuses every path.
- Uploads (`m365_file_draft_upload`, `gws_file_draft_upload`) name their source only as a contained `sandboxPath` or an `artifact`; there is no `filePath` parameter. A draft built from `sandboxPath` records the resolved `filePath` and its `contentHash`. At execution every adapter re-resolves that `filePath` through its `filesystem` option (the package passes the `root` filesystem; an adapter without one refuses `filePath`), reads it under the byte cap and checks the hash: a file changed after approval fails with `ERR_PRISM_WORK_DRAFT_DIGEST` and nothing is sent. The CLI adapters then hand the vendor binary a private `0600` copy of the verified bytes in a fresh temp directory, removed after the call, never the original path. Cost: one extra temp-file write per CLI upload, bounded by `maxFileBytes`.
- Connector credentials and the OCR key are ref-only and redacted everywhere after resolution.
- The worker pool (two workers) starts lazily. Each package instance holds it from `setup` and releases it in `onDispose`; the pool closes when the last holder releases, so disposing one agent does not stop another agent's extraction. `closeWorkerPool()` is the process-wide shutdown for tests and hosts.
- The reader offloads by parser: the built-in PDF, DOCX, XLSX and PPTX parsers run on the pool when the input is large enough to pay for the hop (64 KiB and the result-clone price). A host-supplied parser or the Mistral OCR parser runs in process. A pooled extraction honors the call's abort signal and `reader.extractTimeoutMs`: a stuck parse is stopped by terminating its worker, because the parsers take no signal.
- OOXML is bounded before it is inflated. Every Office parse (`office_*` tools, the reader's DOCX/XLSX/PPTX parsers, `parseDocument`/`importDocument`, and `parseWorkbook` in `./work/sheets`) first reads the ZIP central directory and refuses ZIP64, more than 8,192 entries, declared uncompressed sizes over `maxUncompressedBytes` (default 64 MiB, in total and per part), and a part over 1 MiB whose compression ratio exceeds `maxCompressionRatio` (default 200). It then inflates each XML part the parser reads under its declared size, one part at a time (a part that inflates past it is refused), and counts worksheet cells against `maxCells`, `word/document.xml` paragraphs against `maxBlocks + maxCells`, and slide parts against `maxSlides`, before the library builds anything. Each refusal is a `DocumentsCapError` naming the limit and the part. Both caps are `DocumentCaps` fields (`resolveDocumentCaps`); the host's value is the cap. `parseWorkbook` takes them as `SheetsCaps` fields and throws its own `SheetsCapError` with the same message; its cell count is bounded by `maxSheets × maxRows × maxColumns`. The check costs one extra inflate of the read parts: about 12% of the parse time on a 500,000-cell sheet.
- OCR is off by default and costs one external Mistral call per page when enabled.

## Optional Office peers

Install `@office-open/docx@0.14.5`, `@office-open/pptx@0.14.5`, `@office-open/xlsx@0.14.5`, `@office-open/xml@0.14.5`, `ajv` and `fast-xml-parser@5.12.1` for Office tools and OOXML reading. Missing peers produce a status note and disable Office tools; connectors and skills still register. Direct documents, sheets and diagrams library imports require their peers. See the [bundle footprint](../README.md#dependencies-and-footprint).
