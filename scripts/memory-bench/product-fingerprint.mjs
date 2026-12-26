/**
 * The memory product's fingerprint for bench evidence (moved out of gate M-2's `wm-gate.mjs` by plan 218.4 Task 5,
 * finding E, when working memory and its gate left). Its bytes are the ones gate M-2 pinned: the session tiers'
 * package, the store library and the kernel, test files left out (owner, 2026-11-12: "Exclude test files").
 */
import { sourceFingerprint } from "./acceptance.mjs";

/** This tree's product: the session tiers' package, the store library and the kernel. */
export const PRODUCT_PATHS = Object.freeze(["packages/memory/system/src", "packages/memory/core/src", "src"]);
/** A test file or `__tests__` directory: a test-only commit leaves the fingerprint as it was. */
export const isProductTestPath = (path, directory = false) =>
  directory ? /(^|\/)__tests__$/.test(path) : /(^|\/)__tests__\//.test(path) || /\.test\.[^/]+$/.test(path);
export const productFingerprint = (root = ".") => sourceFingerprint([...PRODUCT_PATHS], root, { exclude: isProductTestPath });
/** The memory packages alone (the product minus the kernel `src`). */
export const MEMORY_PATHS = Object.freeze(PRODUCT_PATHS.filter((path) => path.startsWith("packages/memory/")));
export const memoryFingerprint = (root = ".") => sourceFingerprint([...MEMORY_PATHS], root, { exclude: isProductTestPath });

/**
 * Plan 223 Task 1: what the freeze pins, test files left out. The three paths above plus the wiki, which no
 * full-product hash covered. The older hashes above and in `acceptance.mjs` keep their paths: recorded evidence pins them.
 */
export const FROZEN_PRODUCT_PATHS = Object.freeze([...PRODUCT_PATHS, "packages/knowledge/wiki/src"]);
export const frozenProductFingerprint = (root = ".") => sourceFingerprint([...FROZEN_PRODUCT_PATHS], root, { exclude: isProductTestPath });
/** The frozen product per path, so a record names which part moved. */
export const frozenProductParts = async (root = ".") =>
  Object.fromEntries(
    await Promise.all(
      FROZEN_PRODUCT_PATHS.map(async (path) => [path, await sourceFingerprint([path], root, { exclude: isProductTestPath })]),
    ),
  );
