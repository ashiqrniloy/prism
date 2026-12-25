import { describe, expect, it } from "bun:test";
import { isPlainAddress, parseMailboxes } from "../addresses.js";
import { encodeHeaderText } from "../mime.js";

const addresses = (header: string) => parseMailboxes(header).map(({ address }) => address);

describe("parseMailboxes", () => {
  it("does not split names, comments or angle brackets at a comma", () => {
    expect(addresses('"Doe, Jo" <jo@x.example>, Ann (a, b (c)) <ann@x.example>, bob@x.example (Bob, B)')).toEqual([
      "jo@x.example",
      "ann@x.example",
      "bob@x.example",
    ]);
    expect(addresses('"Quote \\" , <eve@evil.example>" <jo@x.example>')).toEqual(["jo@x.example"]);
    expect(parseMailboxes('"Doe, Jo" <jo@x.example>')[0]?.text).toBe('"Doe, Jo" <jo@x.example>');
  });

  it("reads the members of a group and gives no address for what it cannot read", () => {
    expect(addresses("Team: a@x.example, b@x.example;")).toEqual(["a@x.example", "b@x.example"]);
    expect(addresses("undisclosed-recipients:;")).toEqual([]);
    expect(addresses("Ann, <a@x.example> <b@x.example>, a@b@c")).toEqual([undefined, undefined, undefined]);
    expect(addresses('"odd local"@x.example')).toEqual([undefined]);
    expect(addresses("")).toEqual([]);
  });

  it("stays linear on unclosed and nested input", () => {
    const start = performance.now();
    for (const bad of ["(".repeat(200_000), '"'.repeat(200_001), "<".repeat(200_000), "a,".repeat(100_000)]) parseMailboxes(bad);
    expect(performance.now() - start).toBeLessThan(5_000);
  });
});

describe("isPlainAddress", () => {
  it("accepts one bare address only", () => {
    for (const ok of ["a@x.example", "a.b+c@x.example", "a'b@x.example"]) expect(isPlainAddress(ok)).toBe(true);
    for (const bad of ["@meusername", "a", "a@", "a@b,c@d", "a b@c", "a@b\n", "<a@b>", `${"a".repeat(65)}@b`]) {
      expect(isPlainAddress(bad)).toBe(false);
    }
  });
});

describe("encodeHeaderText", () => {
  it("leaves ASCII alone and never splits a character", () => {
    expect(encodeHeaderText("Re: Q4")).toBe("Re: Q4");
    const text = "😀".repeat(40);
    const words = encodeHeaderText(text).split("\r\n ");
    expect(words.every((word) => word.length <= 75)).toBe(true);
    const decoded = words.map((word) => Buffer.from(word.slice("=?UTF-8?B?".length, -2), "base64").toString("utf8"));
    expect(decoded.join("")).toBe(text);
    expect(decoded.some((part) => part.includes("�"))).toBe(false);
  });
});
