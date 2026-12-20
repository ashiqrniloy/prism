import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { extname } from "node:path";
import type { ResourceLoadContext, ResourceLoader } from "@arnilo/prism";
import type { WebFetchService } from "@arnilo/prism-tools/web";
import { RagLimitError, RagValidationError } from "./errors.js";
import { resolveRagLimits } from "./limits.js";
import type { DocumentLoader, LoadedDocument } from "./types.js";
import { nonEmpty, readCapped } from "./util.js";

export interface ResourceDocumentLoaderOptions {
  readonly loader: ResourceLoader;
  readonly context?: ResourceLoadContext;
}

export interface WebFetchDocumentLoaderOptions {
  /** The `web.fetch` service (`@arnilo/prism-tools/web`), consumed through `services.consume`. */
  readonly fetcher: WebFetchService;
}

export function createResourceDocumentLoader(options: ResourceDocumentLoaderOptions): DocumentLoader {
  return {
    async load(uri, loadOptions = {}) {
      nonEmpty(uri, "uri");
      const context = { ...options.context, ...(loadOptions.signal ? { signal: loadOptions.signal } : {}) };
      const resource = await options.loader.load(uri, context);
      if (resource.text === undefined && resource.data === undefined) throw new RagValidationError("resource has no text or data");
      const document: LoadedDocument = Object.freeze({
        uri: resource.uri,
        ...(resource.mediaType ? { mediaType: resource.mediaType } : {}),
        ...(resource.text !== undefined ? { text: resource.text } : { data: new Uint8Array(resource.data!) }),
      });
      assertDocumentBytes(document, loadOptions.maxBytes);
      return document;
    },
  };
}

export function createWebFetchDocumentLoader(options: WebFetchDocumentLoaderOptions): DocumentLoader {
  return {
    async load(uri, loadOptions = {}) {
      const url = publicWebUrl(uri);
      // The fetch caps the kept Markdown at `maxBytes`, so a large page arrives already bounded.
      const document = await options.fetcher.fetch(url, {
        ...(loadOptions.signal ? { signal: loadOptions.signal } : {}),
        ...(loadOptions.maxBytes ? { maxBytes: loadOptions.maxBytes } : {}),
      });
      publicWebUrl(document.url);
      if (!document.untrusted || !document.markdown) throw new RagValidationError("web fetcher returned an invalid untrusted document");
      const loaded: LoadedDocument = Object.freeze({
        uri: document.url,
        sourceId: document.citationId,
        mediaType: "text/markdown",
        text: document.markdown,
        metadata: {
          web: {
            citationId: document.citationId,
            provider: document.provider,
            url: document.url,
            retrievedAt: document.retrievedAt,
          },
          untrusted: true,
        },
      });
      assertDocumentBytes(loaded, loadOptions.maxBytes);
      return loaded;
    },
  };
}

/**
 * A {@link ResourceLoader} over local file paths, bounded before the body is in memory (plan 261 Task 14): it `stat`s
 * the file and refuses one above `maxBytes` without opening it, then reads through a stream capped at the same limit,
 * so a file that grows between `stat` and read is still bounded. Wrap it in {@link createResourceDocumentLoader}.
 */
export function createFileResourceLoader(options: { readonly maxBytes?: number } = {}): ResourceLoader {
  const limit = resolveRagLimits({ maxDocumentBytes: options.maxBytes }).maxDocumentBytes;
  return {
    async load(uri, context = {}) {
      context.signal?.throwIfAborted();
      const info = await stat(uri);
      if (!info.isFile()) throw new RagValidationError("document path is not a regular file");
      if (info.size > limit) throw new RagLimitError(`document exceeds ${limit} bytes`);
      const data = await readCapped(createReadStream(uri, context.signal ? { signal: context.signal } : {}), limit);
      return { uri, mediaType: mediaTypeFor(uri), data };
    },
  };
}

function mediaTypeFor(file: string): string {
  switch (extname(file).toLowerCase()) {
    case ".md":
    case ".markdown":
    case ".mdx":
      return "text/markdown";
    case ".html":
    case ".htm":
      return "text/html";
    case ".pdf":
      return "application/pdf";
    case ".json":
      return "application/json";
    default:
      return "text/plain";
  }
}

function assertDocumentBytes(document: LoadedDocument, maxBytes: number | undefined): void {
  const limit = resolveRagLimits({ maxDocumentBytes: maxBytes }).maxDocumentBytes;
  const bytes = document.data ?? Buffer.from(document.text ?? "", "utf8");
  if (bytes.byteLength > limit) throw new RagLimitError(`document exceeds ${limit} bytes`);
}

function publicWebUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new RagValidationError("web document URI must be an absolute HTTP(S) URL");
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!/^https?:$/u.test(url.protocol) || url.username || url.password || privateOrLocalHost(host)) {
    throw new RagValidationError("web document URI must use a public hostname without credentials");
  }
  url.hash = "";
  return url.toString();
}

function privateOrLocalHost(host: string): boolean {
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(host) || host.includes(":")) return true; // Require fetcher DNS policy for hostnames; never fetch IP literals.
  return false;
}
