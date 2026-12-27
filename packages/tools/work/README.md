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
| Office documents | `office_parse`, `office_import`, `office_diff`, `office_preview`, [`sheet_read`](#office-files-and-sheets) | `read` | `office.enabled` (default `true`) |
| Office documents | `office_generate`, `office_patch` | `write` | `office.enabled` (default `true`) |
| Sandbox exec | `work_exec` | `execute` | `work.enabled` (default `true`) plus a host `work.sandbox` service |
| Connectors (reads) | `m365_*` / `gws_*` list, get and search tools ([which adapter has which](#mail-replies-attachments-search-and-guests)) | `network`; the downloads (`*_file_get`, `*_mail_attachment_get`) also `write` | a configured `connectors.*.credential` ref |
| Connectors (writes) | `*_draft_*` | `network` + `external` | a configured credential plus an approval path: the host services, or `connectors.approval: "kernel"` (below) |

`office_parse`, `office_import`, `sheet_read`, and `office_patch`, `office_diff` and `office_preview` on a file return
results tagged `trust: "untrusted_external"`, which the kernel wraps in its envelope (`docs/tools.md`).

### Office files and sheets

`office_patch` and `office_preview` take exactly one of `path` (a `.docx`, `.xlsx` or `.pptx` file) and `model`;
`office_diff` takes `from` and `to`, each a model or `{ path }`. A path keeps the document out of the conversation:
`office_patch` with `path` and `outputPath` returns the hash, size and `fidelity`, not the model.

A written file is built anew from the model, so what the model does not hold (much formatting, for example) is lost in
the copy. `fidelity` lists what was found. For a workbook that includes `cell-formats`, `merged-cells`,
`conditional-formats`, `data-validations`, `filters`, `hyperlinks`, `tables`, `defined-names`, `date-1904` (dates counted
from 1904), `array-formulas` (written as plain formulas) and `formulas` (some could not be read, such as a data table's;
the copy has their last value). `skipped-rows` means the sheet has gaps between its rows: the copy moves the later rows
up, so cell references to them change. Formulas filled down a column are written out for each cell.
A host `redactor` covers what the tools return. A file that `office_patch` writes keeps its source's own text.

`sheet_read` reads an `.xlsx`, `.csv` or `.tsv` file one page at a time:

```json
{ "path": "q4.xlsx", "sheet": "Revenue", "range": "A1:F500", "offset": 0, "limit": 200 }
```

- The result has `sheets`, `sheet`, `columns` (name and inferred type), `rows`, `totalRows` and, when there is more, `nextOffset`. Pass that back as `offset`.
- A header row is in `columns`; it is not in `rows` or `totalRows`. `range` uses the sheet's own row numbers.
- `limit` defaults to 200 rows, at most `office.maxSheetRows`. A page also stops at 256 KiB, so a page of wide rows can be shorter; a single row over that is refused with `ERR_PRISM_WORK_LIMIT`.
- A number with a leading zero, such as the ZIP code `02139`, is an identifier: it stays text, and so does the rest of its column when it is within the sampled rows.
- A formula cell has its formula and last value. One that cannot be read has only the value, and `warnings` says so. Dates of a workbook that counts from 1904 are converted.
- A file may take at most 5,000,000 cells once every row is as wide as the widest one of its sheet, so empty cells count. Past that it is refused.
- Each page reads and parses the file again.

### Mail reads

The mail read tools return the shared `WorkMailMessage` shape for both providers: `subject`, `from`, `to`, `cc`,
`receivedAt` and `preview`. `m365_mail_get` and `gws_mail_get` also return `body`, plain text: an HTML body
(Graph `body.contentType: "html"`, or a Gmail message with only a `text/html` part) is converted to text, with
`<script>`, `<style>`, `<head>`, `<title>` and `<template>` content and comments dropped. Gmail fields come from
`payload.headers`, and the body from the first `text/plain` part (depth first), else the first `text/html` part.
The body is cut at `limits.maxMailBodyBytes` (default 65,536 UTF-8 bytes) on a character boundary, with
`bodyTruncated: true`. List tools return no body. The Graph HTTP adapter asks Graph for text bodies
(`Prefer: outlook.body-content-type="text"`). Mail content is untrusted and stays inside the kernel envelope.
`m365_mail_get` and `gws_mail_get` also return `replyTo`, `threadId`, `messageIdHeader`, `hasAttachments` and
`attachments: [{ id, name?, mimeType?, size? }]` when the provider gives them. The m365 CLI does not list attachments.
Events carry `organizer` and `attendees: [{ email, name?, optional?, resource?, response? }]`; `resource: true` is a room.
Event times carry their UTC offset. Outlook gives UTC (`Z`); a time in another zone has the zone's name in `timeZone`.

The package entry builds the CLI connector adapters by default; `connectors.<provider>.transport: "http"`
builds `createMicrosoft365HttpAdapter` / `createGoogleWorkspaceHttpAdapter` instead, with the same credential (the
token is read from the credential's `M365_ACCESSTOKEN` / `GOOGLE_ACCESS_TOKEN` entry, or its plain value). With a
host `work.scanInbound` service ([below](#checking-what-leaves-and-what-arrives)) it adds the downloads `m365_file_get`,
`gws_file_get` and `m365_mail_attachment_get`, which the CLIs cannot serve:

```jsonc
{ "connectors": { "microsoft365": { "credential": "env:M365_TOKEN", "transport": "http", "identity": { … } } } }
```

### Mail replies, attachments, search and guests

An operation is offered only where the vendor documents a way to do it. "No" means the tool is not registered on that
adapter; an operation named in `allowedOps` that the CLI cannot run is left out, and a `warn` note at setup names it.

| Operation | Tools | m365 CLI | Graph HTTP | gws CLI | Google HTTP |
| --- | --- | --- | --- | --- | --- |
| `mail.search` | `m365_mail_search`, `gws_mail_search` | yes | yes | yes | yes |
| `mail.attachment.get` | `m365_mail_attachment_get`, `gws_mail_attachment_get` | no | yes | up to about 1.5 MiB | yes |
| `mail.reply` | `m365_mail_draft_reply`, `gws_mail_draft_reply` | no | yes | yes | yes |
| `calendar.update` | `m365_calendar_draft_update`, `gws_calendar_draft_update` | no | yes | yes | yes |
| `calendar.delete` | `m365_calendar_draft_delete`, `gws_calendar_draft_delete` | yes | yes | yes | yes |
| `file.search` | `m365_file_search` (Google: `gws_file_list` takes `q`) | yes | yes | n/a | n/a |

- **Search** takes `query` (at most 1,024 characters), `maxResults` and `cursor`. Outlook and SharePoint queries are KQL, Gmail's are Gmail search. Through the m365 CLI a page has at most 25 messages. `m365_file_search` covers OneDrive and SharePoint; a result's `driveId` and `resourceId` go to `m365_file_get`. It needs the Graph permission `Files.Read.All` or `Sites.Read.All`, and a work or school account.
- **Attachments.** The id comes from `*_mail_get`. The bytes pass `work.scanInbound` before they are stored, and an attachment over `limits.maxAttachmentBytes` (default 5 MiB; never over `maxFileBytes`) is refused, before the download when the provider states its size. An Outlook attachment that is only a link has no bytes and is refused. A stored artifact is always `application/octet-stream`; the sender's own name and type are in the result.
- **Replies** go to the message's `Reply-To` addresses, or else its sender. The model cannot name recipients. They are read once, when the draft is made, and stored in it: the recipient policy, the approval and the send all use those. There is no reply-all. The subject is the original's with `Re: `. Over Graph HTTP a reply creates a reply draft (`createReply`), PATCHes its subject, body and recipients to the approved target, reads the draft back with `$select=toRecipients,ccRecipients,bccRecipients`, and refuses and deletes the draft unless those recipients are exactly the approved set before sending it (`mail.reply` does not call `/reply`).
- **Guests.** `attendees: [{ email, optional? }]` takes at most 200 plain addresses. On an update it replaces the whole guest list. A guest or room that stays is sent back as the provider has it, so answers, extra guests and rooms are kept; `optional` changes only when it is given. The provider notifies guests of every change, so an invited guest, and every guest already on the event, must pass `work.recipients`; without that service only events without guests can be written. Google rooms, and the user on their own Google calendar, are not checked.
- **Times.** `start` and `end` need a UTC offset or `Z`, such as `2026-10-01T09:00:00+02:00`. A time without one is refused with `ERR_PRISM_WORK_INPUT` before anybody is asked. Outlook gets the same moment in UTC.
- **Recurring events.** A whole series cannot be updated or deleted (`ERR_PRISM_WORK_POLICY`): its occurrences can have guests of their own, which the series does not list. Name one occurrence instead. `gws_calendar_list` returns occurrence ids with `singleEvents: true`, `m365_calendar_list` over HTTP with both `startDateTime` and `endDateTime`; the m365 CLI lists only the series.
- **Ids and addresses.** An id of `.` or `..` is refused, and through the m365 CLI, which puts ids into the request path unencoded, so is one with `/`, `\`, `?`, `#` or `%`. An address with a second `@` or an encoded word (`=?`) never passes `work.recipients`, whatever the service answers.
- **An event that changes meanwhile.** An update or a delete reads the event again just before the send. When its guests, title or time are no longer what was approved, it is refused with `ERR_PRISM_WORK_DRAFT_DIGEST` and nothing is sent. A short gap between that read and the send remains.
- **Live-account status (0.17.0).** D6 approved only `opencode-go/hy4-flash` for 0.17.0 and named no Microsoft 365 or Google Workspace test accounts or recipients. Graph replies and guest-list updates, the `gws` and `m365` CLI paths (including `gws --upload` and `m365 --userName`) were verified against local fakes and vendor documentation, not a live account; the live Graph reply check remains in `plans/backlog.md`. The Graph HTTP draft read-back above makes the reply fail closed against an extra or substituted recipient without relying on `/reply`'s `toRecipients` semantics. `gws --name=value` remains unverified live (`work/gws-argv-live`).

Retries: the HTTP adapters retry a read (`GET`, and the search `POST` of `m365_file_search`) that answers `429` or `503` up to `limits.maxRetries` times
(default 2), waiting the `Retry-After` delay (capped at `limits.timeoutMs`) or 500 ms × 2^attempt with jitter. A
write is never retried by the connector; its retry is the next tool call, through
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
must be `view` or `edit`, as in the HTTP adapter. That CLI replaces a value that starts with `@` by the contents of the
file it names, and `@meid` / `@meusername` by the signed-in user, so such a value is refused with
`ERR_PRISM_WORK_INPUT`; text must not start with `@`. A value in quotes keeps them. `gws` is not yet verified to read `--name=value` for every option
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

### Who approves a connector write

`connectors.approval` chooses, in host or user config (never project config):

| Mode | Who says yes | What makes it run once | Needs |
| --- | --- | --- | --- |
| `"service"` (default) | the host's `work.approval` service, or a draft the host marked approved in `work.drafts` | the `work.idempotency` claim | the services in the next section, and agent `ownership` |
| `"kernel"` | the kernel's own ask: a `host.ui` confirm, or a suspended run the host resumes | the agent's `effectStore` | agent `ownership`, `effectStore`, and the `work.recipients` service for mail and share tools |

```ts
const agent = await createAgent({
  model,
  ownership: { tenantId },
  effectStore,
  host: { ui },
  packages: [recipientPolicy(), toolsWork({ root, connectors: { approval: "kernel", microsoft365 } })],
});
// Confirm: Approve tool "m365_mail_draft_send"
//          m365_mail_draft_send: mail.send to a@corp.example; payload sha256:3f2a9c41d07b
```

In kernel mode:

- **The ask.** Before a write the package renders the draft and asks. The reason names the tool, the operation, the recipients (the first 8, then `+N more`) or the target (an event change names both), and the start of the payload digest; it holds no subject, body or file name and is at most 512 characters. The kernel adds the redacted arguments to a `host.ui` confirm. Arguments longer than `ceilings.askPreviewChars` (default 32,768), such as a long mail body, are not shown inline: the run suspends instead.
- **Early refusals.** Missing fields, a value the CLI cannot take as written, a recipient the policy does not allow, a stale or foreign draft, and an agent without `ownership` are refused with the reason, and nobody is asked. A missing `effectStore` is only found after the ask: the call then fails with `ERR_PRISM_TOOL_EFFECT_REQUIRED` and nothing is sent.
- **Proof.** The tool sends only a call this package asked about, once, with the same arguments and the same payload digest. If a host disables the package's `tool.call` hook, or calls the tool directly, the write is refused.
- **What the approval covers.** The kernel compares arguments, so the package also binds content: `draftId` needs its `revision`, and an upload whose file, a reply whose recipients, or an event change whose event or guests changed after the ask is refused, also after a restart. An approver who sees `{ draftId, revision }` sees the recipients and the digest, not the text.
- **Approving more than one call.** An `allow_for_run` decision on the tool name approves every later write of that tool in the run, to any allowed recipient, without a new ask. Scope such a decision with `argumentsHash`.
- **Drafts.** They are kept in memory unless the host provides `work.drafts`. A suspended `{ draftId, revision }` call resumed in a new process needs `work.drafts`; without it the draft is not found and the call is refused. A call that carries its content resumes without it.
- **Results.** A write that is known not to have happened returns a value, not an error: `{ status: "refused" | "failed", code, message, retryable, draftId?, revision? }`. An unknown outcome is an error, `ERR_PRISM_TOOL_EFFECT_UNKNOWN`. The kernel reports a refused value as a finished call, so count failures by the `work.mutation` event, not by the call status. After a retryable failure the draft goes back to `pending_approval` and the retry is asked again.
- `work.approval` and `work.idempotency` services are ignored; an `info` note at setup says so and names what kernel mode needs.
- With an approval package that also asks about these tools, the user is asked twice.

**Dry run** (both modes): every write tool takes `dryRun: true` and returns `{ status: "dry_run", op, recipients, payloadDigest, payload }`. This package asks nothing, and nothing is stored or sent. `payload` is the draft payload, before the adapter turns it into CLI arguments or an HTTP body; an upload shows `file: { byteLength, contentHash }` instead of its bytes, and never the host path. The checks of a real write apply, so a refused recipient refuses the dry run too.

### Host services for connector writes

In service mode a connector write tool drafts, waits for the host to approve, then runs once. The package registers it only when the host provides what that takes, as services from a host package listed before `toolsWork`:

| Service | Type | Needed by |
| --- | --- | --- |
| `work.idempotency` | `IdempotencyStore` (`createMemoryIdempotencyStore()` or a durable store) | every write tool |
| `work.approval` | `WorkApprovalGate` (`isApproved(draft)`) | every write tool, unless `work.drafts` is given |
| `work.drafts` | `WorkDraftStore`, passed to both CLI adapters as `draftStore`; the host approves a draft by marking it `approved` | every write tool, unless `work.approval` is given |
| `work.recipients` | `ExternalRecipientPolicy` (`allow(address)`, called with each address, and with the bare domain, such as `corp.example`, of a `gws_file_draft_share` to a whole domain; with none, every recipient is denied) | the mail send, mail reply and file share tools; the event tools when an event has guests |
| `work.outbound` | `WorkOutboundInspector` (`inspect(input, signal)`, [below](#checking-what-leaves-and-what-arrives)) | with `connectors.outbound: "required"`, every write tool except `m365_todo_draft_complete` and `gws_task_draft_complete` |

A write tool whose services are missing is not registered, and setup writes one `info` note naming the missing services and the number of tools dropped; the read tools register as before. In service mode write tools declare `effect: { kind: "external_mutation", idempotency: "tool_managed" }` (kernel mode: `"required"`; a dry run: none), so they also need agent `ownership`: the kernel derives each call's idempotency key from it and refuses the call without it. `createWorkTools`, the library function, checks none of this at build time: a host that builds its own tool list passes `approval`, `idempotencyStore`, `externalRecipients`, `outbound` and `scanInbound` itself.

Draft lifecycle: a write creates a draft (`pending_approval`), or resumes the one named by `draftId`. Once approved, the call claims the idempotency record `draft:<provider>:<draftId>@<revision>` (the kernel's per-call key is stored on it as `callKey`), moves the draft `approved → executing` by compare-and-set on the token read with it, runs the operation, and marks it `executed`. A second call on the same draft revision runs nothing: it returns `status: "duplicate"`, with the first result (`resourceId`) when this process's idempotency store recorded it, or fails with `ERR_PRISM_WORK_IDEMPOTENCY_UNKNOWN` when the first outcome is unknown. The claim covers calls sharing one idempotency store; the compare-and-set covers sessions sharing a durable `work.drafts` store. A call without `draftId` creates its draft under an id derived from the kernel key, so a replay of the same call (after a crash or resume) finds its own draft instead of sending again. An `executing` draft cannot be updated or approved.

Failure classes: a failed run is classified by what is known to have reached the provider. `WorkToolError` carries `status` (the HTTP status, when the provider answered) `retryAfterMs` (from `Retry-After`, seconds or an HTTP date) and `sent`: `false` when the call failed before a request or the write's CLI process carried it, `true` when that process had already started. A custom `runner` or adapter can set `sent` too; without it the code decides.

| Class | When | Draft | Claim record | Message suffix |
| --- | --- | --- | --- | --- |
| retryable | HTTP `401`, `408`, `429`; `ERR_PRISM_WORK_CREDENTIAL`; before the write was sent, a failed read of the event, a failed CLI `version` check, an abort (also while waiting for a CLI process slot), or an error of a host service | back to `approved`; the next call sends (kernel mode: `pending_approval`; the next call asks) | `failed_retryable` | `; retry later` |
| terminal | any other HTTP `4xx`; `ERR_PRISM_WORK_INPUT`, `_POLICY`, `_LIMIT`, `_DRAFT_DIGEST`, `_ARGV`, `_FORBIDDEN`, `_SPAWN`, `_VERSION`, `_CAPABILITY` | `rejected`; change it (a new revision) to send | `failed_terminal` with the code | `; the draft was not sent` |
| unknown | HTTP `5xx`, a network error or timeout after the request was sent, a CLI non-zero exit, an over-limit answer to an OK response, CLI output over a limit | `unknown`; needs reconciliation | `unknown` | none |

An unknown outcome is never retried automatically, so a message is not sent twice on a guess.

### Checking what leaves and what arrives

**Outbound.** A host can check the content of a connector write (data loss prevention) with the service `work.outbound`. The package brings no detector; policy stays with the host:

```ts
import type { WorkOutboundInspector } from "@arnilo/prism-tools/work/connectors";

const outbound: WorkOutboundInspector = {
  async inspect({ subject, text, html, target, attachments }, signal) {
    const words = [subject, text, html, JSON.stringify(target)].join("\n");
    if (hasCardNumber(words)) return { action: "deny", reason: "card number" };
    return (await scanFiles(attachments, signal)) ? { action: "allow" } : { action: "deny", reason: "file refused" };
  },
};
prism.services.provide("work.outbound", outbound);
```

It is called once per write, in both approval modes, after the approval and just before the send. A write that was not approved, and a dry run, never reach it. Completing a task sends no content and is not checked.

| `inspect` input | Meaning |
| --- | --- |
| `op`, `provider`, `identity`, `recipients` | the operation and who it acts for and sends to |
| `subject` | the mail subject, or the title of an event, task or new document |
| `text` | the body, the inserted and replaced text of a document or slide, or the cells of a sheet (tab and line separated); an HTML body as plain text |
| `html` | the raw body, when it is HTML. Its comments, title, styles and attributes are sent too, and `text` has none of them, so check both |
| `target` | every other field that is sent: file, folder, link, domain, role, sender, times. A share or a copy has no text or bytes, only this |
| `attachments` | `{ name?, mimeType?, bytes, contentHash }` of an upload |

- `{ action: "allow" }` sends. `{ action: "deny", reason }` refuses with `ERR_PRISM_WORK_POLICY` and `outbound content refused: <reason>`; the model sees the reason, on one line and at most 200 characters. The draft becomes `rejected`, and the audit record's status is `refused`.
- It fails closed: a throw, a timeout (`connectors.outboundTimeoutMs`, default 10,000), an abort or any other answer refuses the write. The service's own error text is not passed on, because it may quote the content.
- The bytes checked are the bytes sent: the adapter reads the file again and refuses it when its hash changed.
- `connectors.outbound: "required"` registers no write tool that sends content unless the service is there; the setup note names `work.outbound`. With `"optional"` (the default) and no service, nothing is checked.

**Inbound.** `*_file_get` and `*_mail_attachment_get` register only when the host provides `work.scanInbound`, a function `({ bytes, name?, mimeType? }, signal?) => void`. It gets the downloaded bytes before they are stored or written, and refuses the file by throwing. `name` and `mimeType` are what a mail attachment's sender wrote, so do not trust them; for a drive file `name` is the item id and there is no type. Without the service, an `info` note at setup says so.

**Where a download goes.** To `destPath` inside `root`, where it replaces a file already there (so the download tools declare the `write` effect), or to the host's artifact store when it provides `work.artifacts`, a `WorkFileArtifactStore` (`createRef(input)` and `bodies`). Uploads then go through the store too. In kernel mode `createRef` must return the same reference for the same file, because the upload is rendered once for the ask and once for the send.

### Audit events

Every connector write call that settles emits one `work.mutation` package event in its session, in both modes, whether it was sent or not. The run ledger stores it with the run's ownership; without a ledger it still reaches `agent.events` and session subscribers. The type is `WorkMutationAuditRecord` (`@arnilo/prism-tools/work/connectors`):

| Field | Meaning |
| --- | --- |
| `tool`, `toolCallId`, `op`, `provider` | the call |
| `identity` | `{ tenantId, accountId?, userId?, principalId }` the connector acts for |
| `status` | `executed`, `duplicate`, `pending_approval`, `denied` (the ask was answered no, or another package or a run setting denied the asked call), `refused` (stopped by a check before sending), `failed` (tried, known not to have happened), `unknown` (tried, or still running when the call ended), `dry_run` |
| `draftId`, `revision`, `payloadDigest`, `recipients` | what would leave, when it got that far |
| `approval` | `{ via: "kernel" \| "service", toolCallId?, approvedAt? }`, when the draft was approved |
| `decision` | `{ via: "inline" \| "resume", outcome, principal? }`, the answer to the call's ask. `principal` is the one the kernel recorded: for a channel card that is the requester, and the approver is in the channel's own record. Absent when no ask was answered for this call: an `allow_for_run` decision, or `approvals: "deny"` |
| `resourceId`, `failureCode` | the provider's id, or the error code |

The record never holds a subject, a body or file bytes. A refusal by the recipient policy still names the recipients. A tool result that is a value carries the same record, without `decision`, as `metadata.workMutation`; a call that threw or was blocked has no such result, and only the event records it. A call replayed from the effect store does not settle again and emits nothing.

### Drafts and paging

Draft resume: every write tool accepts `draftId` and `revision` (the schema requires no field, since a resume passes only `draftId`; a call without `draftId` must carry the tool's required fields, else `ERR_PRISM_WORK_INPUT`). A call that got `pending_approval` is finished later by calling the same tool with `{ draftId, revision }` once the host approves. No write tool offers an `idempotencyKey` argument: the kernel supplies the key.

Paging: a list tool returns `{ items, nextCursor?, truncated?, untrusted: true }`. `nextCursor` means the provider has more; pass it back as `cursor` with the same arguments to get the next page. The cursor is the provider's page token only (Graph: the `$skiptoken` value, or the `$skip` count, of `@odata.nextLink`; Google: `nextPageToken`), base64url-encoded with the tool's name: a cursor from another tool, or a malformed one, is `ERR_PRISM_WORK_INPUT`. No URL from the model or the provider is fetched: the adapter rebuilds the next request on its own origin, and a Graph next link on another origin or path is not followed (the page says `truncated: true` instead). A Microsoft Search page (`m365_file_search`, and `m365_mail_search` through the CLI) has an offset as its token. The m365 CLI adapter returns whole lists and no cursor for them. `truncated: true` means a cap cut the result and the items past it are not in the page: a page over `limits.maxItemsPerPage`, a whole m365 CLI list or a `pageAll` result past `limits.maxAggregateItems`, or a `gws --page-all` stream past `limits.maxPaginationPages`. A `pageAll` Drive list over HTTP that reaches `maxPaginationPages` with pages left returns a `nextCursor` instead.

```ts
const hostServices = definePackage({
  name: "my-host-work-services",
  version: "1.0.0",
  requires: { api: 4 },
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
| `office.enabled` | `true` | `false` registers no `office_*` tool and no `sheet_read`. |
| `office.maxBytes` | document cap default | Byte cap of one Office, CSV or TSV file. |
| `office.maxSheetRows` | `2000` | Most rows one `sheet_read` call returns (positive integer; the host value is the cap). |
| `work.enabled` | `true` | `false` drops `work_exec`. The whole `work` key is host or user scope only. |
| `work.maxOutputBytes` | `65536` | Bytes of combined output `work_exec` returns (positive integer; the host value is the cap). |
| `work.timeoutMs` | `120000` | Wall timeout of one `work_exec` call. |
| `work.skillsRoot` | `/opt/prism-work/skills` | Absolute path of the vendored skills inside the sandbox; named in each skill's script-root line. |
| `reader` | none | Set it (`{}` is enough) to provide the `work.reader` service; without it there is no reader. |
| `reader.formats` | all four | `["pdf", "docx", "xlsx", "pptx"]` subset. A format whose optional peer is missing is dropped with one warn note. The whole `reader` key is host or user scope only. |
| `reader.maxBytes` / `maxPages` / `maxTextBytes` | reader defaults | Hard caps. |
| `reader.extractTimeoutMs` | 30,000 | Deadline in ms for one PDF/Office extraction on the worker pool. Past it the extraction fails and its worker is terminated and replaced. The OCR parser is not bounded by it (it has its own `timeoutMs`). |
| `reader.ocr` | off | `{ provider: "mistral", apiKey: "env:MISTRAL_API_KEY" }`; **one external call per page**. |
| `connectors.approval` | `"service"` | Who approves a connector write: the host's services (`"service"`) or the kernel's ask (`"kernel"`). |
| `connectors.outbound` | `"optional"` | `"required"` drops the write tools that send content when the host provides no `work.outbound` check. |
| `connectors.outboundTimeoutMs` | `10000` | Time one `work.outbound` check may take; past it nothing is sent. |
| `connectors.microsoft365` | none | `{ credential: "keyring:m365", transport?, binary?, configDir, identity, allowedOps? }`. The whole `connectors` key is host or user scope only. |
| `connectors.google` | none | `{ credential: "keyring:gws", transport?, binary?, configDir, identity, allowedOps? }`. |
| `connectors.*.transport` | `"cli"` | `"cli"` runs the `m365` / `gws` binary (needs `configDir`); `"http"` calls Graph / the Google APIs directly (needs only `credential` and `identity`) and adds the [operations the CLI has no command for](#mail-replies-attachments-search-and-guests). |
| `connectors.*.allowedOps` | the adapter's default set | Operations to allow. With `"cli"`, one the CLI cannot run is left out with a note. |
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

Most subpaths back a tool the package registers. Two have no tool; they are kept for hosts that call them directly (owner decision, plan 265 Task 16):

| Subpath | Tool that uses it | Purpose |
| --- | --- | --- |
| `./work/sheets` | `sheet_read` | `parseWorkbook` (XLSX) and `parseCsv` with decimal-safe cells and typed column inference |
| `./work/diagrams` | none: no tool uses it; for hosts that call it directly | draw.io XML: canonicalize, validate and embed diagrams |
| `./work/document-extraction` | none: no tool uses it; for hosts that call it directly | `createDocumentIngest`, the RAG ingestion adapter (local Markdown conversion through `@firecrawl/anydoc`) |

XLSX has one reader. `parseWorkbook` (`./work/sheets`) and `parseDocument`/`importDocument` (`./work/documents`, the `office_*` tools) both read the workbook through the same bounded row reader, which runs the OOXML bounds below before the library parse, and then type its cells: `parseWorkbook` keeps numeric text exact and infers column types; the document model reads numbers as numbers.

## Install

```bash
bun add @arnilo/prism @arnilo/prism-tools
```

## Security and cost

- File tools stay inside `root`. Every path argument (`office_*` and `sheet_read` `path`, `office_*` `outputPath`, the `destPath` of a download, upload `sandboxPath`) is resolved by the kernel's `resolveContainedPath` and the tool acts on the returned path, so a symlink in the root (from a checked-out repository or from `work_exec`) cannot carry a read or write outside it; a refusal is `ERR_PRISM_WORK_INPUT` "path escapes the configured root". `createLocalWorkFilesystem` opens with `O_NOFOLLOW`, so a link swapped in after the check fails with `ELOOP`. A filesystem whose `root` lives inside a container (it does not exist on the host) sets `rootKind: "remote"` and is contained lexically; a host root that does not resolve refuses every path.
- Uploads (`m365_file_draft_upload`, `gws_file_draft_upload`) name their source only as a contained `sandboxPath` or an `artifact`; there is no `filePath` parameter. `m365_file_draft_upload` stores the file under `name` (a plain file name), or else under the source file's own. A draft built from `sandboxPath` records the resolved `filePath` and its `contentHash`. At execution every adapter re-resolves that `filePath` through its `filesystem` option (the package passes the `root` filesystem; an adapter without one refuses `filePath`), reads it under the byte cap and checks the hash: a file changed after approval fails with `ERR_PRISM_WORK_DRAFT_DIGEST` and nothing is sent. The CLI adapters then hand the vendor binary a private `0600` copy of the verified bytes in a fresh temp directory, removed after the call, never the original path. Cost: one extra temp-file write per CLI upload, bounded by `maxFileBytes`.
- Connector credentials and the OCR key are ref-only and redacted everywhere after resolution.
- The worker pool (two workers) starts lazily. Each package instance holds it from `setup` and releases it in `onDispose`; the pool closes when the last holder releases, so disposing one agent does not stop another agent's extraction. `closeWorkerPool()` is the process-wide shutdown for tests and hosts.
- The reader offloads by parser: the built-in PDF, DOCX, XLSX and PPTX parsers run on the pool when the input is large enough to pay for the hop (64 KiB and the result-clone price). A host-supplied parser or the Mistral OCR parser runs in process. A pooled extraction honors the call's abort signal and `reader.extractTimeoutMs`: a stuck parse is stopped by terminating its worker, because the parsers take no signal.
- OOXML is bounded before it is inflated. Every Office parse (`office_*` tools, `sheet_read` on XLSX, the reader's DOCX/XLSX/PPTX parsers, `parseDocument`/`importDocument`, and `parseWorkbook` in `./work/sheets`) first reads the ZIP central directory and refuses ZIP64, more than 8,192 entries, declared uncompressed sizes over `maxUncompressedBytes` (default 64 MiB, in total and per part), and a part over 1 MiB whose compression ratio exceeds `maxCompressionRatio` (default 200). It then inflates each XML part the parser reads under its declared size, one part at a time (a part that inflates past it is refused), and counts worksheet cells against `maxCells`, `word/document.xml` paragraphs against `maxBlocks + maxCells`, and slide parts against `maxSlides`, before the library builds anything. Each refusal is a `DocumentsCapError` naming the limit and the part. Both caps are `DocumentCaps` fields (`resolveDocumentCaps`); the host's value is the cap. `parseWorkbook` takes them as `SheetsCaps` fields and throws its own `SheetsCapError` with the same message; its `maxCells` defaults to 5,000,000. Rows are counted at their full width while they are built, so a cell far to the right counts with the empty cells before it. The check costs one extra inflate of the read parts: about 12% of the parse time on a 500,000-cell sheet.
- `connectors.approval: "kernel"` costs one approval per connector write, unless a decision covers the run; the default `"service"` mode asks nothing itself. The ask renders the draft once more, which for an upload is one more read and hash of the file. Each write call adds one ledger row. A `work.outbound` service adds one call per write that sends content, and for an upload one more read of the file (at most `limits.maxFileBytes`, held in memory for the check). The package remembers the last 1,024 write calls that have not settled; the ask of an older one is forgotten and its send refused. For uploads, replies and event changes it keeps the content hash of the last 128 unsettled asks of a session; an older one is refused when it is resumed. A reply costs one read of the message for each time it is rendered; an event update or delete one read for each time it is rendered and one more just before the send.
- OCR is off by default and costs one external Mistral call per page when enabled.

## Optional Office peers

Install `@office-open/docx@0.14.5`, `@office-open/pptx@0.14.5`, `@office-open/xlsx@0.14.5`, `@office-open/xml@0.14.5`, `ajv` and `fast-xml-parser@5.12.1` for Office tools and OOXML reading. Missing peers produce a status note and disable Office tools and `sheet_read`, also for CSV; connectors and skills still register. Direct documents, sheets and diagrams library imports require their peers. See the [bundle footprint](../README.md#dependencies-and-footprint).
