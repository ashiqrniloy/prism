import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { assertSsrfAllowedUrl, MediaContentError } from "../content.js";
import {
  createEgressPolicy,
  type EgressPolicyConfig,
  EgressPolicyError,
  egressPolicyConfigSchema,
  parseProxyCredential,
  resolvePinnedAddress,
  resolvePinnedProxy,
} from "../net/index.js";
import { configAuthorityKeys, validateJsonSchema } from "../packages/schema.js";

const allows = (config: EgressPolicyConfig, url: string): boolean => createEgressPolicy(config).check(url).allowed;

function assertDecisions(config: EgressPolicyConfig, permitted: readonly string[], refused: readonly string[]): void {
  for (const url of permitted) assert.equal(allows(config, url), true, `${url} should be allowed`);
  for (const url of refused) assert.equal(allows(config, url), false, `${url} should be refused`);
}

function resolveUnder(config: EgressPolicyConfig, address: string, host = "api.example.com") {
  const policy = createEgressPolicy(config);
  const family = address.includes(":") ? 6 : 4;
  return resolvePinnedAddress(
    new URL(`https://${host}/`),
    async () => [{ address, family }],
    undefined,
    policy.allowLoopback,
    policy.ssrf(),
  );
}

const ssrfDenied = (error: unknown): boolean => error instanceof MediaContentError && error.code === "ssrf_denied";

describe("egress policy: check", () => {
  it("egress_check_matches_patterns_and_origins", () => {
    assertDecisions(
      { allow: ["Example.com", "*.corp.example", "https://api.vendor.example:8443"] },
      [
        "https://example.com/a",
        "http://EXAMPLE.com.:8080/a",
        "https://a.corp.example/",
        "https://a.b.corp.example/",
        "https://api.vendor.example:8443/x",
      ],
      [
        "https://sub.example.com/",
        "https://notexample.com/",
        "https://corp.example/",
        "https://evilcorp.example/",
        "https://api.vendor.example/",
        "http://api.vendor.example:8443/",
        "https://other.example/",
      ],
    );
  });

  it("an_origin_entry_matches_its_default_port", () => {
    assertDecisions({ allow: ["https://a.example:443"] }, ["https://a.example/", "https://a.example:443/"], ["http://a.example/"]);
  });

  it("idn_and_ipv6_hosts_are_normalized", () => {
    assertDecisions(
      { allow: ["bücher.example", "[2606:4700::1111]"] },
      ["https://xn--bcher-kva.example/", "https://[2606:4700:0::1111]/"],
      [],
    );
  });

  it("websocket_urls_match_their_http_origin", () => {
    assertDecisions(
      { allow: ["https://app.example", "http://plain.example"] },
      ["wss://app.example/socket", "ws://plain.example/socket"],
      ["ws://app.example/socket", "wss://plain.example/socket", "wss://other.example/"],
    );
  });

  it("block_beats_allow", () => {
    assertDecisions({ allow: ["*.example.com"], block: ["ads.example.com"] }, ["https://a.example.com/"], ["https://ads.example.com/"]);
  });

  it("an_empty_allow_list_permits_nothing_and_an_absent_one_does_not_restrict", () => {
    assert.equal(allows({ allow: [] }, "https://example.com/"), false);
    assert.equal(createEgressPolicy({ allow: [] }).restricted, true);
    assert.equal(allows({}, "https://example.com/"), true);
    assert.equal(createEgressPolicy({ block: ["a.example"] }).restricted, false);
  });

  it("only_web_schemes_without_credentials_are_considered", () => {
    assertDecisions(
      {},
      [],
      [
        "file:///etc/passwd",
        "data:text/html,x",
        "ftp://example.com/",
        "javascript:alert(1)",
        "not a url",
        "/relative",
        "https://u:p@example.com/",
      ],
    );
  });

  it("the_ssrf_rules_hold_without_any_configuration", () => {
    assertDecisions(
      {},
      [],
      [
        "http://127.0.0.1/",
        "http://localhost/",
        "http://10.0.0.5/",
        "http://169.254.169.254/",
        "http://metadata.google.internal/",
        "http://[::ffff:10.0.0.5]/",
        "http://printer.local/",
      ],
    );
  });

  it("a_host_with_an_empty_label_is_refused", async () => {
    // A resolver drops dots at the end, so these spell a blocked host.
    const hosts = [
      "evil.com..",
      "evil.com...",
      "evil.com\u3002\u3002",
      "a.bad.org..",
      "metadata.google.internal..",
      "localhost..",
      "a..b.com",
    ];
    for (const host of [...hosts, ".evil.com"]) {
      const url = `https://${host}/`;
      for (const config of [{ block: ["evil.com", "*.bad.org"] }, { allow: ["evil.com", "*.bad.org", "*.com"] }, { allowPrivate: true }])
        assert.equal(allows(config, url), false, `${url} should be refused`);
      assert.throws(() => assertSsrfAllowedUrl(url), ssrfDenied, url);
      assert.throws(() => assertSsrfAllowedUrl(url, { denyPrivateHosts: false }), ssrfDenied, url);
      await assert.rejects(resolveUnder({}, "93.184.216.34", host), ssrfDenied, url);
    }
    assertDecisions({ block: ["evil.com"] }, ["https://example.com./"], ["https://evil.com./"]);
  });

  it("naming_a_private_host_in_allow_does_not_open_it", () => {
    assertDecisions({ allow: ["10.0.0.5", "localhost"] }, [], ["http://10.0.0.5/", "http://localhost/"]);
    assertDecisions({ allow: ["10.0.0.5"], allowCidrs: ["10.0.0.0/8"] }, ["http://10.0.0.5/"], ["http://10.0.0.6/"]);
  });

  it("allow_loopback_is_its_own_switch", () => {
    const loopback = ["http://127.0.0.1:8080/", "http://127.9.9.9/", "http://[::1]/", "http://localhost./", "ws://app.localhost/"];
    assertDecisions({ allowLoopback: true }, loopback, ["http://10.0.0.5/", "http://[::ffff:127.0.0.1]/", "http://0.0.0.0/"]);
    assertDecisions({ allowPrivate: true }, [], [...loopback, "http://[::ffff:127.0.0.1]/", "http://0.0.0.0/"]);
    assertDecisions({ allowCidrs: ["127.0.0.0/8"] }, [], ["http://127.0.0.1/"]);
    assertDecisions({ allowLoopback: true, denyCidrs: ["127.0.0.2/32"] }, ["http://127.0.0.1/"], ["http://127.0.0.2/"]);
  });

  it("allow_private_opens_private_networks_but_not_metadata", () => {
    const metadata = [
      "http://169.254.169.254/latest",
      "http://[::ffff:169.254.169.254]/",
      "http://[64:ff9b::169.254.169.254]/",
      "http://[fe80::1]/",
      "http://[fd00:ec2::254]/",
      "http://100.100.100.200/",
      "http://metadata.google.internal/",
      "http://metadata/",
    ];
    assertDecisions(
      { allowPrivate: true },
      ["http://10.0.0.5/", "http://192.168.1.1/", "http://printer.local/", "http://[fd12::1]/"],
      metadata,
    );
    // A broad range says nothing about the metadata service.
    assertDecisions({ allowPrivate: true, allowCidrs: ["0.0.0.0/0", "::/0"] }, ["http://10.0.0.5/"], metadata);
  });

  it("metadata_opens_only_through_an_explicit_allowed_range", () => {
    const only = { allowCidrs: ["169.254.169.254/32"] };
    for (const config of [only, { ...only, allowPrivate: true }]) {
      assertDecisions(config, ["http://169.254.169.254/"], ["http://169.254.169.253/", "http://169.254.169.255/", "http://169.254.0.1/"]);
    }
    assertDecisions({ allowCidrs: ["fe80::/64"] }, ["http://[fe80::1]/"], ["http://[fe80:0:0:1::1]/", "http://[febf::1]/"]);
    assertDecisions({ ...only, denyCidrs: ["169.254.0.0/16"] }, [], ["http://169.254.169.254/"]);
  });

  it("a_refusal_names_the_host_and_not_the_configured_lists", () => {
    const decision = createEgressPolicy({ allow: ["secret-project.corp.example"], denyCidrs: ["93.184.216.0/24"] }).check(
      "https://evil.example/x?token=t",
    );
    assert.deepEqual(decision, { allowed: false, reason: "host evil.example is not in the allow list" });
    const denied = createEgressPolicy({ denyCidrs: ["93.184.216.0/24"] }).check("https://93.184.216.34/");
    assert.deepEqual(denied, { allowed: false, reason: "host 93.184.216.34 is in a denied range" });
  });
});

describe("egress policy: resolved addresses", () => {
  it("denied_ranges_apply_to_what_a_name_resolves_to", async () => {
    const config: EgressPolicyConfig = { allow: ["api.example.com"], denyCidrs: ["93.184.216.0/24"] };
    assert.equal(createEgressPolicy(config).check("https://api.example.com/").allowed, true);
    await assert.rejects(resolveUnder(config, "93.184.216.34"), ssrfDenied);
    await assert.rejects(resolveUnder(config, "::ffff:93.184.216.34"), ssrfDenied);
    assert.equal((await resolveUnder(config, "93.184.217.34")).address, "93.184.217.34");
  });

  it("allow_private_does_not_let_a_name_resolve_to_loopback_or_metadata", async () => {
    const config: EgressPolicyConfig = { allowPrivate: true };
    assert.equal((await resolveUnder(config, "10.0.0.5")).address, "10.0.0.5");
    for (const address of ["127.0.0.1", "::1", "0.0.0.0", "::ffff:127.0.0.1", "169.254.169.254", "fd00:ec2::254"])
      await assert.rejects(resolveUnder(config, address), ssrfDenied, address);
  });

  it("allow_loopback_confines_a_loopback_name_to_loopback", async () => {
    assert.equal((await resolveUnder({ allowLoopback: true }, "127.0.0.1", "localhost")).address, "127.0.0.1");
    await assert.rejects(resolveUnder({ allowLoopback: true }, "10.0.0.5", "localhost"), ssrfDenied);
    await assert.rejects(resolveUnder({ allowLoopback: true }, "127.0.0.1"), ssrfDenied);
  });

  it("ssrf_is_one_frozen_object_that_later_config_changes_do_not_reach", () => {
    const denyCidrs = ["93.184.216.0/24"];
    const policy = createEgressPolicy({ denyCidrs });
    denyCidrs.length = 0;
    assert.equal(policy.ssrf(), policy.ssrf());
    assert.ok(Object.isFrozen(policy.ssrf()) && Object.isFrozen(policy.ssrf().deniedCidrs));
    assert.throws(() => assertSsrfAllowedUrl("https://93.184.216.34/", policy.ssrf()), ssrfDenied);
  });
});

describe("egress policy: configuration", () => {
  it("invalid_egress_config_names_the_field", () => {
    const cases: readonly (readonly [unknown, string])[] = [
      [{ allow: ["ok.example", "a.*.example"] }, "egress.allow[1]"],
      [{ allow: [""] }, "egress.allow[0]"],
      [{ allow: ["*."] }, "egress.allow[0]"],
      [{ block: ["evil.com.."] }, "egress.block[0]"],
      [{ block: ["*..evil.com"] }, "egress.block[0]"],
      [{ block: ["https://evil.com../"] }, "egress.block[0]"],
      [{ allow: ["example.com:443"] }, "egress.allow[0]"],
      [{ allow: ["example.com/path"] }, "egress.allow[0]"],
      [{ allow: ["ftp://example.com"] }, "egress.allow[0]"],
      [{ allow: ["https://example.com/path"] }, "egress.allow[0]"],
      [{ allow: ["https://*.example.com"] }, "egress.allow[0]"],
      [{ allow: "example.com" }, "egress.allow"],
      [{ block: [7] }, "egress.block[0]"],
      [{ allowCidrs: ["10.0.0.0"] }, "egress.allowCidrs[0]"],
      [{ allowCidrs: ["10.0.0.0/"] }, "egress.allowCidrs[0]"],
      [{ denyCidrs: ["10.0.0.0/8", "10.0.0.0/33"] }, "egress.denyCidrs[1]"],
      [{ denyCidrs: ["fe80::1%eth0/64"] }, "egress.denyCidrs[0]"],
      [{ allowLoopback: "yes" }, "egress.allowLoopback"],
      [{ allowPrivate: 1 }, "egress.allowPrivate"],
      [{ denyCidr: [] }, "egress.denyCidr"],
      [{ proxies: { default: { url: "socks5://p:1" } } }, "egress.proxies.default.url"],
      [{ proxies: { default: { url: "http://p:1/path" } } }, "egress.proxies.default.url"],
      [{ proxies: { default: {} } }, "egress.proxies.default.url"],
      [{ proxies: { byTenant: { acme: { url: "http://p:1", auth: "user:pw" } } } }, 'egress.proxies.byTenant["acme"].auth'],
      [{ proxies: { tenants: {} } }, "egress.proxies.tenants"],
      [null, "egress"],
    ];
    for (const [config, field] of cases) {
      assert.throws(
        () => createEgressPolicy(config as EgressPolicyConfig),
        (error: unknown) => {
          assert.ok(error instanceof EgressPolicyError, `${field}: ${String(error)}`);
          assert.equal(error.code, "ERR_PRISM_EGRESS_CONFIG");
          assert.equal(error.field, field);
          assert.ok(error.message.startsWith(`${field} `));
          return true;
        },
      );
    }
  });

  it("a_config_error_never_repeats_a_secret", () => {
    for (const proxy of [{ url: "http://user:hunter2@proxy:3128" }, { url: "http://proxy:3128", auth: "user:hunter2" }]) {
      assert.throws(
        () => createEgressPolicy({ proxies: { default: proxy } }),
        (error: unknown) => error instanceof EgressPolicyError && !error.message.includes("hunter2"),
      );
    }
  });

  it("the_schema_accepts_the_config_and_rejects_literal_secrets_and_unknown_keys", () => {
    const schema = {
      type: "object" as const,
      properties: { egress: { ...egressPolicyConfigSchema, "x-prism-authority": true, examples: [{}] } },
    };
    assert.deepEqual(configAuthorityKeys(schema), ["egress"]);
    const good = {
      allow: ["*.corp.example"],
      block: [],
      allowCidrs: ["10.0.0.0/8"],
      denyCidrs: [],
      allowLoopback: false,
      allowPrivate: false,
      proxies: { default: { url: "http://p:3128" }, byTenant: { acme: { url: "https://q", auth: "keyring:acme-proxy" } } },
    } satisfies EgressPolicyConfig;
    assert.deepEqual(validateJsonSchema(schema, { egress: good }), { ok: true, value: { egress: good }, errors: [] });
    assert.deepEqual(validateJsonSchema(schema, {}).value, {});
    for (const [egress, rule] of [
      [{ proxies: { byTenant: { acme: { url: "http://p", auth: "user:pw" } } } }, "secret"],
      [{ proxies: { default: { url: "http://p", auth: "user:pw" } } }, "secret"],
      [{ domains: {} }, "unknown_key"],
    ] as const) {
      assert.equal(validateJsonSchema(schema, { egress }).errors[0]?.rule, rule);
    }
  });
});

describe("egress policy: proxies", () => {
  it("tenant_proxy_is_selected_by_ownership", () => {
    const policy = createEgressPolicy({
      proxies: { default: { url: "http://shared:3128" }, byTenant: { acme: { url: "http://acme:3128", auth: "keyring:acme" } } },
    });
    assert.equal(policy.hasProxies, true);
    assert.deepEqual(policy.proxyFor({ tenantId: "acme", userId: "u" }), { url: "http://acme:3128", auth: "keyring:acme" });
    for (const ownership of [
      undefined,
      {},
      { userId: "acme" },
      { tenantId: "globex" },
      { tenantId: "constructor" },
      { tenantId: "__proto__" },
    ])
      assert.equal(policy.proxyFor(ownership)?.url, "http://shared:3128");
  });

  it("a_tenant_without_a_proxy_and_without_a_default_gets_none", () => {
    const policy = createEgressPolicy({ proxies: { byTenant: { acme: { url: "http://acme:3128" } } } });
    assert.equal(policy.hasProxies, true);
    assert.equal(policy.proxyFor({ tenantId: "constructor" }), undefined);
    assert.equal(createEgressPolicy({}).hasProxies, false);
    assert.equal(createEgressPolicy({ proxies: {} }).proxyFor({ tenantId: "acme" }), undefined);
  });

  it("the_proxy_address_may_be_private_but_not_metadata", async () => {
    const at = (address: string) =>
      resolvePinnedProxy(
        { url: "http://egress.corp:3128" },
        { resolver: async () => [{ address, family: address.includes(":") ? 6 : 4 }] },
      );
    assert.deepEqual(await at("10.1.2.3"), { url: new URL("http://egress.corp:3128"), address: { address: "10.1.2.3", family: 4 } });
    assert.equal((await resolvePinnedProxy({ url: "http://127.0.0.1:3128" })).address.address, "127.0.0.1");
    for (const address of ["169.254.169.254", "::ffff:169.254.169.254", "fe80::1"]) await assert.rejects(at(address), ssrfDenied, address);
  });

  it("the_credential_is_split_at_the_first_colon_and_sent_as_basic", async () => {
    assert.deepEqual(parseProxyCredential("user:pa:ss"), { username: "user", password: "pa:ss" });
    const proxy = { url: "http://127.0.0.1:3128", auth: "env:PROXY" };
    const pinned = await resolvePinnedProxy(proxy, { credential: "üser:pa:ss" });
    assert.equal(pinned.authorization, `Basic ${Buffer.from("üser:pa:ss").toString("base64")}`);
    for (const credential of [undefined, "hunter2", ":hunter2", "user:hunter2\r\nX: y"]) {
      await assert.rejects(
        resolvePinnedProxy(proxy, { ...(credential === undefined ? {} : { credential }) }),
        (error: unknown) => error instanceof EgressPolicyError && !error.message.includes("hunter2"),
      );
    }
  });
});
