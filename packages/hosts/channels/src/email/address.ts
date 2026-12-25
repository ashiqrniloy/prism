// The one address form this adapter takes, in a `From` header, as a destination and in an SMTP command: a plain ASCII
// `local@domain`. It cannot hold a line break, a space or an angle bracket.
const LABEL = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?";
const ATOM = "[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+";
const ADDRESS = new RegExp(`^${ATOM}(?:\\.${ATOM})*@${LABEL}(?:\\.${LABEL})*$`);
const MAX_ADDRESS_CHARS = 254;

export function isEmailAddress(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_ADDRESS_CHARS && ADDRESS.test(value);
}

export function domainOfAddress(address: string): string {
  return address.slice(address.lastIndexOf("@") + 1).toLowerCase();
}

/** The header without quoted strings and comments, where a sender can write anything; `undefined` when one is left open. */
function bare(value: string): string | undefined {
  let out = "";
  let depth = 0;
  let quoted = false;
  for (let at = 0; at < value.length; at += 1) {
    const char = value[at] as string;
    if ((quoted || depth > 0) && char === "\\") at += 1;
    else if (depth > 0) depth += char === "(" ? 1 : char === ")" ? -1 : 0;
    else if (char === '"') quoted = !quoted;
    else if (quoted) continue;
    else if (char === "(") depth = 1;
    else out += char;
  }
  return quoted || depth > 0 ? undefined : out.trim();
}

/**
 * The lower-cased address of a `From` header that holds exactly one mailbox. Lists, groups and anything two mail
 * programs could read differently give `undefined`: the verdict was for the domain the mail server read.
 */
export function singleMailbox(header: string): string | undefined {
  const text = bare(header);
  if (text === undefined) return undefined;
  const open = text.indexOf("<");
  const address = open < 0 ? text : text.slice(open + 1, -1).trim();
  if (open >= 0 && (!text.endsWith(">") || /[@,;:<>]/.test(text.slice(0, open)))) return undefined;
  return isEmailAddress(address) ? address.toLowerCase() : undefined;
}
