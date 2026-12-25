import { test } from "bun:test";
import assert from "node:assert/strict";
import { extractOutline, hasOutline, MAX_OUTLINE_NAME_CHARS } from "../outline.js";

const outline = (path: string, text: string) => extractOutline(path, text).map((entry) => `${entry.kind} ${entry.name} :${entry.line}`);

test("typescript_outline_lists_exports_with_lines", () => {
  const text = [
    'import { x } from "./x.js";', // 1
    "export async function load() {", // 2
    "  function inner() {}",
    "}",
    "export default class Store extends Base {", // 5
    "}",
    "export abstract class Shape {}", // 7
    "export interface Options { a: 1 }", // 8
    'export type Kind = "a" | "b";', // 9
    "export const enum Level { Low }", // 10
    "declare const VERSION: string;", // 11
    'export const type = "module";', // 12
    "let counter = 0;", // 13
    "var legacy;", // 14
    "export declare namespace Api {}", // 15
    "function* ids() {}", // 16
    "function *more() {}", // 17
    "enum Color { Red }", // 18
    "module.exports = {};",
    "type = 3;",
    'export type { A } from "./a.js";',
    "export const { a, b } = x;",
    "default: break;",
    "constructor() {}",
    "\tclass Indented {}",
  ].join("\r\n");
  assert.deepEqual(outline("src/a.ts", text), [
    "function load :2",
    "class Store :5",
    "class Shape :7",
    "interface Options :8",
    "type Kind :9",
    "enum Level :10",
    "const VERSION :11",
    "const type :12",
    "let counter :13",
    "var legacy :14",
    "namespace Api :15",
    "function ids :16",
    "function more :17",
    "enum Color :18",
  ]);
});

test("an unnamed default export is listed as default", () => {
  for (const [text, expected] of [
    ["export default {", "export default :1"],
    ["export default async () => 1;", "export default :1"],
    ["export default defineConfig({", "export default :1"],
    ["export default function (a) {", "function default :1"],
    ["export default class extends Base {", "class default :1"],
    ["\uFEFFexport default async function run() {", "function run :1"],
  ] as const) {
    assert.deepEqual(outline("a.mjs", text), [expected], text);
  }
});

test("python_go_rust_java_outlines", () => {
  const table: readonly (readonly [string, readonly string[], readonly string[]])[] = [
    [
      "a.py",
      [
        "import os",
        "@cached",
        "def load(x):",
        "    def inner(): pass",
        "async def fetch():",
        "class Store(Base):",
        "definitely = 1",
        "LIMIT = 3",
      ],
      ["function load :3", "function fetch :5", "class Store :6"],
    ],
    [
      "a.go",
      [
        "package main",
        "func (s *Store) Load(id int) error {",
        "func Map[T any](x T) {",
        "type Store struct {",
        "\ttype inner int",
        "const Max = 3",
        "var ErrGone = 1",
        "const (",
        "func (s Pair[K, V]) Swap() {",
      ],
      ["function Load :2", "function Map :3", "type Store :4", "const Max :6", "var ErrGone :7", "function Swap :9"],
    ],
    [
      "a.rs",
      [
        "use std::fmt;",
        "pub(crate) async fn load() {}",
        'pub unsafe extern "C" fn raw() {}',
        "pub const fn size() -> usize { 1 }",
        "pub struct Store<T> {",
        "enum Kind {",
        "pub trait Reader {",
        "impl<T: Into<Vec<u8>>, F: Fn() -> T> fmt::Display for store::Store<T, F> where T: Copy {",
        "impl Store<u8> {",
        "impl<'a> Reader for &'a mut Kind {",
        "static mut COUNT: u8 = 0;",
        "const MAX: u8 = 1;",
        "mod tests {",
        "type Alias = u8;",
        "extern crate alloc;",
      ],
      [
        "function load :2",
        "function raw :3",
        "function size :4",
        "struct Store :5",
        "enum Kind :6",
        "trait Reader :7",
        "impl Store :8",
        "impl Store :9",
        "impl Kind :10",
        "static COUNT :11",
        "const MAX :12",
        "mod tests :13",
        "type Alias :14",
      ],
    ],
    [
      "A.java",
      [
        "package a;",
        "@Entity",
        "public final class Store {",
        "    private class Inner {}",
        "}",
        "interface Reader {}",
        "public enum Kind { A }",
        "record Pair(int a, int b) {}",
        "public @interface Marker {}",
        "@interface Bare {}",
        "public non-sealed class Open {}",
      ],
      [
        "class Store :3",
        "interface Reader :6",
        "enum Kind :7",
        "record Pair :8",
        "interface Marker :9",
        "interface Bare :10",
        "class Open :11",
      ],
    ],
  ];
  for (const [path, lines, expected] of table) assert.deepEqual(outline(path, lines.join("\n")), expected, path);
});

test("text inside comments and multi-line strings is not reported", () => {
  const table: readonly (readonly [string, string, readonly string[]])[] = [
    // biome-ignore lint/suspicious/noTemplateCurlyInString: TypeScript source under test, not a template
    ["a.ts", "/*\nclass No {}\n*/\nconst t = `\nclass No {}\n${`x`}\nfunction no() {}\n`;\nclass Yes {}", ["const t :4", "class Yes :9"]],
    // Quotes and backticks in a regular expression or a line comment open nothing.
    [
      "a.ts",
      "const r = /[`'\"/]/g; // it's `\nclass Yes {}\nx = a / b; y = '`';\nclass Also {}",
      ["const r :1", "class Yes :2", "class Also :4"],
    ],
    ["a.tsx", "const a = <p>Don't</p>;\nclass Yes {}", ["const a :1", "class Yes :2"]],
    [
      "a.py",
      "def a():\n    \"\"\"doc\nclass No:\n    \"\"\"\n    s = r'''\ndef no(): \\'''\n'''\nclass Yes: # it's\nclass Also:",
      ["function a :1", "class Yes :8", "class Also :9"],
    ],
    ["a.go", "var s = `\nfunc No() {}\n\\`\nvar q = '\"'\nfunc Yes() {}", ["var s :1", "var q :4", "function Yes :5"]],
    [
      "a.rs",
      "/* /* */\nfn no() {}\n*/\nconst S: &str = \"\nfn no() {}\n\\\"\";\nconst R: &str = r#\"\nfn no() \"{}\n\"#;\nfn yes<'a>(c: &'a str) { let q = '\"'; let e = '\\''; }\nfn also() {}",
      ["const S :4", "const R :7", "function yes :10", "function also :11"],
    ],
    ["A.java", 'class A {\nString s = """\nclass No {}\n""";\nchar c = \'"\';\n}\nclass Yes {}', ["class A :1", "class Yes :7"]],
  ];
  for (const [path, text, expected] of table) assert.deepEqual(outline(path, text), expected, text);
});

test("an unknown extension has no outline, and a long name is cut", () => {
  assert.equal(hasOutline("a/b.TS"), true);
  assert.equal(hasOutline("README.md"), false);
  assert.deepEqual(extractOutline("README.md", "class A {}"), []);
  assert.equal(extractOutline("a.ts", `class ${"A".repeat(5_000)} {}`)[0]?.name.length, MAX_OUTLINE_NAME_CHARS);
});

test("outline_scan_is_linear", () => {
  const size = 256 * 1024;
  const time = (path: string, text: string) => {
    let best = Number.POSITIVE_INFINITY;
    // The best of several runs: a loaded machine slows one run, not all of them.
    for (let run = 0; run < 5; run++) {
      const start = performance.now();
      extractOutline(path, text);
      best = Math.min(best, performance.now() - start);
    }
    return best;
  };
  const exports = time("a.ts", "export ".repeat(size / 7));
  assert.ok(exports < 50, `export line took ${exports} ms`);
  // One line of each token whose scan could restart from the same place for every occurrence.
  for (const [path, unit] of [
    ["a.ts", '"" '],
    ["a.ts", "=/["],
    ["a.ts", "`` "],
    ["a.ts", "/**/"],
    ["a.ts", "/*"],
    ["a.py", "''' "],
    ["a.go", "func ("],
    ["a.rs", "pub("],
    ["a.rs", "impl<"],
    ["a.rs", 'r#" '],
    ["a.rs", "'a "],
    ["a.rs", "/*"],
    ["a.rs", 'extern "'],
  ] as const) {
    const took = time(path, unit.repeat(size / unit.length));
    assert.ok(took < 200, `${path} ${JSON.stringify(unit)} took ${took} ms`);
  }
});
