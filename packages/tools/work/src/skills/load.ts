import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSkillFile, type Skill, trimTrailingSlashes } from "@arnilo/prism";

export const WORK_SKILL_NAMES = ["docx", "xlsx", "powerpoint", "pdf"] as const;
export type WorkSkillName = (typeof WORK_SKILL_NAMES)[number];
export const MAX_SKILL_FILE_BYTES = 64 * 1024;

/**
 * What the vendored Hermes skills need. They teach `python`, `openpyxl`, `python-docx`, `pypdf` and `soffice`
 * run through the sandbox, and never name an `office_*` tool, so the one tool they depend on is `work_exec`.
 * Declared here, in code, so the vendored bytes stay untouched and pinned to `vendor-lock.json`.
 */
export const WORK_SKILL_REQUIRES_TOOLS = ["work_exec"] as const;

/** Where the work sandbox image copies `vendor/hermes-agent` (`sandbox/Dockerfile`). */
export const DEFAULT_WORK_SKILLS_ROOT = "/opt/prism-work/skills";

/** One read script per skill, named in the script-root line as the example. */
const EXAMPLE_SCRIPT: Readonly<Record<WorkSkillName, string>> = {
  docx: "docx_read.py",
  xlsx: "xlsx_read.py",
  powerpoint: "pptx_read.py",
  pdf: "pdf_read.py",
};

export interface LoadWorkSkillsOptions {
  readonly vendorRoot?: string;
  /**
   * Absolute path of the vendored skills tree inside the sandbox. Default {@link DEFAULT_WORK_SKILLS_ROOT};
   * set it for a host image that copies the skills elsewhere.
   */
  readonly skillsRoot?: string;
}

const DEFAULT_VENDOR_ROOT = fileURLToPath(new URL("../../vendor/hermes-agent", import.meta.url));

/** The four vendored office skills, each declaring `requiresTools: work_exec`, so a request without the sandbox tool hides them. */
export function loadWorkSkills(options: LoadWorkSkillsOptions = {}): Skill[] {
  const root = options.vendorRoot ?? DEFAULT_VENDOR_ROOT;
  const skillsRoot = trimTrailingSlashes(options.skillsRoot ?? DEFAULT_WORK_SKILLS_ROOT);
  if (!skillsRoot.startsWith("/")) throw new Error("work skillsRoot must be an absolute sandbox path");
  return WORK_SKILL_NAMES.map((name) => loadOne(root, name, skillsRoot));
}

/** The line prepended to each skill's instructions: the vendored bodies name scripts by relative path only. */
export function workSkillScriptLine(name: WorkSkillName, skillsRoot: string = DEFAULT_WORK_SKILLS_ROOT): string {
  const scripts = `${skillsRoot}/skills/productivity/${name}/scripts`;
  return `Scripts for this skill are in ${scripts}; run them with work_exec, for example { file: "python3", args: ["${scripts}/${EXAMPLE_SCRIPT[name]}", …] }.`;
}

function loadOne(root: string, name: WorkSkillName, skillsRoot: string): Skill {
  const path = join(root, "skills/productivity", name, "SKILL.md");
  const data = readFileSync(path);
  if (data.byteLength > MAX_SKILL_FILE_BYTES) {
    throw new Error(`work skill ${name} exceeds ${MAX_SKILL_FILE_BYTES} byte cap`);
  }
  const skill = parseSkillFile(data.toString("utf8"), path);
  if (skill.name !== name) {
    throw new Error(`Expected skill name ${name}, got ${skill.name}`);
  }
  if (!skill.description || !skill.instructions) {
    throw new Error(`work skill ${name} missing description or instructions`);
  }
  return {
    ...skill,
    instructions: `${workSkillScriptLine(name, skillsRoot)}\n\n${skill.instructions}`,
    requiresTools: [...WORK_SKILL_REQUIRES_TOOLS],
  };
}
