import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { hasParentSegment, isResourceAllowed, mayExpandAllowed, normalizedUri } from "../resource-uris.js";

describe("MCP resource URI rules", () => {
  it("an_allow_prefix_ends_at_a_segment", () => {
    const docs = { allow: ["file:///docs"] };
    for (const uri of ["file:///docs", "file:///docs/a.md", "file:///docs?x=1", "FILE:///docs/a.md", "file:///docs/%61.md"]) {
      assert.equal(isResourceAllowed(docs, uri), true, uri);
    }
    for (const uri of [
      "file:///docs-old/a.md",
      "file:///docs/../etc/passwd",
      "file:///docs/%2e%2e/etc/passwd",
      "file:///docs/%2E./etc/passwd",
      "https://docs/a",
      "guide",
    ]) {
      assert.equal(isResourceAllowed(docs, uri), false, uri);
    }
    const site = { allow: ["https://a.example"] };
    assert.equal(isResourceAllowed(site, "https://A.example:443/x"), true);
    for (const uri of ["https://a.example.net/x", "https://a.example@evil.example/", "http://a.example/x"]) {
      assert.equal(isResourceAllowed(site, uri), false, uri);
    }
    assert.equal(isResourceAllowed({ allow: [] }, "file:///docs"), false);
    assert.equal(isResourceAllowed({ allow: ["docs:"] }, "docs:guide"), true);
  });

  it("a_deny_prefix_wins_however_the_uri_is_spelled", () => {
    const lists = { allow: ["file:///"], deny: ["file:///hr"] };
    for (const uri of ["file:///hr", "file:///hr/pay.csv", "file:///hr-old", "file:///%68r/x", "file:////hr/x", "file:///a/../hr/x"]) {
      assert.equal(isResourceAllowed(lists, uri), false, uri);
    }
    assert.equal(isResourceAllowed(lists, "file:///docs/hr"), true);
    assert.equal(isResourceAllowed({ deny: ["file:///docs/hr/"] }, "file:///docs/hr%2Fpay.csv"), false);
    assert.equal(isResourceAllowed({ deny: ["https://a.example/"] }, "https://user:pw@a.example/x"), false);
    assert.equal(isResourceAllowed({ deny: ["file:///hr"] }, "not a uri"), false, "a URI that cannot be compared is refused");
    assert.equal(isResourceAllowed({}, "guide"), true, "no lists, no comparison");
  });

  it("a_deny_prefix_covers_escaped_characters_and_other_host_spellings", () => {
    for (const [prefix, uri] of [
      ["https://a.example/users/@admin", "https://a.example/users/%40admin"],
      ["https://a.example/users/%40admin", "https://a.example/users/@admin"],
      ["https://a.example/users/@admin", "https://a.example/users/%2540admin"],
      ["file:///teams/hr:pay", "file:///teams/hr%3Apay"],
      ["file:///R&D", "file:///R%26D/x"],
      ["file:///a(b)+c", "file:///a%28b%29%2Bc/x"],
      ["file:///teams/@hr", "file:///x%2F..%2Fteams%2F%40hr"],
      ["file:///résumés/", "file:///r%C3%A9sum%C3%A9s/a"],
      ["file:///hr", "file:///h%09r/x"],
      ["docs://hr/", "docs://HR/pay"],
      ["docs://HR/", "docs://hr/pay"],
      ["docs://hr/", "docs://h%2552/pay"],
      ["docs:///handbook/hr", "docs:/handbook/hr"],
      ["docs:///handbook/hr", "docs:///handbook\\hr"],
      ["https://hr.example/", "https://hr.example./x"],
      // Only a second parse, after decoding, shows these.
      ["docs://hr/", "docs://hr%3A/pay"],
      ["docs://hr/", "docs://x%40hr/pay"],
      ["file:///teams/hr", "file:///teams/.%09/hr/pay"],
      ["file:///teams/hr", "file:///teams/%252E/hr/pay"],
    ] as const) {
      assert.equal(isResourceAllowed({ deny: [prefix] }, uri), false, `${prefix} ${uri}`);
    }
    assert.equal(
      isResourceAllowed({ deny: ["file:///"] }, `docs:///%${"25".repeat(20)}41`),
      false,
      "one that cannot be decoded is refused",
    );
    for (const [prefix, uri] of [
      ["https://a.example/users/@admin", "https://a.example/users/admin"],
      ["file:///a%20", "file:///abc"],
      ["docs:///", "docs://hr/x"],
      ["docs:x://hr", "docs:x://HR"],
      ["docs://hr/", "docs:hr/x"],
      ["file:///sales", "file:///docs/100%25/%zz"],
      ["docs://hr/", "docs://team/x%40hr/pay"],
      ["docs://hr/", "docs://hr%3A8080/pay"],
    ] as const) {
      assert.equal(isResourceAllowed({ deny: [prefix] }, uri), true, `${prefix} ${uri}`);
    }
  });

  it("an_allow_prefix_does_not_decode", () => {
    assert.equal(isResourceAllowed({ allow: ["docs://hr/"] }, "docs://HR/pay"), true, "a host has no case");
    assert.equal(isResourceAllowed({ allow: ["file:///users/@me/"] }, "file:///users/%40me/a"), false);
    assert.equal(isResourceAllowed({ allow: ["file:///docs/"] }, "file:///docs%2Fa"), false);
  });

  it("finds a parent segment under any encoding", () => {
    for (const uri of [
      "file:///a/../b",
      "file:///a/%2e%2e/b",
      "file:///a/.%2E%2fb",
      "file:///a/%252e%252e%252fb",
      "file:///a/..%5Cb",
      "docs:../b",
      "x://h/?path=../b",
      "file:///a/.\t./b",
      "file:///a/.%09./b",
      `file:///a/%${"25".repeat(20)}2e./b`,
    ]) {
      assert.equal(hasParentSegment(uri), true, uri);
    }
    for (const uri of ["file:///a/b..c", "file:///a/...", "file:///v1..v2", "file:///100%25", "file:///%zz"]) {
      assert.equal(hasParentSegment(uri), false, uri);
    }
  });

  it("lists a template unless its literal start rules it out", () => {
    const lists = { allow: ["file:///docs/"], deny: ["file:///docs/hr"] };
    assert.equal(mayExpandAllowed(lists, "file:///docs/{name}"), true);
    assert.equal(mayExpandAllowed(lists, "file:///{+path}"), true, "it may lead there; the expansion is checked");
    assert.equal(mayExpandAllowed(lists, "https://{host}/x"), true);
    assert.equal(mayExpandAllowed(lists, "file:///etc/{name}"), false);
    assert.equal(mayExpandAllowed(lists, "file:///docs/hr/{name}"), false);
    assert.equal(mayExpandAllowed({ deny: ["file:///users/@"] }, "file:///users/%40{name}"), false);
    assert.equal(mayExpandAllowed({ deny: ["file:///users/@admin"] }, "file:///users/@{name}"), true);
  });

  it("only absolute URIs normalize", () => {
    for (const text of ["docs/", "https://", "", "/etc"]) assert.equal(normalizedUri(text), undefined, text);
    assert.equal(normalizedUri("https://a.example"), "https://a.example/");
  });
});
