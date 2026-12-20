import { expect, test } from "bun:test";
import type { HostPort } from "@arnilo/prism";
import { type ElicitForm, elicitForm, elicitWith } from "../elicit.js";
import { createHostSessionMap } from "../session-map.js";

test("elicit_form_builds_one_schema_per_kind_and_clips_its_text", () => {
  const clip = (text: string) => text.replace("secret", "[redacted]");
  expect(elicitForm({ kind: "confirm", title: "Run secret?", detail: "now" }, { clip })).toEqual({
    message: "Run [redacted]?\nnow",
    requestedSchema: { type: "object", properties: { approved: { type: "boolean" } }, required: ["approved"] },
  });
  expect(elicitForm({ kind: "select", title: "Pick", options: [{ value: "a" }, { value: "b", label: "B" }] }).requestedSchema).toEqual({
    type: "object",
    properties: { value: { type: "string", enum: ["a", "b"] } },
    required: ["value"],
  });
  expect(elicitForm({ kind: "input", title: "Name" })).toEqual({
    message: "Name",
    requestedSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
  });
});

test("elicit_maps_every_answer_shape", async () => {
  const answer = (response: unknown) => async (_form: ElicitForm) => response as { action: string; content?: unknown };
  expect(await elicitWith({ kind: "confirm", title: "t" }, answer({ action: "accept", content: { approved: true } }))).toEqual({
    status: "answered",
    value: true,
  });
  expect(await elicitWith({ kind: "confirm", title: "t" }, answer({ action: "accept", content: { approved: false } }))).toEqual({
    status: "dismissed",
  });
  expect(await elicitWith({ kind: "input", title: "t" }, answer({ action: "accept", content: { value: "x" } }))).toEqual({
    status: "answered",
    value: "x",
  });
  expect(await elicitWith({ kind: "input", title: "t" }, answer({ action: "accept", content: { value: 1 } }))).toEqual({
    status: "dismissed",
  });
  expect(await elicitWith({ kind: "select", title: "t" }, answer({ action: "decline" }))).toEqual({ status: "dismissed" });
  expect(
    await elicitWith({ kind: "input", title: "t" }, async () => {
      throw new Error("client gone");
    }),
  ).toEqual({ status: "unavailable" });
});

test("host_session_map_binds_only_on_branded_ports", () => {
  const map = createHostSessionMap<string>();
  const port: HostPort = {};
  const other: HostPort = {};
  expect(map.isHost(port)).toBe(false);
  map.brand(port);
  expect(map.isHost(port)).toBe(true);
  expect(map.isHost(undefined)).toBe(false);
  map.bind(port, "s1", "bound");
  map.bind(other, "s1", "ignored");
  expect(map.get(port, "s1")).toBe("bound");
  expect(map.get(other, "s1")).toBeUndefined();
  expect(map.get(port, undefined)).toBeUndefined();
  map.unbind(port, "s1");
  expect(map.get(port, "s1")).toBeUndefined();
});
