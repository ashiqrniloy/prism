import { spawnSync } from "node:child_process";

export function deployDockerSkipReason() {
  if (process.env.PRISM_TEST_DOCKER !== "1") return "deployment image smoke test is opt-in";
  const docker = spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], { timeout: 5_000 });
  if (docker.status === 0) return undefined;
  return "Docker daemon or CLI is unavailable";
}
