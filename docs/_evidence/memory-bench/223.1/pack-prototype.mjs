// Prototype behind design-2.md (sizes only): copy to scripts/memory-bench/, then `bun <file> dev|confirm` from the repo root.
import { Database } from "bun:sqlite";
import { readdirSync, copyFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import * as z from "node:zlib";
import { createSqliteMemoryStores } from "@arnilo/prism-memory-system/core/sqlite";
const K = ".cache/memory-bench/223/sleep-long/tree/.cache/memory-bench/223/sleep-long/keep-nem3d/",
  D = ".cache/memory-bench/223.1/diag/";
const fam = { ns: "scale", rf: "recurring", wa: "W", wc: "W" },
  h = (s) =>
    createHash("sha256")
      .update("prism-223.1:" + s)
      .digest("hex");
const pages = (db) => {
  db.exec("VACUUM");
  return db.query("pragma page_count").get().page_count * 4096;
};
const load = async (p, id, tag) => {
  const q = D + tag + id + ".sqlite";
  copyFileSync(p, q);
  const s = await createSqliteMemoryStores({ path: q });
  await s.close();
  const db = new Database(q);
  db.exec("INSERT INTO semantic_memory_fts(semantic_memory_fts) VALUES('optimize')");
  return db;
};
const slim = (rec) => {
  const { id, tenantId, resourceId, threadId, embedding, ...r } = rec;
  if (embedding?.length) r.embedding = embedding;
  const g = r.metadata?.generated,
    f = r.metadata?.fabric;
  if (g && f && JSON.stringify(g.sourceEntryIds) === JSON.stringify(f.sourceEntryIds) && g.sourceEntryIds) {
    const { sourceEntryIds, ...gg } = g;
    r.metadata = { ...r.metadata, generated: gg };
  }
  return r;
};
function layout(db) {
  // for every store
  const rows = db.query("select row_key k,record from semantic_memory").all();
  db.exec(
    "BEGIN;CREATE TABLE ck(tag TEXT PRIMARY KEY,v INTEGER);CREATE TABLE scope(s INTEGER PRIMARY KEY,tenant_id,resource_id,thread_id,UNIQUE(tenant_id,resource_id,thread_id));CREATE TABLE node(n INTEGER PRIMARY KEY,s INTEGER,name TEXT,UNIQUE(s,name));INSERT INTO scope(tenant_id,resource_id,thread_id) SELECT DISTINCT tenant_id,resource_id,thread_id FROM semantic_memory;INSERT INTO node(s,name) SELECT DISTINCT scope.s,a.node FROM semantic_memory_assoc a JOIN scope USING(tenant_id,resource_id,thread_id);CREATE TABLE edge(k INTEGER,n INTEGER,PRIMARY KEY(k,n)) WITHOUT ROWID;INSERT INTO edge SELECT m.row_key,node.n FROM semantic_memory_assoc a JOIN scope USING(tenant_id,resource_id,thread_id) JOIN node ON node.s=scope.s AND node.name=a.node JOIN semantic_memory m ON m.tenant_id=a.tenant_id AND m.resource_id=a.resource_id AND m.thread_id=a.thread_id AND m.id=a.id;CREATE INDEX edge_n ON edge(n);DROP TABLE semantic_memory_assoc;DROP TABLE ck",
  );
  db.exec(
    "DROP TRIGGER semantic_memory_insert;DROP TRIGGER semantic_memory_delete;DROP TRIGGER semantic_memory_update;CREATE VIRTUAL TABLE f2 USING fts5(a,b,c,content='',contentless_delete=1,tokenize='ascii');INSERT INTO f2(rowid,a,b,c) SELECT row_key,lex_text,lex_keys,lex_cues FROM semantic_memory;DROP TABLE semantic_memory_fts;INSERT INTO f2(f2) VALUES('optimize')",
  );
  const u = db.query("update semantic_memory set record=? where row_key=?");
  for (const x of rows) u.run(JSON.stringify(slim(JSON.parse(x.record))), x.k);
  db.exec("COMMIT");
}
function pack(db, kinds, useDict) {
  const rows = db
    .query("select row_key k,resource_id r,record from semantic_memory")
    .all()
    .map((x) => ({ ...x, rec: JSON.parse(x.record) }));
  let n = 0;
  const cold = (x) => {
    const s = x.rec.metadata?.status;
    return kinds === "all" || ["archived", "retired"].includes(s) || ["exchange", "episode"].includes(x.rec.metadata?.fabric?.kind);
  };
  const u = db.query("update semantic_memory set record=?,lex_text=?,lex_keys='',lex_cues='' where row_key=?");
  db.exec("BEGIN");
  const dict = {};
  for (const r of new Set(rows.map((x) => x.r))) {
    const t = rows.filter((x) => x.r === r && cold(x)).map((x) => x.rec.text);
    if (useDict && t.length > 2) {
      dict[r] = Buffer.from(t.slice(-6).join("\n").slice(0, 12000));
      db.query("insert into memory_state values('t',?,'d','dict','1',?)").run(r, z.deflateRawSync(dict[r], { level: 9 }));
    }
  }
  for (const x of rows)
    if (cold(x)) {
      const { text, ...rest } = x.rec;
      u.run(JSON.stringify(rest), z.deflateRawSync(Buffer.from(text), dict[x.r] ? { level: 9, dictionary: dict[x.r] } : { level: 9 }), x.k);
      n++;
    }
  db.exec("COMMIT");
  return n;
}
const HALF = process.argv[2] === "confirm" ? 1 : 0;
const G = {};
await Promise.all(
  ["", "m41/"].flatMap((d) => {
    const ids = readdirSync(K + d + "full")
      .filter((f) => /^(ns|rf|wa|wc)\d+\.sqlite$/.test(f) && existsSync(K + d + "no-sleep/" + f))
      .map((f) => f.slice(0, -7));
    return ["scale", "recurring", "W"].flatMap((F) =>
      ids
        .filter((i) => fam[i.slice(0, 2)] === F)
        .sort((a, c) => (h(a) < h(c) ? -1 : 1))
        .filter((_, i) => i % 2 === HALF)
        .map(async (id) => {
          const g = (G[F] ??= {});
          const add = (k, v) => (g[k] = (g[k] ?? 0) + v);
          const N = await load(K + d + "no-sleep/" + id + ".sqlite", id, "N-");
          add("N8", pages(N));
          layout(N);
          add("NL", pages(N));
          N.close();
          for (const [t, k, dc] of [
            ["ex", 0, false],
            ["exD", 0, true],
            ["allD", "all", true],
          ]) {
            const S = await load(K + d + "full/" + id + ".sqlite", id, "S-" + t);
            if (t === "ex") add("S8", pages(S));
            layout(S);
            if (t === "ex") add("SL", pages(S));
            pack(S, k, dc);
            add(t, pages(S));
            S.close();
          }
        }),
    );
  }),
);
console.log(JSON.stringify(G));
const p = (a, b) => (100 * (a / b - 1)).toFixed(1);
for (const F in G) {
  const g = G[F];
  console.log(
    F,
    "| v8 full vs noSleep",
    p(g.S8, g.N8),
    "| layout saves noSleep",
    p(g.NL, g.N8),
    "full",
    p(g.SL, g.S8),
    "| after layout: full vs noSleep",
    p(g.SL, g.NL),
    "pack",
    p(g.ex, g.NL),
    "pack+dict",
    p(g.exD, g.NL),
    "pack all+dict",
    p(g.allD, g.NL),
    "| pack+dict vs same store",
    p(g.exD, g.SL),
    "| total vs today's v8 full",
    p(g.exD, g.S8),
  );
}
