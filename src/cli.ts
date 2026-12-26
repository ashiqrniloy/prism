#!/usr/bin/env -S bun --no-env-file --config=/dev/null
// Bun reads the current directory's bunfig.toml (a preload runs code) and .env before this file; the flags above stop it.
import process from "node:process";

const argv = process.argv.slice(2);
const io = { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr };
// `relay` stays a separate import so a vendor hook loads the relay module alone.
const code =
  argv[0] === "relay"
    ? await (await import("./cli-relay.js")).runRelay(argv.slice(1), io)
    : await (await import("./cli-manifest.js")).runManifestCommand(argv, io);
process.exitCode = code;
