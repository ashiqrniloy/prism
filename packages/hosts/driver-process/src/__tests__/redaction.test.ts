import { expect, test } from "bun:test";
import { harness } from "./fixtures/harness.js";

const KEY = "sk-live-0123456789abcdef";

// The vendor reports FOO and a session id that contains FOO's value, then writes the key to stderr in two
// chunks a pause apart (so they arrive as separate reads) and exits before `turnEnd`.
const vendor = `import {createInterface} from 'node:readline';
createInterface({input:process.stdin}).once('line',async()=>{
 console.log(JSON.stringify({kind:'notice',level:'info',code:'foo',message:'foo='+process.env.FOO+' session=s-1-1'}));
 const key=process.env.API_KEY;
 process.stderr.write('auth failed: '+key.slice(0,10));
 await new Promise(r=>setTimeout(r,150));
 process.stderr.write(key.slice(10)+' rejected\\n');
 await new Promise(r=>setTimeout(r,50));
 process.exit(1);
});`;

test("undeclared_env_value_is_not_redacted_and_secret_split_across_stderr_chunks_is_masked", async () => {
  const h = await harness({
    source: vendor,
    adapter: (a) => ({ ...a, configure: () => ({ env: { FOO: "1", API_KEY: KEY }, secretEnv: ["API_KEY"] }) }),
  });
  try {
    const result = await h.session.run("go");
    expect(result.error?.message).toContain("vendor_process_exited");
    // Only the declared key is masked, including where stderr split it.
    expect(result.error?.message).toContain("auth failed: [REDACTED] rejected");
    const events = JSON.stringify(h.events);
    expect(events).toContain("foo=1 session=s-1-1");
    expect(JSON.stringify([result, h.events, h.agent.inspect()])).not.toContain(KEY);
    expect(JSON.stringify([result, h.events])).not.toContain(KEY.slice(10));
  } finally {
    await h.close();
  }
});

test("secret_env_name_not_in_env_fails_launch", async () => {
  let configured = false;
  const h = await harness({
    source: "process.exit(0)",
    adapter: (a) => ({
      ...a,
      configure: () => {
        configured = true;
        return { env: { FOO: "1" }, secretEnv: ["API_KEY"] };
      },
    }),
  });
  try {
    const result = await h.session.run("go");
    expect(configured).toBe(true);
    expect(result.error?.message).toContain("profile_invalid");
    expect(result.error?.message).toContain("API_KEY");
  } finally {
    await h.close();
  }
});
