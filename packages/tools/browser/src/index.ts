/**
 * `@arnilo/prism-tools/browser` — the first-party browser automation tools as a package.
 *
 * The default export registers the six exclusive model-facing tools from `createBrowserTools`
 * (`browser_open`, `browser_snapshot`, `browser_act`, `browser_close`, `browser_evaluate`,
 * `browser_observe`), each declaring its `effects` for the host approval hook. `playwright-core`
 * is imported dynamically in `setup` and used to launch the package's browser; each agent session gets one context, closed on `session.closed`; when it is missing
 * (or the launch fails) the package registers nothing and writes a `warn` status note. The
 * manager and the launched browser are closed in `onDispose`.
 *
 * Egress is fail-closed: without a `containedProxy` attestation every external request is denied,
 * unless the host opts out with `directEgress: true` (local development; setup writes a `warn` note).
 * `allowOrigins` narrows navigation to an explicit origin allowlist. Blocked schemes, loopback,
 * private, link-local, and ULA destinations are denied inside the manager in both modes, so they
 * hold under any approval mode.
 *
 * ```ts
 * import toolsBrowser from "@arnilo/prism-tools/browser";
 * import { createAgent } from "@arnilo/prism";
 *
 * // Production: egress forced through the host's contained proxy.
 * const agent = await createAgent({
 *   model,
 *   packages: [toolsBrowser({ containedProxy: { proxyEndpoint: "http://egress:3128", denyDirectEgress: true } })],
 * });
 * // Local development: no proxy, narrowed to an origin allowlist.
 * const dev = await createAgent({ model, packages: [toolsBrowser({ directEgress: true, allowOrigins: ["https://example.com"] })] });
 * ```
 */
import { fileURLToPath } from "node:url";
import { definePackage, type PackageInstance, type ToolCallDecision, type ToolCallHookPayload, type ToolDefinition } from "@arnilo/prism";
import manifest from "../../package.json" with { type: "json" };

import { type ToolsBrowserConfig, toolsBrowserConfigSchema } from "./config.js";
import type { DownloadMetadata } from "./downloads.js";
import { BrowserError } from "./errors.js";
import { type BrowserManager, createBrowserManager } from "./manager.js";
import type { BrowserNetworkPolicy } from "./network.js";
import { createBrowserTools } from "./tools.js";
import type { PlaywrightBrowser } from "./types.js";

// The moved 0.12 surface keeps its names, now behind one entry point.
export * from "./browser.js";
export type { ToolsBrowserConfig, ToolsBrowserProxyConfig } from "./config.js";
export { toolsBrowserConfigSchema } from "./config.js";

/** The subset of `playwright-core` the package uses; kept structural so the peer stays optional. */
interface PlaywrightChromium {
  launch(options: { readonly headless?: boolean; readonly executablePath?: string; readonly channel?: string }): Promise<PlaywrightBrowser>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Normalize `allowOrigins` entries to origins and deny every other origin. */
function originPolicy(allowOrigins: readonly string[]): BrowserNetworkPolicy["validateUrl"] {
  const allowed = new Set(
    allowOrigins.map((origin) => {
      try {
        return new URL(origin).origin;
      } catch {
        return origin;
      }
    }),
  );
  return (url: URL): boolean => allowed.has(url.origin);
}

/** The ask text for a release: sanitised name, size and hash prefix; never file content. */
function downloadReleaseAsk(download: { readonly suggestedName: string; readonly bytes: number; readonly sha256: string }): string {
  return `release download ${download.suggestedName} (${download.bytes} bytes, sha256 ${download.sha256.slice(0, 12)}) from quarantine`;
}

/**
 * The release gate in package mode: `download_release` asks at `tool.call` (approval package,
 * `host.ui` confirm, or a suspension decide), and the manager's `approveRelease` then releases only
 * a download that call asked about. The pin closes the gap where a call without `downloadId` asked
 * about one download and a newer one finished before the tool ran.
 */
function createReleaseGate(manager: () => BrowserManager | undefined) {
  const asked = new Set<string>();
  const hook = (payload: ToolCallHookPayload): ToolCallDecision | undefined => {
    if (payload.name !== "browser_act" || payload.args.action !== "download_release") return undefined;
    const live = manager();
    if (live === undefined || !live.hasSession(payload.sessionId)) return undefined;
    const downloads = live.listDownloads(payload.sessionId);
    const id = typeof payload.args.downloadId === "string" ? payload.args.downloadId : downloads.at(-1)?.downloadId;
    const item = downloads.find((download) => download.downloadId === id);
    // Unknown or already released: nothing leaves quarantine on this call, and the tool reports why.
    if (item === undefined || item.released) return undefined;
    asked.add(item.downloadId);
    return { ask: downloadReleaseAsk(item) };
  };
  const approveRelease = (meta: DownloadMetadata): boolean => {
    if (!asked.delete(meta.downloadId)) {
      throw new BrowserError(
        "ERR_PRISM_BROWSER_ARTIFACT",
        `download ${meta.downloadId} was not asked about; call download_release again with its downloadId`,
      );
    }
    return true;
  };
  return { hook, approveRelease };
}

function networkPolicyOf(config: ToolsBrowserConfig): BrowserNetworkPolicy {
  const policy: BrowserNetworkPolicy = {
    ...(config.containedProxy !== undefined ? { containedProxyAttestation: config.containedProxy } : {}),
    ...(config.directEgress === true ? { requireContainedProxy: false } : {}),
    ...(config.allowLoopback === true ? { allowLoopback: true } : {}),
    ...(config.allowPrivateHosts === true ? { allowPrivateHosts: true } : {}),
  };
  if (config.allowOrigins !== undefined && config.allowOrigins.length > 0) {
    return { ...policy, validateUrl: originPolicy(config.allowOrigins) };
  }
  return policy;
}

const definition = definePackage<ToolsBrowserConfig>({
  name: "@arnilo/prism-tools/browser",
  version: manifest.version,
  description: "Six exclusive browser tools over Playwright with declared effects, fail-closed egress policy, and artifact quarantine.",
  requires: { api: 2 },
  config: toolsBrowserConfigSchema,
  setup: async (prism) => {
    // Registered first: `requiresTools` hides the skill when playwright-core is missing or the launch fails.
    prism.skills.addDir(fileURLToPath(new URL("../skills", import.meta.url)));
    let chromium: PlaywrightChromium;
    try {
      ({ chromium } = (await import("playwright-core")) as unknown as { chromium: PlaywrightChromium });
    } catch (error) {
      prism.status.note("warn", `browser: playwright-core is not installed (${errorMessage(error)})`);
      return;
    }

    const launchOptions: { headless: boolean; executablePath?: string; channel?: string } = {
      headless: prism.config.headless ?? true,
    };
    if (prism.config.executablePath !== undefined) launchOptions.executablePath = prism.config.executablePath;
    if (prism.config.channel !== undefined) launchOptions.channel = prism.config.channel;

    let browser: PlaywrightBrowser;
    try {
      browser = await chromium.launch(launchOptions);
    } catch (error) {
      prism.status.note("warn", `browser: launch failed (${errorMessage(error)})`);
      return;
    }

    // Every step after the launch runs here: a throw closes the launched browser before it propagates.
    let current = browser;
    let disposed = false;
    let manager: BrowserManager | undefined;
    try {
      if (prism.config.directEgress === true) {
        prism.status.note(
          "warn",
          "browser: directEgress is on; requests leave this host without a proxy, and private addresses reached through DNS are not blocked",
        );
      }
      const uploadRoots = prism.config.uploadRoots;
      const quarantine = prism.config.quarantine;
      const releaseGate = createReleaseGate(() => manager);
      // After a crash the next browser_open relaunches with the same options; the crashed process is closed.
      const relaunch = async (): Promise<PlaywrightBrowser> => {
        void Promise.resolve(current.close?.()).catch(() => undefined);
        const next = await chromium.launch(launchOptions);
        if (disposed) {
          await Promise.resolve(next.close?.()).catch(() => undefined);
          throw new BrowserError("ERR_PRISM_BROWSER_CLOSED", "the browser package was disposed");
        }
        current = next;
        return next;
      };
      const live = createBrowserManager({
        browser,
        relaunch,
        networkPolicy: networkPolicyOf(prism.config),
        cdp: { mode: prism.config.cdp ?? "auto" },
        ...(prism.config.limits !== undefined ? { limits: prism.config.limits } : {}),
        ...(uploadRoots !== undefined && uploadRoots.length > 0 ? { uploads: { roots: uploadRoots } } : {}),
        ...(quarantine !== undefined ? { downloads: { quarantine, approveRelease: releaseGate.approveRelease } } : {}),
      });
      manager = live;
      const tools: readonly ToolDefinition[] = createBrowserTools({ manager: live });
      for (const tool of tools) prism.tools.register(tool);
      // A file leaves quarantine only after the kernel's ask: an approval package, host.ui, or a suspension.
      if (quarantine !== undefined) prism.hooks.on("tool.call", releaseGate.hook, { id: "download-release" });
      // A context lasts for the session: it closes with the session (and after idleSessionTtlMs idle).
      prism.hooks.on("session.closed", (event) => live.closeSession(event.sessionId), { id: "browser-session" });

      prism.onDispose(async () => {
        disposed = true;
        await live.close();
        await current.close?.();
      });
    } catch (error) {
      await manager?.close().catch(() => undefined);
      await Promise.resolve(browser.close?.()).catch(() => undefined);
      throw error;
    }
  },
});

/** The package definition. Pass config through `packageConfig` or use {@link toolsBrowser}. */
export default definition;

/** The package with config baked in, for `packages: [toolsBrowser({ headless })]`. */
export function toolsBrowser(config: ToolsBrowserConfig = {}): PackageInstance {
  return definition(config);
}
