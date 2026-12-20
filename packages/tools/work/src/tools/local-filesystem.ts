import { constants } from "node:fs";
import { open } from "node:fs/promises";

import type { WorkSandboxFilesystem } from "./filesystem.js";

const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW;
const WRITE_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW;

/**
 * `node:fs`-backed `WorkSandboxFilesystem` rooted at an absolute host path. The host chooses the
 * root; every path is resolved and contained by the kernel resolver before it reaches here, and
 * the open uses `O_NOFOLLOW`, so a link swapped in after the check fails with `ELOOP`.
 * Reads are bounded before allocation, so an oversize file fails closed instead of loading.
 */
export function createLocalWorkFilesystem(root: string): WorkSandboxFilesystem {
  return {
    root,
    rootKind: "host",
    async readFile(path, options) {
      const handle = await open(path, READ_FLAGS);
      try {
        return await readCapped(handle, options.maxBytes);
      } finally {
        await handle.close();
      }
    },
    async writeFile(path, bytes, options) {
      if (bytes.byteLength > options.maxBytes) {
        throw new Error(`bytes exceed the ${options.maxBytes} byte cap`);
      }
      const handle = await open(path, WRITE_FLAGS, 0o666);
      try {
        await handle.writeFile(bytes);
      } finally {
        await handle.close();
      }
    },
  };
}

/** The two `FileHandle` calls {@link readCapped} makes. */
export interface CappedReadHandle {
  stat(): Promise<{ readonly size: number }>;
  read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ readonly bytesRead: number }>;
}

/**
 * Reads a whole file through `handle`, allocating its stat size plus one byte rather than the cap.
 * A size over `maxBytes` fails before any allocation. The read loops until end of file, because one
 * `read()` may return less than asked; if the file grows during the read, the buffer grows up to
 * `maxBytes + 1` and the read fails once the bytes read pass `maxBytes`.
 */
export async function readCapped(handle: CappedReadHandle, maxBytes: number): Promise<Uint8Array> {
  const { size } = await handle.stat();
  if (size > maxBytes) throw new Error(`file exceeds the ${maxBytes} byte cap`);
  let buffer = Buffer.alloc(size + 1);
  let length = 0;
  for (;;) {
    if (length === buffer.byteLength) {
      if (length > maxBytes) throw new Error(`file exceeds the ${maxBytes} byte cap`);
      const grown = Buffer.alloc(Math.min(maxBytes + 1, buffer.byteLength * 2));
      buffer.copy(grown, 0, 0, length);
      buffer = grown;
    }
    const { bytesRead } = await handle.read(buffer, length, buffer.byteLength - length, length);
    if (bytesRead === 0) return buffer.subarray(0, length);
    length += bytesRead;
  }
}
