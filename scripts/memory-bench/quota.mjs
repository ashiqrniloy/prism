import { readBoundedResponseText } from "@arnilo/prism/provider-kit";

export const QUOTA_EXIT_CODE = 5;
export const QUOTA_FAILURE = Object.freeze({ name: "QuotaExhausted", message: "Provider usage limit reached" });
const USAGE_LIMIT =
  /GoUsageLimit|(?:HTTP|status|error)\s*[:=]?\s*402\b|usage limit|monthly limit|payment required|credit balance|insufficient (credit|balance|funds|quota)|quota exceeded|exceeded your (current )?quota|add (usage )?credits/i;

export class QuotaExhausted extends Error {
  constructor() {
    super(QUOTA_FAILURE.message);
    this.name = QUOTA_FAILURE.name;
  }
}

export const isQuotaText = (text) => USAGE_LIMIT.test(String(text ?? ""));

export function quotaStopFetch(fetch, quota) {
  return async (input, init) => {
    if (quota.hit) throw new QuotaExhausted();
    const response = await fetch(input, init);
    // Command Code answers "insufficient credits" with a 400 (plan 223 Task 0.6, 2026-12-24).
    if ([400, 402, 403, 429].includes(response.status)) {
      const body = await readBoundedResponseText(response.clone(), { maxResponseBodyBytes: 4096 }).catch(() => "");
      if (response.status === 402 || isQuotaText(body)) {
        quota.hit = true;
        await response.body?.cancel();
        throw new QuotaExhausted();
      }
    }
    return response;
  };
}
