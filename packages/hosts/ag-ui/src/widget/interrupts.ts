import type { Interrupt } from "@ag-ui/core";
import { el } from "./dom.js";

export interface ApprovalAnswer {
  readonly interruptId: string;
  readonly status: "resolved";
  readonly payload: { readonly outcome: "allow_once" | "reject_once" };
}

/** Characters that hide or reorder text; a tool name with one could pass for another tool. */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/**
 * One card per waiting call. A run continues only when every call has an answer, so `onAnswered` gets all of them
 * together. A card offers Allow only when it shows the complete arguments. A call that a package holds gets "Check again"
 * instead, because no answer releases it.
 */
export function renderApprovals(
  doc: Document,
  interrupts: readonly Interrupt[],
  onAnswered: (answers: readonly ApprovalAnswer[]) => void,
): HTMLElement {
  const answers = new Map<string, ApprovalAnswer>();
  const group = el(doc, "div", "approvals", { role: "group", "aria-label": "Approval required" });
  for (const interrupt of interrupts) {
    group.appendChild(
      renderCard(doc, interrupt, (outcome) => {
        if (answers.has(interrupt.id)) return;
        answers.set(interrupt.id, { interruptId: interrupt.id, status: "resolved", payload: { outcome } });
        if (answers.size === interrupts.length) onAnswered([...answers.values()]);
      }),
    );
  }
  if (interrupts.length > 1) group.appendChild(el(doc, "p", "note", {}, "The agent continues when every request has an answer."));
  return group;
}

function renderCard(doc: Document, interrupt: Interrupt, answer: (outcome: "allow_once" | "reject_once") => void): HTMLElement {
  const metadata = (interrupt.metadata ?? {}) as Readonly<Record<string, unknown>>;
  const tool = typeof metadata.toolName === "string" && metadata.toolName.length > 0 ? metadata.toolName : undefined;
  const holders = Array.isArray(metadata.heldBy)
    ? metadata.heldBy.filter((name) => typeof name === "string" && !HIDDEN.test(name))
    : undefined;
  const args = typeof metadata.arguments === "string" ? metadata.arguments : undefined;
  const decidable = metadata.kind === "tool_approval" && tool !== undefined && !HIDDEN.test(tool) && args !== undefined;

  const card = el(doc, "section", "approval");
  const heading = el(doc, "p", "approval-title", {}, holders ? "Waiting: " : "Approval required: ");
  heading.appendChild(el(doc, "code", undefined, {}, tool ?? "a tool action"));
  card.appendChild(heading);
  if (holders) {
    const by = holders.join(", ") || "another package";
    card.appendChild(el(doc, "p", "note", {}, `Held by ${by}. Checking again does not release it.`));
  }
  const reason = interrupt.message ?? interrupt.reason;
  if (reason) card.appendChild(el(doc, "p", "approval-reason", {}, reason));
  if (args !== undefined) card.appendChild(el(doc, "pre", "arguments", { tabindex: "0", "aria-label": "Arguments" }, args));
  if (!decidable) {
    card.appendChild(el(doc, "p", "note", {}, "The full request cannot be shown here, so this chat can only deny it."));
  }

  const controls = el(doc, "div", "controls");
  const choice = (label: string, done: string, name: string, outcome: "allow_once" | "reject_once"): void => {
    const button = el(doc, "button", name, { type: "button" }, label);
    button.addEventListener("click", () => {
      controls.replaceChildren(el(doc, "span", "note", {}, done));
      answer(outcome);
    });
    controls.appendChild(button);
  };
  if (decidable) {
    if (holders) choice("Check again", "Checking again", "check", "allow_once");
    else choice("Allow once", "Allowed", "allow", "allow_once");
  }
  choice("Deny", "Denied", "deny", "reject_once");
  card.appendChild(controls);
  return card;
}
