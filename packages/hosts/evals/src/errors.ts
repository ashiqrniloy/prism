/**
 * Base error of the evals library. `code` is stable; the message is not. Codes thrown without a subclass
 * include ERR_PRISM_EVAL_RESUME_MISMATCH (checkpoints or a stored report of another dataset, scorer set,
 * trial plan or manifest), ERR_PRISM_EVAL_BASELINE (unreadable or mismatched baseline file), ERR_PRISM_EVAL_REVIEW
 * (review queue input or a repeated label) and ERR_PRISM_EVAL_ONLINE_EXPERIMENT (arm assignment or
 * analysis input). Messages name ids and fields, never message text or secrets.
 */
export class EvalError extends Error {
  readonly code: string;

  constructor(message: string, code = "ERR_PRISM_EVAL", options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = "EvalError";
    this.code = code;
  }
}

export class EvalScoreError extends EvalError {
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, "ERR_PRISM_EVAL_SCORE", options);
    this.name = "EvalScoreError";
  }
}

/** An invalid dataset. `ERR_PRISM_EVAL_SPLIT_LEAK` names two near-duplicate items in different splits. */
export class EvalDatasetError extends EvalError {
  constructor(
    message: string,
    options?: { readonly cause?: unknown; readonly code?: "ERR_PRISM_EVAL_HELDOUT" | "ERR_PRISM_EVAL_SPLIT_LEAK" },
  ) {
    super(message, options?.code ?? "ERR_PRISM_EVAL_DATASET", options);
    this.name = "EvalDatasetError";
  }
}
