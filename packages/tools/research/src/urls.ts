const MAX_URL_LENGTH = 2048;

/** Drop userinfo and named query parameters. Non-http(s) or over-long URLs are not stored. */
export function redactUrl(raw: string, redactQuery: readonly string[]): string | undefined {
  const stored = stripUrl(raw, redactQuery);
  return stored === undefined || stored.length > MAX_URL_LENGTH ? undefined : stored;
}

/** `raw` without userinfo, fragment and the named query parameters (case-insensitive); undefined unless it is http(s). */
export function stripUrl(raw: string, redactQuery: readonly string[]): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  url.username = "";
  url.password = "";
  const drop = new Set(redactQuery.map((name) => name.toLowerCase()));
  for (const key of [...url.searchParams.keys()]) {
    if (drop.has(key.toLowerCase())) url.searchParams.delete(key);
  }
  url.hash = "";
  return url.toString();
}
