/**
 * The salience signals the worker replay's STM scorer reads (finding D of plan 218.4 Task 1): which STM records carry an
 * error, a user correction, an approval denial or a failed verification. A frozen copy of the product's
 * `session/salience.ts`, deleted with working memory by plan 218.4 Task 3 (its only product reader was WM). The scorer's
 * "pattern reading" is these English patterns, so the copy keeps the replay's numbers comparable to the gate record.
 */

/** A user turn that says the previous answer or action was wrong. */
const CORRECTION = /\b(?:no,|that'?s (?:wrong|not right|incorrect)|actually\b|not what I|you should have|I said|wrong (?:file|one|value))/i;
/** An outcome whose check did not pass. */
const FAILED_VERIFICATION = /\b(?:fail(?:s|ed|ing|ure)?|did not pass|not pass(?:ed)?|regress(?:ed|ion)?|broken|not verified)\b/i;

/** Signals per record id (`error`, `correction`, `denial`, `failed_verification`); a record without any is absent. */
export function salienceSignals(records, entries) {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const signals = new Map();
  for (const record of records) {
    const found = new Set();
    if (record.kind === "error") found.add("error");
    if (
      record.status === "failed" ||
      (record.kind === "outcome" && record.status === undefined && FAILED_VERIFICATION.test(record.description))
    )
      found.add("failed_verification");
    if (record.corrects === true) found.add("correction");
    for (const id of record.sourceEntryIds) {
      const message = byId.get(id)?.message;
      if (!message) continue;
      if (message.role === "user" && record.corrects === undefined && CORRECTION.test(messageText(message.content)))
        found.add("correction");
      if (message.role === "tool" && JSON.stringify(message.content).includes('"hook_denied"')) found.add("denial");
    }
    if (found.size) signals.set(record.id, [...found]);
  }
  return signals;
}

function messageText(content) {
  return content
    .map((block) => (typeof block === "object" && block !== null && typeof block.text === "string" ? block.text : ""))
    .join("\n");
}
