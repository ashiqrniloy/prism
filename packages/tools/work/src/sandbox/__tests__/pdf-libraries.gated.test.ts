import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const enabled = process.env.PRISM_TEST_WORK_SANDBOX === "1";
const docker = process.env.PRISM_TEST_DOCKER_BIN ?? "/usr/bin/docker";
const image = "prism-work-sandbox:test";
const context = resolve(import.meta.dirname, "../../..");

describe.skipIf(!enabled || !existsSync(docker))("work sandbox image (gated: PRISM_TEST_WORK_SANDBOX=1)", () => {
  it("pdf_skill_imports_resolve_in_the_image", () => {
    // Always (re)build: a cached `:test` image from before plan 251 Task 6 lacks the pdf libraries.
    const build = spawnSync(docker, ["build", "-f", resolve(context, "sandbox/Dockerfile"), "-t", image, context], {
      encoding: "utf8",
      timeout: 900_000,
    });
    assert.equal(build.status, 0, build.stderr || build.stdout);
    const run = spawnSync(
      docker,
      [
        "run",
        "--rm",
        "--network",
        "none",
        "--user",
        "65532:65532",
        image,
        "python3",
        "-c",
        "import pypdf, reportlab, pdfplumber, pypdfium2",
      ],
      { encoding: "utf8", timeout: 60_000 },
    );
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const fitz = spawnSync(docker, ["run", "--rm", "--network", "none", image, "python3", "-c", "import fitz"], {
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.notEqual(fitz.status, 0, "PyMuPDF (AGPL) must not be in the image");
    const script = spawnSync(
      docker,
      [
        "run",
        "--rm",
        "--network",
        "none",
        "--user",
        "65532:65532",
        image,
        "test",
        "-f",
        "/opt/prism-work/skills/skills/productivity/pdf/scripts/pdf_read.py",
      ],
      { encoding: "utf8", timeout: 60_000 },
    );
    assert.equal(script.status, 0, "the script-root line names a path that exists in the image");
  });
});
