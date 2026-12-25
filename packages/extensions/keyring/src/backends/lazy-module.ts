import { RemoteSecretError } from "./types.js";

/** Loads an optional peer once, on first use. A failure lasts until restart, as an install needs one anyway. */
export function lazyModule<T>(name: string, load: () => Promise<T>): () => Promise<T> {
  let loaded: Promise<T> | undefined;
  return () => {
    loaded ??= load().catch(() => {
      throw new RemoteSecretError(`the optional package ${name} could not be loaded; install it and restart`, true);
    });
    return loaded;
  };
}
