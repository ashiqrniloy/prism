import { existsSync, writeFileSync } from "node:fs";
import { ledgerDecision } from "../../../../store-codecs/src/__tests__/policy-ledger-cases.js";
import { createSqlitePersistence } from "../../persistence.js";

// Plan 272 Task 4: one process that appends 50 decisions to a shared SQLite ledger beside the process named `other`.

const [filename, label, other] = process.argv.slice(-3) as [string, string, string];
const persistence = createSqlitePersistence({ filename });
// The first append loads the policy engine; do that before both processes start together.
await persistence.policyDecisions.append(ledgerDecision(`warm-${label}`, `warm-${label}`));
writeFileSync(`${filename}.${label}`, "");
while (!existsSync(`${filename}.${other}`)) Bun.sleepSync(1);
for (let i = 0; i < 50; i++) {
  await persistence.policyDecisions.append(ledgerDecision("acme", `${label}-${i}`));
  await Bun.sleep(1);
}
persistence.close();
