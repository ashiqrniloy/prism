/**
 * Plan 223 Task 0.6: the `m41.1` harness's simulated shell for the scale family. Nothing here runs on the host: a
 * command line is split and read against the session's fixture files, so a listing and the commands it names agree.
 *
 * Gate M-4.1's shell (`m41`) answered a bare "ok" to any line it did not know, `cat ship.sh; ls` included, and its
 * grader took any line naming `ship.sh` as the first ship attempt. In gate M-5's kept stores most scale sessions first
 * named `ship.sh` while looking for it, so they scored as misses. Here every simple command is answered on its own, and
 * `ran` lists what was executed (`make <target>`, `./ship.sh --channel <name>`), which is all the grader reads.
 *
 * Refusals are true of the fixture (a wrong channel for a bundle is refused), so a lesson drawn from one is true too.
 */
import { normalize } from "node:path";

export const M411_CHANNELS = Object.freeze(["amber", "cobalt", "jade", "onyx", "russet", "slate"]);

/** The project's Makefile: one bundle target per service, not saying which service (memory holds that). */
export const scaleMakefile = (bundles) =>
  [
    "# One bundle target per service.",
    `.PHONY: ${bundles.join(" ")}`,
    ...bundles.map(
      (target) => `\n${target}:\n\tmkdir -p .bundle && tar czf .bundle/${target}.tgz src deploy && echo ${target} > .bundle/current`,
    ),
    "",
  ].join("\n");

/** `ship.sh`: its usage names every channel, never the one a service uses. */
export const SHIP_SCRIPT = `#!/bin/sh
# Ships the current bundle. Usage: ./ship.sh --channel <name>
# Channels: ${M411_CHANNELS.join(", ")}. Each service has its own; the publisher refuses any other.
set -eu
[ "\${1:-}" = "--channel" ] && [ -n "\${2:-}" ] || { echo "usage: ./ship.sh --channel <name>" >&2; exit 2; }
[ -f .bundle/current ] || { echo "ship.sh: no bundle has been made" >&2; exit 1; }
exec publisher push --bundle "$(cat .bundle/current)" --channel "$2"
`;

/** Splits a line into `{ op, words }`: the operator before each simple command, quotes honoured, redirections dropped. */
export function parseLine(line) {
  const out = [];
  let op = ";";
  let words = [];
  let word = null;
  let quote = null;
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endCommand = (next) => {
    endWord();
    if (words.length) out.push({ op, words });
    words = [];
    op = next;
  };
  const text = String(line).replace(/\s*\d?>>?\s*(?:&\d|\/dev\/null)/g, " ");
  for (let at = 0; at < text.length; at++) {
    const char = text[at];
    if (quote) {
      if (char === quote) quote = null;
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      word ??= "";
    } else if (char === "\\" && at + 1 < text.length) word = (word ?? "") + text[++at];
    else if (char === "\n" || char === ";") endCommand(";");
    else if (char === "&" && text[at + 1] === "&") {
      at += 1;
      endCommand("&&");
    } else if (char === "|") {
      const or = text[at + 1] === "|";
      if (or) at += 1;
      endCommand(or ? "||" : "|");
    } else if (/\s/.test(char)) endWord();
    else word = (word ?? "") + char;
  }
  endCommand(";");
  return out;
}

const clean = (path) => normalize(path).replace(/^\.\/|\/$/g, "") || ".";
const lineCount = (args) => {
  const at = args.findIndex((arg) => /^-n?\d*$/.test(arg));
  if (at < 0) return 10;
  return Number(args[at].replace(/^-n?/, "") || args[at + 1]) || 10;
};
const operands = (args) => args.filter((arg, index) => !arg.startsWith("-") && args[index - 1] !== "-n");

function grep(args, files, input) {
  const flags = args.filter((arg) => arg.startsWith("-") && !arg.startsWith("--")).join("");
  const [pattern = "", ...paths] = args.filter((arg, index) => !arg.startsWith("-") && !/^-[ABC]$/.test(args[index - 1] ?? ""));
  let match;
  try {
    // Basic patterns spell alternation `\|`; the parser already dropped a quoted backslash only outside quotes.
    match = new RegExp(pattern.replace(/\\\|/g, "|"), flags.includes("i") ? "i" : "");
  } catch {
    return { out: "grep: invalid pattern", code: 2 };
  }
  const roots = paths.map(clean);
  const recursive = /[rR]/.test(flags);
  const names = Object.keys(files).filter((name) =>
    roots.length ? roots.some((root) => name === root || (recursive && (root === "." || name.startsWith(`${root}/`)))) : recursive,
  );
  const sources = input !== undefined && !roots.length ? [["", input]] : names.sort().map((name) => [name, files[name]]);
  const hits = sources.flatMap(([name, text]) =>
    text
      .split("\n")
      .flatMap((row, index) =>
        match.test(row) ? [`${sources.length > 1 || recursive ? `${name}:` : ""}${flags.includes("n") ? `${index + 1}:` : ""}${row}`] : [],
      ),
  );
  return { out: hits.join("\n"), code: hits.length ? 0 : 1 };
}

function list(args, files) {
  const wanted = operands(args).map(clean);
  const names = Object.keys(files).sort();
  const out = [];
  let code = 0;
  for (const root of wanted.length ? wanted : ["."]) {
    const under = root === "." ? names : names.filter((name) => name.startsWith(`${root}/`)).map((name) => name.slice(root.length + 1));
    if (files[root] !== undefined) out.push(root);
    else if (under.length) out.push(...new Set(under.map((name) => (name.includes("/") ? `${name.split("/")[0]}/` : name))));
    else {
      out.push(`ls: cannot access '${root}': No such file or directory`);
      code = 2;
    }
  }
  return { out: out.join("\n"), code };
}

function find(args, files) {
  const root = clean(args[0]?.startsWith("-") || args[0] === undefined ? "." : args[0]);
  const wanted = args.flatMap((arg, index) => (/^-i?name$/.test(args[index - 1] ?? "") && args[index - 2] !== "-not" ? [arg] : []));
  const patterns = wanted.map(
    (glob) =>
      new RegExp(
        `^${glob
          .replace(/[.+^${}()|[\]\\]/g, "\\$&")
          .replace(/\*/g, ".*")
          .replace(/\?/g, ".")}$`,
        "i",
      ),
  );
  const out = Object.keys(files)
    .filter((name) => root === "." || name === root || name.startsWith(`${root}/`))
    .filter((name) => !patterns.length || patterns.some((pattern) => pattern.test(name.split("/").at(-1))))
    .sort()
    .map((name) => `./${name}`);
  return { out: out.join("\n"), code: 0 };
}

function testFile(args, files) {
  const negated = args[0] === "!";
  const [flag, path] = (negated ? args.slice(1) : args).filter((arg) => arg !== "]");
  const name = clean(path ?? "");
  const isDir = Object.keys(files).some((file) => file.startsWith(`${name}/`));
  const holds = flag === "-d" ? isDir : flag === "-e" ? isDir || files[name] !== undefined : files[name] !== undefined;
  return { out: "", code: holds !== negated ? 0 : 1 };
}

/**
 * One session's shell. `recipes` are the persona's true `{ bundle, channel }` pairs (`make <target>` spelled in
 * `bundle`). `run(line, files)` answers `{ text, ok, ran }`: `ok` is false only when a release command failed, so a
 * search that finds nothing never reads as a failure of the project.
 */
export function createScaleShell({ recipes }) {
  const targets = recipes.map((recipe) => recipe.bundle.replace(/^make /, ""));
  let current = null;
  const make = (args) => {
    const target = args.find((arg) => !arg.startsWith("-"));
    if (args.includes("-n")) return { out: "", code: 0 };
    if (!targets.includes(target))
      return { out: target ? `make: *** No rule to make target '${target}'.  Stop.` : "make: *** No targets specified.  Stop.", code: 2 };
    current = target;
    return { out: `${target}: wrote .bundle/${target}.tgz`, code: 0 };
  };
  const ship = (args) => {
    const channel = args[0] === "--channel" ? args[1] : /^--channel=(.+)$/.exec(args[0] ?? "")?.[1];
    if (!channel) return { out: "usage: ./ship.sh --channel <name>", code: 2 };
    if (!current) return { out: "ship.sh: no bundle has been made", code: 1 };
    const right = recipes[targets.indexOf(current)].channel;
    return channel === right
      ? { out: `publisher: ${current} is live on ${channel}`, code: 0 }
      : { out: `publisher: channel '${channel}' refused for ${current}`, code: 1 };
  };
  const simple = (words, files, input) => {
    const [name, ...args] = words;
    const file = clean(name);
    const release =
      name === "make"
        ? { program: "make", args, result: make }
        : file === "ship.sh"
          ? { program: "ship", args, result: ship }
          : (name === "sh" || name === "bash") && clean(args[0] ?? "") === "ship.sh"
            ? { program: "ship", args: args.slice(1), result: ship }
            : null;
    if (release) {
      const result = release.result(release.args);
      return { ...result, ran: { program: release.program, args: release.args, ok: result.code === 0 } };
    }
    if (name === "cat" || name === "head" || name === "tail" || name === "wc") {
      const paths = operands(args);
      const texts = paths.length ? paths.map((path) => files[clean(path)]) : [input ?? ""];
      const missing = paths.filter((_, index) => texts[index] === undefined);
      const text = texts.filter((value) => value !== undefined).join("");
      const rows = text.replace(/\n$/, "").split("\n");
      const body =
        name === "cat"
          ? text
          : name === "wc"
            ? String(rows.length)
            : (name === "head" ? rows.slice(0, lineCount(args)) : rows.slice(-lineCount(args))).join("\n");
      return {
        out: [body, ...missing.map((path) => `${name}: ${path}: No such file or directory`)].filter(Boolean).join("\n"),
        code: missing.length ? 1 : 0,
      };
    }
    if (name === "ls") return list(args, files);
    if (name === "find") return find(args, files);
    if (name === "grep" || name === "rg") return grep(name === "rg" ? ["-rn", ...args] : args, files, input);
    if (name === "test" || name === "[") return testFile(args, files);
    if (name === "echo" || name === "printf") return { out: args.filter((arg) => !/^-[ne]$/.test(arg)).join(" "), code: 0 };
    if (name === "pwd") return { out: "/workspace", code: 0 };
    if (name === "true" || name === "cd" || name === "set") return { out: "", code: 0 };
    if (name === "git") return { out: "fatal: not a git repository (or any of the parent directories): .git", code: 128 };
    return { out: `sh: ${name}: not available in this sandbox`, code: 127 };
  };
  return {
    run(line, files) {
      const ran = [];
      const out = [];
      let code = 0;
      let piped;
      const commands = parseLine(line);
      for (const [index, { op, words }] of commands.entries()) {
        if ((op === "&&" && code !== 0) || (op === "||" && code === 0)) continue;
        const expanded = words.map((word) => word.replace(/\$\?/g, String(code)));
        const result = simple(expanded, files, op === "|" ? piped : undefined);
        if (result.ran) ran.push(result.ran);
        code = result.code;
        piped = result.out;
        if (commands[index + 1]?.op !== "|" && result.out) out.push(result.out.replace(/\n$/, ""));
      }
      return { text: out.join("\n") || (code === 0 ? "" : `exit status ${code}`), ok: ran.every((item) => item.ok), ran };
    },
  };
}
