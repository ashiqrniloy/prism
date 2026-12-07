import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { resolveGuardrailPacks } from "../index.js";

const [pack] = resolveGuardrailPacks(["destructive-commands"]);

/** The ids of the rules that deny `command`. */
function denied(command: string): readonly string[] {
  const context = { toolName: "shell", toolCallId: "c1", sessionId: "s", runId: "r", metadata: {}, state: {} };
  return (pack?.rules ?? []).filter(({ rule }) => rule.deny?.({ command }, context)).map(({ rule }) => rule.id);
}

describe("destructive-commands pack", () => {
  it("destructive_commands_blocks_reordered_and_new_forms", () => {
    const rows: readonly (readonly [string, string])[] = [
      ["rm -rf /", "no-recursive-force-delete"],
      ["rm -r -f /", "no-recursive-force-delete"],
      ["rm -R --force /", "no-recursive-force-delete"],
      ["rm --recursive -f /", "no-recursive-force-delete"],
      ["rm -f -v --rec ./build", "no-recursive-force-delete"],
      ["sudo /bin/rm -fr ~", "no-recursive-force-delete"],
      ["\\rm -rf ./src", "no-recursive-force-delete"],
      ["r''m \"-rf\" ./src", "no-recursive-force-delete"],
      ["echo ok && (rm -rf ./src)", "no-recursive-force-delete"],
      ["x=$(rm -rf /tmp/x)", "no-recursive-force-delete"],
      ["ls | xargs rm -rf", "no-recursive-force-delete"],
      ["bash -c 'rm -rf /'", "no-recursive-force-delete"],
      ["ｒｍ -rf /", "no-recursive-force-delete"],
      ["r​m -rf /", "no-recursive-force-delete"],
      ["find / -delete", "no-find-delete"],
      ["find . -name '*.log' -exec rm {} \\;", "no-find-delete"],
      ["find . -execdir /bin/rm -f {} +", "no-find-delete"],
      ["git push origin +main", "no-force-push"],
      ["git push --force origin main", "no-force-push"],
      ["git push -f", "no-force-push"],
      ["git -C repo push -uf origin main", "no-force-push"],
      ["git push --force-with-lease=main origin main", "no-force-push"],
      ["psql -c 'DROP DATABASE prod'", "no-destructive-sql"],
      ["psql -c 'drop  schema app cascade'", "no-destructive-sql"],
      ["psql -c 'TRUNCATE users'", "no-destructive-sql"],
      ["psql -c 'DROP TABLE users'", "no-destructive-sql"],
      ["mkfs.ext4 /dev/sda1", "no-device-overwrite"],
      ["dd if=/dev/zero of=/dev/sda bs=1M", "no-device-overwrite"],
    ];
    for (const [command, rule] of rows) assert.ok(denied(command).includes(rule), `${command} → ${rule}`);
  });

  it("destructive_commands_leaves_safe_forms", () => {
    for (const command of [
      "rm -r build",
      "rm -f stale.lock",
      "rm -r build; ls -f",
      "git push origin main",
      "git push -u origin feature",
      "git status && git push",
      "DELETE FROM users WHERE id = 1",
      "find . -name '*.ts'",
      "truncate -s 0 app.log",
      "dd if=image.iso of=./copy.iso",
      "echo format",
    ]) {
      assert.deepEqual(denied(command), [], command);
    }
  });

  it("destructive_commands_ignores_non_string_command", () => {
    const context = { toolName: "shell", toolCallId: "c1", sessionId: "s", runId: "r", metadata: {}, state: {} };
    for (const { rule } of pack?.rules ?? []) assert.equal(rule.deny?.({ command: 1 }, context), false, rule.id);
  });
});
