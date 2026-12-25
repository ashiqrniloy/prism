import { createJsonlWriter, UsageError } from "@arnilo/prism-hosts/cli";
import type { HostIO } from "../src/cli/agents.js";
import { formatUsage, parseArgs } from "../src/cli/args.js";

// stdout waits on `drain` when the pipe is full; the process ends by exit code, so nothing queued is lost.
const io: HostIO = {
  out: createJsonlWriter(process.stdout),
  writeError(text) {
    process.stderr.write(text.endsWith("\n") ? text : `${text}\n`);
  },
};

let code = 2;
try {
  const args = parseArgs(process.argv.slice(2));
  if (args.command === "run") code = await (await import("../src/cli/run.js")).runCommand(args, io);
  else if (args.command === "resume") code = await (await import("../src/cli/resume.js")).resumeCommand(args, io);
  else if (args.command === "recover") code = await (await import("../src/cli/recover.js")).recoverCommand(args, io);
  else if (args.command === "schedule") code = await (await import("../src/cli/schedule.js")).scheduleCommand(args, io);
  else if (args.command === "serve") code = await (await import("../src/cli/serve.js")).serveCommand(args, io);
  else if (args.command === "sessions") code = await (await import("../src/cli/sessions.js")).sessionsCommand(args, io);
  else if (args.command === "pending") code = await (await import("../src/cli/pending.js")).pendingCommand(args, io);
  else code = await (await import("../src/cli/acp.js")).acpCommand(args, io);
} catch (error) {
  if (!(error instanceof UsageError)) throw error;
  io.writeError(formatUsage());
  code = 2;
}
process.exitCode = code;
