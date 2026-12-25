/** The package's egress and vault config, checked once, and the context options it gives each session. */
import type { PackageAPI, ToolExecutionContext } from "@arnilo/prism";
import {
  createEgressPolicy,
  type EgressPolicy,
  type EgressPolicyConfig,
  EgressPolicyError,
  type ProxyConfig,
  parseProxyCredential,
} from "@arnilo/prism/net";
import type { ToolsBrowserConfig } from "./config.js";
import type { BrowserContextOptions, BrowserContextOptionsProvider } from "./context-options.js";
import { BrowserError } from "./errors.js";
import { createHarFile } from "./har.js";
import { isEndpointRef } from "./remote.js";
import { BROWSER_STORAGE_STATE_SERVICE, type BrowserStorageStateService, storageContextOptions } from "./storage-state.js";
import { type BrowserVaultOptions, compileVault } from "./vault.js";

/** Compiles `egress`; without one only the SSRF rules apply. A wrong value fails setup naming its field. */
export function compileBrowserEgress(config: EgressPolicyConfig = {}): EgressPolicy {
  try {
    return createEgressPolicy(config);
  } catch (error) {
    if (error instanceof EgressPolicyError)
      throw new Error(`prism-tools-browser: invalid egress config: ${error.message}`, { cause: error });
    throw error;
  }
}

/** True when the config has a ref to resolve: a vault entry, the credential of a proxy, or a header or the endpoint of `remote`. */
export function needsCredentials({ egress, vault, remote }: ToolsBrowserConfig): boolean {
  const proxies = [egress?.proxies?.default, ...Object.values(egress?.proxies?.byTenant ?? {})];
  if (remote !== undefined && (isEndpointRef(remote.endpoint) || Object.keys(remote.headers ?? {}).length > 0)) return true;
  return (vault?.length ?? 0) > 0 || proxies.some((proxy) => proxy?.auth !== undefined);
}

/** The context options of the package's manager: the proxy of the session's tenant, the host's stored state and a HAR file. */
export function packageContextOptions(prism: PackageAPI<ToolsBrowserConfig>, egress: EgressPolicy): BrowserContextOptionsProvider {
  const har = prism.config.audit?.har;
  return async ({ owner, caller }) => {
    const proxy = egress.proxyFor(owner.ownership);
    // A tenant without a proxy is refused by the manager; its state must not be loaded and no file left behind.
    if (proxy === undefined && egress.hasProxies) return {};
    const storage = prism.services.consume<BrowserStorageStateService>(BROWSER_STORAGE_STATE_SERVICE);
    const { runId: _runId, ...scope } = owner;
    return {
      ...(proxy === undefined ? {} : { proxy: await contextProxy(prism, proxy, caller) }),
      ...(storage === undefined ? {} : await storageContextOptions(storage, scope, (message) => prism.log.warn(message))),
      ...(har === undefined ? {} : { recordHar: await createHarFile(har, owner.sessionId) }),
    };
  };
}

/** The vault of the package's manager; undefined without entries. A wrong entry fails setup, before the browser starts. */
export function packageVault(prism: PackageAPI<ToolsBrowserConfig>): BrowserVaultOptions | undefined {
  const entries = prism.config.vault;
  if (entries === undefined || entries.length === 0) return undefined;
  if (prism.config.audit?.har !== undefined) {
    throw new Error("prism-tools-browser: vault and audit.har exclude each other: a HAR file would hold the filled secrets");
  }
  const refs = new Map(entries.map(({ name, ref }) => [name, ref]));
  const vault: BrowserVaultOptions = {
    entries: entries.map(({ name, origin }) => ({ name, origin })),
    resolve: async ({ name, caller }) => {
      const ref = refs.get(name);
      return ref === undefined ? undefined : (await prism.credentials.resolve(ref, caller))?.value;
    },
  };
  try {
    compileVault(vault);
  } catch (error) {
    throw new Error(`prism-tools-browser: invalid vault config: ${error instanceof Error ? error.message : "unknown error"}`, {
      cause: error,
    });
  }
  return vault;
}

/** Resolved per context and per caller, so a tenant's credential comes from its own scope and a rotated one is picked up. */
async function contextProxy(
  prism: PackageAPI<ToolsBrowserConfig>,
  proxy: ProxyConfig,
  caller: ToolExecutionContext | undefined,
): Promise<BrowserContextOptions["proxy"]> {
  if (proxy.auth === undefined) return { server: proxy.url };
  const secret = await prism.credentials.resolve(proxy.auth, caller);
  if (!secret?.value) {
    throw new BrowserError("ERR_PRISM_BROWSER_NETWORK", "browser egress denied: the proxy credential of this session did not resolve");
  }
  try {
    return { server: proxy.url, ...parseProxyCredential(secret.value) };
  } catch (error) {
    // The kernel's own error names the rule and never the value.
    if (error instanceof EgressPolicyError) throw new BrowserError("ERR_PRISM_BROWSER_NETWORK", `browser egress denied: ${error.message}`);
    throw error;
  }
}
