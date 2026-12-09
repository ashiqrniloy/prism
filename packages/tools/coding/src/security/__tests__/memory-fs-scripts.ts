/**
 * The read-side SANDBOX_FS_SCRIPTS (`readSized`, `batch`, `grepList`) over an in-memory file map whose
 * directories are implicit, for the in-memory sandbox stubs. Returns undefined for any other script.
 */
import { SANDBOX_FS_SCRIPTS } from "../index.js";

export function emulateReadScript(
  files: ReadonlyMap<string, Buffer>,
  script: string,
  positional: readonly string[],
  emit: (data: Buffer) => void,
): { exitCode: number } | undefined {
  const isDir = (path: string) => [...files.keys()].some((key) => key.startsWith(`${path}/`));
  if (script === SANDBOX_FS_SCRIPTS.readSized) {
    const path = positional[0]!;
    const buf = files.get(path);
    if (!buf) return { exitCode: isDir(path) ? 1 : 3 };
    emit(Buffer.concat([Buffer.from(`${buf.byteLength}\n`), buf.subarray(0, Number(positional[1]))]));
    return { exitCode: 0 };
  }
  if (script === SANDBOX_FS_SCRIPTS.batch) {
    const max = Number(positional[0]);
    let budget = Number(positional[1]);
    for (const path of positional.slice(2)) {
      const buf = files.get(path);
      if (buf === undefined) {
        emit(Buffer.from(isDir(path) ? "d\n" : "n\n"));
      } else if (max < 0 || buf.byteLength > max) {
        emit(Buffer.from(`F ${buf.byteLength}\n`));
      } else if (buf.byteLength > budget) {
        emit(Buffer.from(`S ${buf.byteLength}\n`));
        return { exitCode: 0 };
      } else {
        budget -= buf.byteLength;
        emit(Buffer.concat([Buffer.from(`f ${buf.byteLength}\n`), buf]));
      }
    }
    return { exitCode: 0 };
  }
  if (script === SANDBOX_FS_SCRIPTS.grepList) {
    const insensitive = positional.includes("-i");
    const patterns = positional.flatMap((arg, i) => (positional[i - 1] === "-e" ? [arg] : []));
    const start = positional[positional.indexOf("--") + 1]!;
    const hits = [...files.entries()]
      .filter(([key]) => key === start || key.startsWith(`${start}/`))
      .filter(([, buf]) => {
        const text = buf.toString("utf8");
        return patterns.some((p) => (insensitive ? text.toLowerCase().includes(p.toLowerCase()) : text.includes(p)));
      })
      .map(([key]) => key);
    if (hits.length > 0) emit(Buffer.from(`${hits.join("\n")}\n`));
    return { exitCode: hits.length > 0 ? 0 : 1 };
  }
  return undefined;
}
