/** One question a host asks its client through a form: a yes/no confirm, a choice, or free text. */
export interface ElicitRequest {
  readonly kind: "confirm" | "select" | "input";
  readonly title: string;
  readonly detail?: string;
  readonly options?: readonly { readonly value: string; readonly label?: string }[];
}

export type ElicitResult =
  | { readonly status: "answered"; readonly value: boolean | string | readonly string[] }
  | { readonly status: "dismissed" }
  | { readonly status: "unavailable" };

/** The JSON-schema form an {@linkcode ElicitRequest} becomes: one `approved` boolean, or one `value` string. */
export interface ElicitForm {
  /** `title`, then `detail` on a new line when there is one. */
  readonly message: string;
  readonly requestedSchema: {
    readonly type: "object";
    readonly properties: Readonly<Record<string, { readonly type: "boolean" } | { readonly type: "string"; readonly enum?: string[] }>>;
    readonly required: string[];
  };
}

/** The client's answer to an {@linkcode ElicitForm}, as MCP and ACP both shape it. */
export interface ElicitResponse {
  readonly action: string;
  readonly content?: unknown;
}

export interface ElicitOptions {
  /** Applied to the title and the detail before they are sent (redact, then bound). Default: unchanged. */
  readonly clip?: (text: string) => string;
}

/** The form an {@linkcode ElicitRequest} becomes, with `clip` applied to its text. */
export function elicitForm(request: ElicitRequest, options: ElicitOptions = {}): ElicitForm {
  const clip = options.clip ?? ((text: string) => text);
  const title = clip(request.title);
  const detail = request.detail ? clip(request.detail) : "";
  const requestedSchema: ElicitForm["requestedSchema"] =
    request.kind === "confirm"
      ? { type: "object", properties: { approved: { type: "boolean" } }, required: ["approved"] }
      : request.kind === "select"
        ? {
            type: "object",
            properties: { value: { type: "string", enum: (request.options ?? []).map((option) => option.value) } },
            required: ["value"],
          }
        : { type: "object", properties: { value: { type: "string" } }, required: ["value"] };
  return { message: detail ? `${title}\n${detail}` : title, requestedSchema };
}

/**
 * Ask one {@linkcode ElicitRequest} through `send` and map the answer. Anything but `accept` is `dismissed`; a
 * confirm is answered only by `approved: true`; a select or input only by a string `value`; a throwing `send`
 * is `unavailable`. The host supplies `send` (MCP `elicitInput`, ACP `elicitation/create`), so the kit loads no
 * protocol SDK.
 */
export async function elicitWith(
  request: ElicitRequest,
  send: (form: ElicitForm) => Promise<ElicitResponse>,
  options: ElicitOptions = {},
): Promise<ElicitResult> {
  let response: ElicitResponse;
  try {
    response = await send(elicitForm(request, options));
  } catch {
    return { status: "unavailable" };
  }
  if (response.action !== "accept") return { status: "dismissed" };
  const content = response.content;
  if (request.kind === "confirm") {
    const approved = content !== null && typeof content === "object" && "approved" in content && content.approved === true;
    return approved ? { status: "answered", value: true } : { status: "dismissed" };
  }
  const value = content !== null && typeof content === "object" && "value" in content ? content.value : undefined;
  return typeof value === "string" ? { status: "answered", value } : { status: "dismissed" };
}
