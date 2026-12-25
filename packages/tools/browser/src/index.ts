/**
 * `@arnilo/prism-tools/browser` — the first-party browser automation tools as a package.
 *
 * The default export registers the six exclusive model-facing tools from `createBrowserTools`
 * (`browser_open`, `browser_snapshot`, `browser_act`, `browser_close`, `browser_evaluate`,
 * `browser_observe`), each declaring its `effects` for the host approval hook. `playwright-core`
 * is imported dynamically in `setup` and used to launch the package's browser, or with `remote` to connect to one that
 * already runs; each agent session gets one context, closed on `session.closed`; when it is missing
 * (or the launch or connection fails) the package registers nothing and writes a `warn` status note. The
 * manager and the launched browser, or the connection, are closed in `onDispose`.
 *
 * Egress is fail-closed: without a `containedProxy` attestation or an `egress.proxies` entry for the
 * session's tenant every external request is denied, unless the host opts out with `directEgress: true`
 * (local development; setup writes a `warn` note). `egress` narrows browsing to hosts, origins and
 * address ranges. Blocked schemes, loopback, private, link-local, and ULA destinations are denied inside
 * the manager in every mode, so they hold under any approval mode.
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
 * // Local development: no proxy, narrowed to one host.
 * const dev = await createAgent({ model, packages: [toolsBrowser({ directEgress: true, egress: { allow: ["example.com"] } })] });
 * ```
 */
import { fileURLToPath } from "node:url";
import {
  definePackage,
  type JsonValue,
  type PackageAPI,
  type PackageInstance,
  type ToolCallDecision,
  type ToolCallHookPayload,
  type ToolDefinition,
} from "@arnilo/prism";
import type { EgressPolicy } from "@arnilo/prism/net";
import { errorMessage, ignore } from "@arnilo/prism/util";
import manifest from "../../package.json" with { type: "json" };
import { type ToolsBrowserConfig, toolsBrowserConfigSchema } from "./config.js";
import type { DownloadMetadata } from "./downloads.js";
import type { BrowserEgressEntry } from "./egress-log.js";
import { BrowserError } from "./errors.js";
import { assertHarConfig } from "./har.js";
import { type BrowserManager, createBrowserManager } from "./manager.js";
import type { BrowserNetworkPolicy } from "./network.js";
import { compileBrowserEgress, needsCredentials, packageContextOptions, packageVault } from "./package-context.js";
import { assertRemoteConfig, connectRemoteBrowser, type RemoteChromium } from "./remote.js";
import { createBrowserTools } from "./tools.js";
import type { PlaywrightBrowser } from "./types.js";

// The moved 0.12 surface keeps its names, now behind one entry point.
export * from "./browser.js";
export type {
  ToolsBrowserConfig,
  ToolsBrowserHarConfig,
  ToolsBrowserProxyConfig,
  ToolsBrowserRemoteConfig,
  ToolsBrowserVaultEntry,
} from "./config.js";
export { toolsBrowserConfigSchema } from "./config.js";

/** The subset of `playwright-core` the package uses; kept structural so the peer stays optional. */
interface PlaywrightChromium extends RemoteChromium {
  launch(options: {
    readonly headless?: boolean;
    readonly executablePath?: string;
    readonly channel?: string;
    readonly args?: readonly string[];
  }): Promise<PlaywrightBrowser>;
}

/** Chromium keeps WebRTC off UDP that would not go through the proxy; with a proxy it then has no way out at all. */
const LAUNCH_ARGS = ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"];

/** Starts the package's browser, or connects to the one of `remote`. Used at setup and again after the browser was lost. */
async function acquireBrowser(chromium: PlaywrightChromium, prism: PackageAPI<ToolsBrowserConfig>): Promise<PlaywrightBrowser> {
  const { remote, headless, executablePath, channel } = prism.config;
  if (remote !== undefined) {
    return connectRemoteBrowser(chromium, { ...prism.config, remote }, async (ref) => (await prism.credentials.resolve(ref))?.value);
  }
  return chromium.launch({
    args: LAUNCH_ARGS,
    headless: headless ?? true,
    ...(executablePath !== undefined ? { executablePath } : {}),
    ...(channel !== undefined ? { channel } : {}),
  });
}

const EGRESS_EVENTS: Readonly<Record<BrowserEgressEntry["kind"], string>> = {
  navigation: "browser.navigation",
  download: "browser.download",
  dropped: "browser.egress_dropped",
};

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

function networkPolicyOf(config: ToolsBrowserConfig, egress: EgressPolicy): BrowserNetworkPolicy {
  return {
    egress,
    ...(config.containedProxy !== undefined ? { containedProxyAttestation: config.containedProxy } : {}),
    ...(config.directEgress === true ? { requireContainedProxy: false } : {}),
  };
}

/**
 * One package event per navigation and download. Emitted synchronously from the observers: after the run ends, the
 * ledger takes no more. `turn.completed` follows the model's next answer, so it has what settled since the last call.
 * What settles later than that waits for the session's next run. If the session closes instead, no ledger record can
 * be made, so the entries are also logged.
 */
function registerEgressAudit(prism: PackageAPI<ToolsBrowserConfig>, manager: BrowserManager): void {
  const emit = (sessionId: string | undefined, context: { emit(name: string, data: JsonValue): void }) => {
    if (sessionId === undefined) return [];
    const taken = manager.takeEgress(sessionId);
    for (const { kind, ...entry } of taken) {
      // Strings, numbers, booleans and string lists only; the interfaces have no index signature.
      context.emit(EGRESS_EVENTS[kind], entry as unknown as JsonValue);
    }
    return taken;
  };
  prism.hooks.on("tool.completed", (event, context) => void emit(event.sessionId, context), { id: "egress-audit" });
  prism.hooks.on("turn.completed", (event, context) => void emit(event.sessionId, context), { id: "egress-audit" });
  const onClosed = (sessionId: string, context: { emit(name: string, data: JsonValue): void }) => {
    const late = emit(sessionId, context);
    if (late.length === 0) return;
    prism.log.warn(`browser: ${late.length} audit entries of session ${sessionId} came after its last run and are not in the run ledger`, {
      sessionId,
      entries: late,
    });
  };
  prism.hooks.on("session.closed", (event, context) => onClosed(event.sessionId, context), { id: "egress-audit" });
}

const definition = definePackage<ToolsBrowserConfig>({
  name: "@arnilo/prism-tools/browser",
  version: manifest.version,
  description: "Six exclusive browser tools over Playwright with declared effects, fail-closed egress policy, and artifact quarantine.",
  requires: { api: 2 },
  // Used only to resolve the refs of `vault`, `egress.proxies.*.auth` and `remote`, so a config without one asks for nothing.
  capabilities: ["credentials"],
  capabilitiesFor: (config) => (needsCredentials(config) ? ["credentials"] : []),
  config: toolsBrowserConfigSchema,
  setup: async (prism) => {
    const egress = compileBrowserEgress(prism.config.egress);
    const vault = packageVault(prism);
    assertRemoteConfig(prism.config);
    const har = prism.config.audit?.har;
    if (har !== undefined) assertHarConfig(har);
    // Registered first: `requiresTools` hides the skill when playwright-core is missing or the launch fails.
    prism.skills.addDir(fileURLToPath(new URL("../skills", import.meta.url)));
    let chromium: PlaywrightChromium;
    try {
      ({ chromium } = (await import("playwright-core")) as unknown as { chromium: PlaywrightChromium });
    } catch (error) {
      prism.status.note("warn", `browser: playwright-core is not installed (${errorMessage(error)})`);
      return;
    }

    const isRemote = prism.config.remote !== undefined;
    let browser: PlaywrightBrowser;
    try {
      browser = await acquireBrowser(chromium, prism);
    } catch (error) {
      prism.status.note("warn", isRemote ? `browser: ${errorMessage(error)}` : `browser: launch failed (${errorMessage(error)})`);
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
          "browser: directEgress is on; requests leave this host without a proxy, and private addresses or denied ranges reached through DNS are not blocked",
        );
      }
      if (har !== undefined) {
        prism.status.note(
          "warn",
          "browser: audit.har is on; its files hold cookies, form bodies, URLs and proxy credentials of every session",
        );
      }
      if (isRemote) {
        prism.status.note(
          "warn",
          "browser: remote is on; pages load from the remote browser's network, its operator can read every page, cookie and filled secret, and this package cannot set its WebRTC launch flag",
        );
      }
      const uploadRoots = prism.config.uploadRoots;
      const quarantine = prism.config.quarantine;
      const releaseGate = createReleaseGate(() => manager);
      // After a crash or a lost connection the next browser_open starts or connects once more, with the same config.
      const relaunch = async (): Promise<PlaywrightBrowser> => {
        void Promise.resolve(current.close?.()).catch(ignore("the crashed browser process may already be gone"));
        const next = await acquireBrowser(chromium, prism);
        if (disposed) {
          await Promise.resolve(next.close?.()).catch(
            ignore("closing a browser launched after dispose is best effort; the disposed error is thrown"),
          );
          throw new BrowserError("ERR_PRISM_BROWSER_CLOSED", "the browser package was disposed");
        }
        current = next;
        return next;
      };
      const live = createBrowserManager({
        browser,
        relaunch,
        networkPolicy: networkPolicyOf(prism.config, egress),
        contextOptions: packageContextOptions(prism, egress),
        ...(vault !== undefined ? { vault } : {}),
        cdp: { mode: prism.config.cdp ?? "auto" },
        ...(prism.config.screenshot !== undefined ? { screenshot: prism.config.screenshot } : {}),
        ...(prism.config.limits !== undefined ? { limits: prism.config.limits } : {}),
        ...(uploadRoots !== undefined && uploadRoots.length > 0 ? { uploads: { roots: uploadRoots } } : {}),
        ...(quarantine !== undefined ? { downloads: { quarantine, approveRelease: releaseGate.approveRelease } } : {}),
      });
      manager = live;
      const tools: readonly ToolDefinition[] = createBrowserTools({ manager: live, keepEgress: true });
      for (const tool of tools) prism.tools.register(tool);
      // A file leaves quarantine only after the kernel's ask: an approval package, host.ui, or a suspension.
      if (quarantine !== undefined) prism.hooks.on("tool.call", releaseGate.hook, { id: "download-release" });
      registerEgressAudit(prism, live);
      // A context lasts for the session: it closes with the session (and after idleSessionTtlMs idle).
      prism.hooks.on("session.closed", (event) => live.closeSession(event.sessionId), { id: "browser-session" });

      prism.onDispose(async () => {
        disposed = true;
        await live.close();
        await current.close?.();
      });
    } catch (error) {
      await manager?.close().catch(ignore("setup failure cleanup: closing the manager is best effort; the setup error is rethrown"));
      await Promise.resolve(browser.close?.()).catch(
        ignore("setup failure cleanup: closing the browser is best effort; the setup error is rethrown"),
      );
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
