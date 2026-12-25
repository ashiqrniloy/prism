/**
 * `@arnilo/prism/util`: small helpers the kernel and its packages share instead of redefining
 * (plan 267 Task 2). Only helpers whose copies agreed on their edge cases are here; `clip` by
 * character and canonical JSON stay with their owners because their copies disagree.
 */
export { errorMessage } from "./errors.js";
export { ignore } from "./ignore.js";
export { asRecord, isRecord } from "./records.js";
export { clipUtf8, utf8ByteLength } from "./text.js";
export { delay } from "./time.js";
