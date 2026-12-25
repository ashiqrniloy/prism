/** JUnit XML reports, read with the optional `fast-xml-parser` peer. */
import { ignore } from "@arnilo/prism/util";
import type { ParsedReport } from "./index.js";

type XmlParser = Pick<typeof import("fast-xml-parser"), "XMLParser" | "XMLValidator">;

/** The optional peer, or `undefined` when it is not installed. */
export async function loadXmlParser(): Promise<XmlParser | undefined> {
  try {
    return await import("fast-xml-parser");
  } catch (error) {
    ignore("the peer is optional; the caller names it as unavailable")(error);
    return undefined;
  }
}

/** A `preserveOrder` node: one tag key holding its children, and `:@` holding its attributes. */
type XmlNode = Readonly<Record<string, unknown>>;

const PREDEFINED: Readonly<Record<string, string>> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

/** The five predefined entities and character references, in one pass, so `&amp;lt;` stays `&lt;`. A DTD's own entities stay as written. */
function decode(text: string): string {
  return text.replace(/&(?:#(\d{1,7})|#x([\da-fA-F]{1,6})|(lt|gt|amp|quot|apos));/g, (raw, dec?: string, hex?: string, name?: string) => {
    if (name !== undefined) return PREDEFINED[name] as string;
    const code = dec !== undefined ? Number.parseInt(dec, 10) : Number.parseInt(hex as string, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : raw;
  });
}

const tagOf = (node: XmlNode): string => Object.keys(node).find((key) => key !== ":@") ?? "";
const childrenOf = (node: XmlNode): readonly XmlNode[] => {
  const children = node[tagOf(node)];
  return Array.isArray(children) ? children : [];
};

function attribute(node: XmlNode, name: string): string | undefined {
  const value = (node[":@"] as Readonly<Record<string, unknown>> | undefined)?.[name];
  return typeof value === "string" && value !== "" ? decode(value) : undefined;
}

/** Character data in document order; CDATA is literal. */
function textOf(node: XmlNode): string {
  return childrenOf(node)
    .map((child) => {
      if (typeof child["#text"] === "string") return decode(child["#text"]);
      return tagOf(child) === "#cdata"
        ? childrenOf(child)
            .map((part) => String(part["#text"] ?? ""))
            .join("")
        : "";
    })
    .join("");
}

const isFailure = (node: XmlNode): boolean => tagOf(node) === "failure" || tagOf(node) === "error";
const messageOf = (node: XmlNode): string => attribute(node, "message") ?? textOf(node);

function lineOf(node: XmlNode): number | undefined {
  const value = attribute(node, "line");
  return value !== undefined && /^\d{1,9}$/.test(value) ? Number(value) : undefined;
}

/** Throws when the text is not well-formed XML with a JUnit root. */
export function parseJunit(text: string, { XMLParser, XMLValidator }: XmlParser): ParsedReport {
  // The parser accepts unclosed tags, which is what a runner killed mid-write leaves behind.
  if (XMLValidator.validate(text) !== true) throw new Error("not well-formed XML");
  const nodes = new XMLParser({
    // Document order keeps every element an array and CDATA apart from escaped text.
    preserveOrder: true,
    cdataPropName: "#cdata",
    ignoreAttributes: false,
    attributeNamePrefix: "",
    processEntities: false,
    parseTagValue: false,
    parseAttributeValue: false,
    trimValues: false,
  }).parse(text) as readonly XmlNode[];
  const roots = nodes.filter((node) => tagOf(node) === "testsuites" || tagOf(node) === "testsuite");
  if (roots.length === 0) throw new Error("no testsuites or testsuite root");

  const report: ParsedReport = { passed: 0, failed: 0, skipped: 0, failures: [] };
  const fail = (node: XmlNode, failed: readonly XmlNode[], suite: string | undefined, suiteFile: string | undefined, test: string) => {
    const file = attribute(node, "file") ?? failed.map((item) => attribute(item, "file")).find((item) => item !== undefined) ?? suiteFile;
    const line = lineOf(node) ?? failed.map(lineOf).find((item) => item !== undefined);
    report.failed += 1;
    report.failures.push({
      ...(suite !== undefined ? { suite } : {}),
      test,
      ...(file !== undefined ? { file } : {}),
      ...(line !== undefined ? { line } : {}),
      message: failed.map(messageOf).join("\n"),
    });
  };

  // Depth is bounded by the parser's own `maxNestedTags`.
  const visit = (parent: XmlNode, path: readonly [name: string, depth: number], parentFile: string | undefined): void => {
    for (const node of childrenOf(parent)) {
      const tag = tagOf(node);
      if (tag === "testsuite") {
        suite(node, path, parentFile);
      } else if (tag === "testcase") {
        const failed = childrenOf(node).filter(isFailure);
        if (failed.length === 0) {
          if (childrenOf(node).some((child) => tagOf(child) === "skipped")) report.skipped += 1;
          else report.passed += 1;
          continue;
        }
        const test = attribute(node, "name") ?? "";
        const className = attribute(node, "classname");
        // Nested suites name the test's place best. One flat suite is often only the runner ("pytest"), so the class wins there.
        const useClass = path[1] < 2 && className !== undefined && className !== test;
        fail(node, failed, useClass ? className : path[0] || undefined, parentFile, test);
      } else if (isFailure(node)) {
        fail(parent, [node], undefined, parentFile, path[0] || "test suite failed");
      }
    }
  };
  const suite = (node: XmlNode, [path, depth]: readonly [string, number], parentFile: string | undefined): void => {
    const file = attribute(node, "file") ?? parentFile;
    const name = attribute(node, "name");
    // A suite that stands for its file repeats what `file` says. The cut keeps a huge name from being copied into every failure.
    const own = name === undefined || name === file ? undefined : name.slice(0, 1024);
    visit(node, own === undefined ? [path, depth] : [`${path === "" ? "" : `${path} > `}${own}`.slice(0, 1024), depth + 1], file);
  };
  for (const root of roots) {
    if (tagOf(root) === "testsuite") suite(root, ["", 0], undefined);
    else visit(root, ["", 0], undefined);
  }
  return report;
}
