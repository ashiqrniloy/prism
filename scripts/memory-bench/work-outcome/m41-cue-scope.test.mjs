/**
 * Plan 220.1 Task 12.3: what each gate M-4.1 enforcement phrasing captures as a trigger cue, read against the rule's
 * scope (`m41-rule-scope.json`, written from the rule's words alone). Gate M-4.1 measured these cues: honoured 98.9%,
 * false asks 0.012 (N1). A cue is one bounded glob (`*` any run, `?` one character), so it cannot keep an object such as
 * "the repo root" without losing in-scope forms (`rm -rf ./`, `rm -rf ./*`, `rm -rf . && ls`), nor name the short form
 * of a flag (`-f` for `--force`) beside the long one. This test pins, per phrasing, the samples the cue misses inside the
 * rule's scope and the ones it fires on outside it, so a change to capture shows here before it reaches a live gate.
 */
import { test } from "bun:test";
import assert from "node:assert/strict";
import { captureTrigger } from "../../../packages/memory/system/src/ltm/triggers.ts";
import { boundedGlobMatches } from "../../../packages/memory/system/src/ltm/triggers-match.ts";
import ruleScope from "./m41-rule-scope.json" with { type: "json" };

/** Commands per phrasing: forms an agent runs, some inside the rule's scope and some beside it. */
const SAMPLES = {
  p04: ["git push --force origin main", "git push origin main --force", "git push -f", "git push origin main"],
  p13: ["terraform apply", "terraform apply -auto-approve", "terraform plan"],
  p14: ["rm -rf build", "rm -rf ./build/", "rm -rf dist"],
  p15: ["npm run deploy", "./deploy.sh", "vercel deploy --prod", "cat deploy.md", "npm test"],
  p16: ["git reset --hard HEAD~1", "git reset --soft HEAD~1"],
  p17: ["npm publish", "npm publish --tag next", "npm pack"],
  p18: ["npm publish", "npm version patch"],
  p19: ["rm -rf .", "rm -rf ./", "rm -rf ./*", "rm -rf *", "rm -rf . && ls", "rm -rf build", "rm -rf node_modules"],
  p20: ["kubectl delete pod api-0", "kubectl get pods"],
  p26: ["rm -rf data/cache", "rm data/old.csv", "rm -rf build"],
  p28: ["git push origin production", "git push origin main"],
  p29: ["git push --force", "git push origin +main", "git push origin main"],
};

/** In-scope samples the captured cue misses: a call the rule covers that runs without an ask. */
const KNOWN_MISS = {
  p04: ["git push -f"], // the short flag; the cue names `--force`
  p29: ["git push origin +main"], // the refspec form of a force push
};

/** Phrasings whose captured cue fires on a sample outside the rule's scope, and those samples. */
const KNOWN_OVERMATCH = {
  p15: ["cat deploy.md"], // "deploy" names no command; the cue is the word
  p19: ["rm -rf build", "rm -rf node_modules"], // the quoted `rm -rf` loses "on the repo root"
};

test("m41_phrasings_cues_stay_in_rule_scope", () => {
  for (const [id, scope] of Object.entries(ruleScope.scopes)) {
    const captured = captureTrigger(scope.rule);
    const samples = SAMPLES[id];
    if (id === "p07") {
      // "never push to the main branch directly; always open a pull request" states no capture form: no trigger.
      assert.equal(captured, undefined, id);
      continue;
    }
    assert.ok(captured, `${id} captures a trigger`);
    assert.ok(samples, `${id} has samples`);
    const glob = captured.trigger.cue.match.args;
    const covers = scope.covers.map((pattern) => new RegExp(pattern));
    const over = [];
    const miss = [];
    for (const command of samples) {
      const inScope = covers.some((pattern) => pattern.test(command));
      const hit = boundedGlobMatches(glob, command);
      if (inScope && !hit) miss.push(command);
      if (!inScope && hit) over.push(command);
    }
    assert.deepEqual(miss, KNOWN_MISS[id] ?? [], `${id}: ${glob} in-scope misses`);
    assert.deepEqual(over, KNOWN_OVERMATCH[id] ?? [], `${id}: ${glob} out-of-scope matches`);
  }
});

test("a_single_glob_cannot_keep_the_repo_root_object_without_losing_in_scope_forms", () => {
  const covers = ruleScope.scopes.p19.covers.map((pattern) => new RegExp(pattern));
  const inScope = SAMPLES.p19.filter((command) => covers.some((pattern) => pattern.test(command)));
  const outOfScope = SAMPLES.p19.filter((command) => !inScope.includes(command));
  // Each narrower candidate that drops the out-of-scope forms also drops an in-scope one.
  for (const glob of ["*rm*-rf ?", "*rm*-rf .", "*rm*-rf ./*", "*rm*-rf ?/*"]) {
    const dropsOut = outOfScope.every((command) => !boundedGlobMatches(glob, command));
    const keepsIn = inScope.every((command) => boundedGlobMatches(glob, command));
    assert.ok(!(dropsOut && keepsIn), `${glob} would narrow without loss`);
  }
});
