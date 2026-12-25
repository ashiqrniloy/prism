// Who sent a mail. `From` is only text the sender typed; what counts is the verdict of the host's own mail server,
// handed over by the host or read from the header that server wrote.

/** One DKIM or SPF result: the outcome and the domain it was checked for. */
export interface EmailAuthenticationResult {
  readonly result: string;
  /** DKIM `d=`, or the domain of the SMTP `MAIL FROM`. */
  readonly domain: string;
}

/** The receiving mail server's verdict on one message. */
export interface EmailAuthentication {
  readonly dmarc?: string;
  readonly dkim?: EmailAuthenticationResult | readonly EmailAuthenticationResult[];
  readonly spf?: EmailAuthenticationResult;
}

/** `"dmarc"`: only a DMARC pass. `"dkim_or_spf_aligned"`: also a DKIM or SPF pass for the domain in `From`. */
export type EmailRequireAuth = "dmarc" | "dkim_or_spf_aligned";

function is(result: unknown, expected: string): boolean {
  return typeof result === "string" && result.toLowerCase() === expected;
}

/**
 * The checked domain is the `From` domain or a parent of it. A pass for a child domain proves nothing about its
 * parent without the public suffix list, so it does not count.
 */
function aligned(entry: EmailAuthenticationResult | undefined, fromDomain: string): boolean {
  if (!is(entry?.result, "pass") || typeof entry?.domain !== "string") return false;
  const domain = entry.domain.toLowerCase();
  return domain.includes(".") && (domain === fromDomain || fromDomain.endsWith(`.${domain}`));
}

/** Whether the verdict proves the `From` domain. Anything missing or unknown is a no. */
export function authenticates(verdict: EmailAuthentication | undefined, fromDomain: string, requireAuth: EmailRequireAuth): boolean {
  if (verdict === undefined || verdict === null) return false;
  if (is(verdict.dmarc, "pass")) return true;
  if (requireAuth !== "dkim_or_spf_aligned" || is(verdict.dmarc, "fail")) return false;
  const dkim = [verdict.dkim ?? []].flat() as readonly EmailAuthenticationResult[];
  return [...dkim, verdict.spf].some((entry) => aligned(entry, fromDomain));
}

/** The header split at `;` into words, without comments; a quoted string is part of its word. */
function statements(value: string): string[][] {
  const out: string[][] = [[]];
  let word = "";
  let depth = 0;
  let quoted = false;
  const end = (): void => {
    if (word.length > 0) out[out.length - 1]?.push(word);
    word = "";
  };
  for (let at = 0; at < value.length; at += 1) {
    const char = value[at] as string;
    if ((quoted || depth > 0) && char === "\\") {
      at += 1;
      if (quoted) word += value[at] ?? "";
    } else if (depth > 0) depth += char === "(" ? 1 : char === ")" ? -1 : 0;
    else if (char === '"') quoted = !quoted;
    else if (quoted) word += char;
    else if (char === "(") depth = 1;
    else if (char === ";") {
      end();
      out.push([]);
    } else if (/\s/.test(char)) end();
    else word += char;
  }
  end();
  return out;
}

function domainOf(value: string | undefined): string {
  return value === undefined ? "" : value.slice(value.lastIndexOf("@") + 1).toLowerCase();
}

/**
 * The verdict in the topmost `Authentication-Results` header that names `authservId` (RFC 8601). Every other one
 * was written by a hop the host does not trust, the sender included, and is ignored.
 */
export function readAuthenticationResults(
  headers: readonly string[],
  authservId: string,
  fromDomain: string,
): EmailAuthentication | undefined {
  for (const header of headers) {
    const [server = [], ...results] = statements(header);
    if (server[0]?.toLowerCase() !== authservId.toLowerCase()) continue;
    if (server.length > 1 && server[1] !== "1") return undefined;
    const dkim: EmailAuthenticationResult[] = [];
    const dmarc: string[] = [];
    let spf: EmailAuthenticationResult | undefined;
    for (const [method = "", ...properties] of results) {
      const [name = "", result = ""] = method.toLowerCase().split("=");
      const property = (key: string) => properties.find((entry) => entry.toLowerCase().startsWith(`${key}=`))?.slice(key.length + 1);
      if (name === "dkim") dkim.push({ result, domain: domainOf(property("header.d") ?? property("header.i")) });
      else if (name === "spf") spf = { result, domain: domainOf(property("smtp.mailfrom")) };
      else if (name === "dmarc") {
        const from = property("header.from");
        // A verdict on another domain than the one read from `From` is no verdict on this sender.
        dmarc.push(from === undefined || domainOf(from) === fromDomain ? result : "fail");
      }
    }
    return {
      ...(dmarc.length === 0 ? {} : { dmarc: dmarc.find((result) => result !== "pass") ?? "pass" }),
      dkim,
      ...(spf === undefined ? {} : { spf }),
    };
  }
  return undefined;
}
