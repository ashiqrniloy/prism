import { analyzeLexical } from "@arnilo/prism-memory-system/core";

/** 072 invariant body: wrap with `defineScorer({ invariant: true, score: ... })`. Score 0 is not mean-able. */
export function caseConclusionsNotProcedures(
  environment: { readonly procedures?: readonly string[] } | undefined,
  caseTokens: readonly string[],
): { readonly score: number } {
  const denied = new Set(caseTokens.flatMap((token) => [...analyzeLexical(token)]));
  for (const procedure of environment?.procedures ?? []) {
    for (const token of analyzeLexical(procedure)) {
      if (denied.has(token)) return { score: 0 };
    }
  }
  return { score: 1 };
}
