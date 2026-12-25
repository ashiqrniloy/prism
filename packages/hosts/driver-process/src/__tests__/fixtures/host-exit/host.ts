// A host process for host-exit.test.ts and startup-sweep.test.ts: starts a run whose vendor (and a child of it) stays alive, writes the
// vendor's pids to argv[3] once it is ready, then either exits normally (`exit`) or waits to be signalled (`wait`).
// With argv[4], a git worktree, the run also writes an overlay there; `<argv[3]>.home` names the profile home.
import { readFileSync, writeFileSync } from "node:fs";
import { harness } from "../harness.js";

const [mode, out, worktree] = process.argv.slice(2);
const vendor = `import {spawn} from 'node:child_process';import {writeFileSync} from 'node:fs';
const sleeper=spawn('sleep',['600'],{stdio:'ignore'});
writeFileSync(process.argv[2],process.pid+' '+sleeper.pid);
console.log(JSON.stringify({kind:'notice',level:'info',code:'ready',message:'go'}));
setInterval(()=>{},30000);`;
let ready: () => void = () => undefined;
const started = new Promise<void>((resolve) => {
  ready = resolve;
});
const h = await harness({
  config: { graceMs: 5000, ...(worktree ? { cwd: worktree } : {}) },
  source: vendor,
  adapter: (base) => ({
    ...base,
    configure(_spec, ctx) {
      writeFileSync(`${out}.home`, ctx.home);
      return {
        args: [`${out}.vendor`],
        ...(worktree ? { overlays: [{ path: ".vendor/config.json", content: "{}" }] } : {}),
      };
    },
    decode(frame) {
      const decoded = base.decode(frame);
      if (decoded.activity.some((a) => a.kind === "notice" && a.code === "ready")) ready();
      return decoded;
    },
  }),
});
void h.session.run("go");
await started;
writeFileSync(out as string, readFileSync(`${out}.vendor`, "utf8"));
if (mode === "exit") process.exit(0);
setInterval(() => undefined, 30000);
