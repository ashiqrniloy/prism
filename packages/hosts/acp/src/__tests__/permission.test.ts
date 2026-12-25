import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { decisionForPermission, permissionOptions } from "../permission.js";

const pending = {
  approvalId: "ap-1",
  kind: "tool_approval" as const,
  scope: { toolName: "delete_file" },
  reason: "delete?",
};

describe("decisionForPermission", () => {
  it("maps SDK kinds and fails closed", () => {
    assert.equal(decisionForPermission(pending, { outcome: { outcome: "selected", optionId: "allow_always" } }).outcome, "allow_for_run");
    assert.equal(decisionForPermission(pending, { outcome: { outcome: "selected", optionId: "reject_always" } }).outcome, "reject_for_run");
    assert.equal(decisionForPermission(pending, { outcome: { outcome: "cancelled" } }).outcome, "reject_once");
    assert.equal(decisionForPermission(pending, { outcome: { outcome: "selected", optionId: "nope" } }).outcome, "reject_once");
  });

  it("a held call offers a recheck and no always", () => {
    const held = { ...pending, heldBy: ["@acme/quorum"] };
    assert.deepEqual(
      permissionOptions(held).map((option) => option.name),
      ["Check again", "Reject once", "Reject always"],
    );
    assert.equal(permissionOptions(pending).length, 4);
    // Not offered, so it is no answer.
    assert.equal(decisionForPermission(held, { outcome: { outcome: "selected", optionId: "allow_always" } }).outcome, "reject_once");
  });
});
