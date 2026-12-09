import { createSqlitePersistence } from "../../persistence.js";

// Plan 246 Task 3: one opener of a shared SQLite file. Waits for the shared start time so every
// child opens at once, then prints `ok` or the error message.

const [filename, startAt] = process.argv.slice(-2);
const start = Number(startAt);
while (Date.now() < start) {
  // busy-wait: a timer would let children drift apart
}
try {
  createSqlitePersistence({ filename: filename as string }).close();
  process.stdout.write("ok\n");
} catch (error) {
  process.stdout.write(`${error instanceof Error ? error.message : String(error)}\n`);
}
