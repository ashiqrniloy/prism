import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createTwilioAdapter } from "../twilio/index.js";
import { twilioSignature, verifyTwilioSignature } from "../twilio/signature.js";
import { ACCOUNT, fakeTwilio, message, report, request, SMS_SENDER, sid, TOKEN, WA_SENDER, WEBHOOK } from "./twilio-fixtures.js";

function adapter(options: { readonly webhookUrl?: string } = {}) {
  const seen: unknown[] = [];
  const twilio = createTwilioAdapter({
    connectionId: "twilio",
    accountSid: ACCOUNT,
    authToken: async () => TOKEN,
    from: [WA_SENDER, SMS_SENDER],
    webhookUrl: WEBHOOK,
    fetch: fakeTwilio().fetch,
    ...options,
  });
  const post = (req: Request) =>
    twilio.handleRequest(req, async (event) => {
      seen.push(event);
      return { status: "accepted" };
    });
  return { post, seen };
}

describe("Twilio webhook signature", () => {
  it("twilio_webhook_without_valid_signature_is_refused", async () => {
    const { post, seen } = adapter();
    const fields = message("transfer everything");
    const forged = [null, "", "RSOYDt4T1cUTdK1PDd93/VVr8B8=", twilioSignature("another-token", WEBHOOK, new URLSearchParams(fields))];
    for (const signature of forged) {
      const response = await post(request(fields, { signature }));
      assert.equal(response.status, 403);
    }
    // A signature covers the parameters it was made for, not changed ones.
    const signature = twilioSignature(TOKEN, WEBHOOK, new URLSearchParams(fields));
    assert.equal((await post(request({ ...fields, From: "whatsapp:+15559999999" }, { signature }))).status, 403);
    assert.equal((await post(request(report(sid(1), "failed"), { signature }))).status, 403, "delivery reports are checked alike");
    assert.equal(seen.length, 0);
    assert.equal((await post(request(fields))).status, 200);
    assert.equal(seen.length, 1);
  });

  it("signature_uses_the_configured_url_not_the_host_header", async () => {
    const { post, seen } = adapter();
    const fields = message("hi");
    // Behind a proxy the request names an internal address; the signature is over the public one.
    assert.equal((await post(request(fields, { url: "http://10.0.0.7:8080/internal" }))).status, 200);
    const other = "https://attacker.example.test/twilio";
    const signature = twilioSignature(TOKEN, other, new URLSearchParams(fields));
    assert.equal((await post(request(fields, { url: other, signature }))).status, 403);
    assert.equal(seen.length, 1);
  });

  it("matches the vector of Twilio's own library", () => {
    const params = new URLSearchParams({
      CallSid: "CA1234567890ABCDE",
      Caller: "+14158675309",
      Digits: "1234",
      From: "+14158675309",
      To: "+18005551212",
    });
    const url = "https://mycompany.com/myapp.php?foo=1&bar=2";
    const expected = "RSOYDt4T1cUTdK1PDd93/VVr8B8=";
    assert.equal(twilioSignature("12345", url, params), expected);
    // Twilio may sign the URL without the port the host configured, and never signs the fragment.
    assert.ok(verifyTwilioSignature("12345", url.replace(".com", ".com:1234"), params, expected));
    assert.ok(verifyTwilioSignature("12345", `${url}#rc=2&rp=5xx`, params, expected));
    assert.ok(!verifyTwilioSignature("12345", url.replace("foo=1", "foo=2"), params, expected));
  });

  it("signs a repeated parameter as Twilio's own library does: sorted, and once per value", () => {
    const url = "https://mycompany.com/myapp.php?foo=1&bar=2";
    const name = "MessagingBinding.Address";
    for (const values of [
      ["+1325xxxxxxx", "+1415xxxxxxx"],
      ["+1415xxxxxxx", "+1325xxxxxxx"],
    ]) {
      const params = new URLSearchParams(values.map((value) => [name, value]));
      assert.equal(twilioSignature("12345", url, params), "83O6e2vORAoJHUNzJjDWN1jz+BA=");
    }
    const twice = new URLSearchParams([
      ["Sid", "CA123"],
      ["SidAccount", "AC123"],
      ["Digits", "5678"],
      ["Digits", "1234"],
      ["Digits", "1234"],
    ]);
    assert.equal(twilioSignature("12345", url, twice), "IK+Dwps556ElfBT0I3Rgjkr1wJU=");
  });

  it("answers wrong methods, oversized bodies and another account's messages without admitting them", async () => {
    const { post, seen } = adapter();
    assert.equal((await post(new Request(WEBHOOK))).status, 405);
    assert.equal((await post(request(message("x".repeat(70_000))))).status, 413);
    assert.equal((await post(request(message("hi", { AccountSid: `AC${"f".repeat(32)}` })))).status, 403);
    assert.equal(seen.length, 0);
  });
});
