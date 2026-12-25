# Resource loading

## What it does

Resource helpers decode text, JSON objects, and binary payloads through a caller-provided `ResourceLoader`.

APIs:

- `loadBinaryResource()`
- `loadTextResource()`
- `loadJsonResource()`
- `ResourceLoader`, `Resource`, `ResourceLoadContext`

## When to use it

Use these helpers when a host already has a resource loader and wants small decoding helpers for prompts, skills, binary attachments, or package resources.

Do not use them for filesystem access, network access, package discovery, URI routing, caching, trust policy, dynamic imports, or agent/session runtime startup. The host-provided loader owns all I/O and trust decisions.

## Inputs / request

```ts
loadBinaryResource(loader, uri, context?, options?)
loadTextResource(loader, uri, context?)
loadJsonResource(loader, uri, context?)
```

Inputs:

| Field | Type | Purpose |
| --- | --- | --- |
| `loader` | `ResourceLoader` | Host-owned loader called once for the requested URI. |
| `uri` | `string` | Resource identifier chosen by the host/package. |
| `context` | `ResourceLoadContext` | Optional abort signal and metadata forwarded to the loader. |
| `options` | `LoadBinaryResourceOptions` | Optional `maxItemBytes` override for `loadBinaryResource()`. |

## Outputs / response / events

- `loadBinaryResource()` returns `resource.data` or UTF-8 encoded `resource.text`, rejecting payloads above `maxItemBytes` (default `DEFAULT_MAX_MEDIA_ITEM_BYTES`).
- `loadTextResource()` returns `resource.text` or decodes `resource.data` with `TextDecoder`.
- `loadJsonResource()` parses text as JSON and returns a JSON object.
- No events are emitted and no registries are modified.

## Request/response example

```json
{
  "uri": "package://demo/config.json",
  "resource": {
    "mediaType": "application/json",
    "text": "{\"name\":\"demo-package\"}"
  }
}
```

## Implementation example

```ts
import { loadBinaryResource, loadJsonResource, loadTextResource, type ResourceLoader } from "@arnilo/prism";

const loader: ResourceLoader = {
  async load(uri, context) {
    context?.signal?.throwIfAborted();
    if (uri.endsWith("config.json")) {
      return { uri, mediaType: "application/json", text: '{"name":"demo-package"}' };
    }
    if (uri.endsWith(".pdf")) {
      return { uri, mediaType: "application/pdf", data: pdfBytes };
    }
    return { uri, mediaType: "text/markdown", text: "Prompt text" };
  },
};

const bytes = await loadBinaryResource(loader, "package://demo/report.pdf");
const config = await loadJsonResource(loader, "package://demo/config.json");
const prompt = await loadTextResource(loader, "package://demo/prompt.md");

console.log(bytes.byteLength, config.name, prompt);
```

## Extension and configuration notes

- Helpers do not choose a loader by URI scheme. Hosts can use contribution registries or their own routing when they need that.
- Helpers do not execute loaded text or imported modules. Package activation remains a host decision.
- The package manifest is not a resource: `@arnilo/prism/manifest` (`readManifest`, `parseManifest`) reads and validates it.
- `@arnilo/prism-knowledge/rag` `createResourceDocumentLoader({ loader, context? })` is the RAG bridge for an already-authorized artifact. It calls the supplied `ResourceLoader` once for a caller-selected URI, preserves text/binary media type, and adds no URI routing, local-file discovery, or network fallback. Pair it with a bounded RAG `Parser`; `replaceDocument()` then chunks and atomically replaces one exact RAG source.
- For public web documents, use `createWebFetchDocumentLoader({ fetcher })` with a host-configured `@arnilo/prism-tools/web` fetch adapter instead of adding web I/O to a `ResourceLoader`. It reuses normalized citation/trust data; the web adapter retains DNS/SSRF policy ownership.

## Security and performance notes

- The caller-provided loader owns URI trust, permissions, filesystem/network access, and credential boundaries.
- Node hosts can use `createPathTrustPolicy` to guard filesystem paths. It resolves symlinks on the trusted root and target and rejects paths whose realpath escapes the root; missing roots or realpath errors fail closed.
- `loadBinaryResource()` enforces `ResourceLoadContext.permission` and a finite byte ceiling per call.
- Helpers call `loader.load()` once per helper call and do not cache, scan, list, watch, poll, or discover packages.
- JSON parsing fails closed for invalid JSON or non-object JSON.
- Do not put resolved credential values, tokens, headers, or executable code in loaded config, manifests, prompts, skills, or metadata.
- A RAG resource loader is not permission escalation: pass the same host-owned trust/permission context used for any resource load. HTML/PDF parser output and web content are untrusted inert text; compressed/scanned PDFs require a host parser rather than partial fallback.

## SKILL.md frontmatter

`parseSkillFile()` and `parseAgentFile()` read the frontmatter of a `SKILL.md` or agent markdown file with a strict YAML subset: plain and quoted scalars (single-quoted `''` and double-quoted backslash escapes), folded and literal block scalars (`>`, `|`, with `-`/`+` chomping), multi-line plain scalars, nested maps by indentation, block and flow lists, and block lists of maps. Values are always strings, so `true` or `1.0.0` never becomes a boolean or a number. Full-line `#` comments are ignored; anchors, aliases, tags, flow maps, tabs as indentation, and nesting deeper than 8 levels fail with `Malformed frontmatter in <path>: <reason> at line N` instead of being guessed.

Fields Prism reads:

- `name` — the skill or agent name (falls back to the parent directory name).
- `description` — the catalog description and the agent declaration's description.
- `toolNames` or `tools` — the tool names a skill requires, as a YAML list.
- every other key — kept under `metadata`; nested maps stay nested objects.

`allowed-tools`, `disallowed-tools`, `hooks`, and the other Claude Code or Codex fields are metadata only. They never grant permissions: tool visibility and the hard-deny hook remain host-owned, and a skill body's capitalized tool names (`Read`, `Edit`, `Bash`) are instructions, not Prism tool registrations. `parseAgentFile()` also returns the markdown body as `instructions`, and a resumed or discovered file is not more trusted because it parsed.

## MCP resources

MCP resources never enter a run by themselves, and never through a `ResourceLoader`. There are two ways to read them:

- **By the host.** `connectMcpCapabilities()` from `@arnilo/prism-extensions/mcp` returns a bridge with `listResources()`, `listResourceTemplates()` and `readResource()`. They apply page, item, byte and time bounds and return untrusted protocol output.
- **By the model, when the host opts in.** `servers[].resources` in the package config registers `mcp_resources_list` and `mcp_resource_read`. The model can read only what the server lists, within the host's URI prefixes, and both results are marked `untrusted_external`. See the [package README](../packages/extensions/mcp/README.md#resources).

A Prism MCP server exposes explicit fixed URIs and authorizes each read. MCP roots are host-consented client callbacks; Prism neither discovers filesystem roots nor widens `ResourceLoader` access.

## Related APIs

- [Multimodal content](provider-kit.md): bounded `resolveMediaContentBlock()` and SSRF/MIME policy for URL/resource/binary sources.
- [Configuration and manifests](manifest.md): the data-only package manifest.
- [Contribution registries](packages.md): host-owned registries can store resource loaders.
- [Public contracts](packages.md): base `ResourceLoader`, `Resource`, and `ResourceLoadContext` contracts.

`ResourceLoadContext.permission` checks `resource:<uri>:load` before calling the loader. Prism still does no resource discovery, package discovery, or trust prompts; hosts own those decisions. See [Security/auth/trust](settings-auth-trust-security.md).
