import { test } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

/**
 * Plan 265 Task 9 live leg (`work/gws-argv-live`): does `gws` (clap) read `--name=value` as one
 * option whose value starts with "-"? Until this passes against a test account, the gws builder
 * keeps `--name value` tokens and refuses model values that start with "-".
 *
 * Gated behind PRISM_LIVE_GWS=1 with PRISM_LIVE_GWS_BIN (the gws binary, already signed in to a
 * throwaway test account) and PRISM_LIVE_GWS_TO (a mailbox of that account). Sends one message.
 */
const enabled = process.env.PRISM_LIVE_GWS === "1";
const bin = process.env.PRISM_LIVE_GWS_BIN;
const to = process.env.PRISM_LIVE_GWS_TO;

test.skipIf(!enabled)("live: gws gmail +send accepts --name=value with a dash-leading value", () => {
  assert.ok(bin && to, "PRISM_LIVE_GWS_BIN and PRISM_LIVE_GWS_TO are required when PRISM_LIVE_GWS=1");
  const subject = `-x prism-265-task9 ${Date.now()}`;
  const result = spawnSync(bin, ["gmail", "+send", `--to=${to}`, `--subject=${subject}`, "--body=- item one"], {
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(result.status, 0, `gws exited ${result.status}: ${result.stderr.slice(0, 500)}`);
});
