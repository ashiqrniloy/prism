import { expect, test } from "bun:test";
import { quotaStopFetch } from "./quota.mjs";

const reply = (status, message) => async () => new Response(JSON.stringify({ error: { message } }), { status });

test("quota_stop_reads_command_codes_400_for_spent_credits", async () => {
  const quota = {};
  const spent = quotaStopFetch(reply(400, "You have insufficient credits to make this request. Please purchase more credits."), quota);
  await expect(spent("https://x.test")).rejects.toThrow("usage limit");
  expect(quota.hit).toBe(true);
  // An ordinary bad request is the caller's error, and its body stays readable.
  const other = {};
  const response = await quotaStopFetch(reply(400, "unknown parameter"), other)("https://x.test");
  expect(other.hit).toBeUndefined();
  expect(await response.text()).toContain("unknown parameter");
});
