import { mkdirSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Agent, definePackage, type PackageInstance } from "@arnilo/prism";
import { MEMORY_SKILL_ACCEPT_SERVICE, type MemorySkillAcceptHandler, type MemorySkillAcceptResult } from "@arnilo/prism-memory-system";

/** A skill name the host writes: the memory system sanitises to this already; the host checks again. */
const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** `<workspace>/.prism/skills`: the reference host's skills directory, listed in `skills.dirs`. */
export function hostSkillsDir(workspace: string): string {
  return join(workspace, ".prism", "skills");
}

export interface SkillGraduationHost {
  /** The directory to list in `skills.dirs`; created here, because a missing directory fails the agent's assembly. */
  readonly dir: string;
  /** The host package that provides the memory system's accept handler. */
  readonly package: PackageInstance;
  /** Bind the agent once created: an accepted skill reloads it at the next idle point. */
  bind(agent: Agent): void;
}

/**
 * Skill graduation in the reference host (plan 220 Task 3). The memory system proposes a mature procedure and a person
 * confirms it through `host.ui`; this package's {@link MEMORY_SKILL_ACCEPT_SERVICE} handler then writes
 * `<dir>/<name>/SKILL.md`. A name already taken (an effective skill, or a directory already there) is refused before the
 * write: it would fail the next assembly closed with `skill_conflict`.
 *
 * The written skill enters the catalog only after `agent.reload()`, which this host runs at the next idle point: the
 * end of a run with no other run active, never mid-run (a new agent reads the directory at creation too). A reload that is refused (a run started meanwhile) is retried at
 * the next run's end.
 */
export function skillGraduationHost(workspace: string): SkillGraduationHost {
  const dir = hostSkillsDir(workspace);
  mkdirSync(dir, { recursive: true });
  let agent: Agent | undefined;
  let active = 0;
  let pending = false;
  let reloading = false;

  const reloadWhenIdle = (): void => {
    if (!pending || reloading || active > 0 || agent === undefined) return;
    const target = agent;
    reloading = true;
    // After the run's own completion has settled: the hook fires while the run is still finishing.
    setTimeout(() => {
      if (active > 0) {
        reloading = false;
        return;
      }
      pending = false;
      target
        .reload()
        .catch(() => {
          pending = true; // retried at the next run's end
        })
        .finally(() => {
          reloading = false;
        });
    }, 0);
  };

  const pkg = definePackage({
    name: "@prism-agent/skill-graduation",
    version: "0.0.0",
    requires: { api: 2 },
    setup(prism) {
      const accept: MemorySkillAcceptHandler = async (draft): Promise<MemorySkillAcceptResult> => {
        if (!SKILL_NAME.test(draft.name)) return { written: false, reason: "invalid_name" };
        if (prism.skills.get(draft.name) !== undefined) return { written: false, reason: "skill_conflict" };
        const skillDir = join(dir, draft.name);
        try {
          await mkdir(skillDir);
        } catch {
          return { written: false, reason: "skill_conflict" };
        }
        const path = join(skillDir, "SKILL.md");
        await writeFile(path, draft.content, { flag: "wx" });
        // Never reloaded here: the proposing command is still recording the graduation. The next run's end reloads.
        pending = true;
        return { written: true, path };
      };
      prism.services.provide(MEMORY_SKILL_ACCEPT_SERVICE, accept);
      prism.hooks.on("run.started", () => {
        active += 1;
      });
      const settled = () => {
        active = Math.max(0, active - 1);
        reloadWhenIdle();
      };
      prism.hooks.on("run.completed", settled);
      prism.hooks.on("run.failed", settled);
      prism.hooks.on("run.suspended", settled);
    },
  });

  return {
    dir,
    package: pkg(),
    bind(next) {
      agent = next;
    },
  };
}
