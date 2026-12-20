import { describe, expect, test } from "bun:test";
import { createSessionRegistry, RegistryError, type RegistryErrorReason } from "../registry.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const reasonOf = async (promise: Promise<unknown>): Promise<RegistryErrorReason | "ok"> => {
  try {
    await promise;
    return "ok";
  } catch (error) {
    expect(error).toBeInstanceOf(RegistryError);
    return (error as RegistryError).reason;
  }
};

function registry(options: { idleMs?: number; maxOpen?: number; maxPerPrincipal?: number } = {}) {
  const closed: Array<{ value: string; held: boolean; reason: string }> = [];
  const sessions = createSessionRegistry<string, string>({
    ...options,
    close: (value, info) => void closed.push({ value, ...info }),
  });
  return { sessions, closed };
}

describe("createSessionRegistry", () => {
  test("held_entries_are_never_evicted", async () => {
    const { sessions, closed } = registry({ maxOpen: 2, idleMs: 20 });
    await sessions.acquire("a", "p", () => "A");
    await sessions.acquire("b", "p", () => "B");
    expect(await reasonOf(sessions.acquire("c", "p", () => "C"))).toBe("full");
    await sleep(40);
    expect(closed).toEqual([]);
    expect(sessions.size).toBe(2);
  });

  test("registry_full_with_none_idle_throws", async () => {
    const { sessions } = registry({ maxOpen: 1 });
    await sessions.acquire("a", "p", () => "A");
    let opened = false;
    expect(
      await reasonOf(
        sessions.acquire("b", "p", () => {
          opened = true;
          return "B";
        }),
      ),
    ).toBe("full");
    expect(opened).toBe(false);
  });

  test("the least recently released idle entry is evicted first", async () => {
    const { sessions, closed } = registry({ maxOpen: 2 });
    await sessions.acquire("a", "p", () => "A");
    await sessions.acquire("b", "p", () => "B");
    sessions.release("b");
    sessions.release("a");
    await sessions.acquire("c", "p", () => "C");
    expect(closed).toEqual([{ value: "B", held: false, reason: "evicted" }]);
    // `get` marks A used, so the next eviction takes C.
    sessions.release("c");
    expect(sessions.get("a")).toBe("A");
    await sessions.acquire("d", "p", () => "D");
    expect(closed.map((entry) => entry.value)).toEqual(["B", "C"]);
  });

  test("the per-principal cap evicts only that principal's idle entry", async () => {
    const { sessions, closed } = registry({ maxPerPrincipal: 1 });
    await sessions.acquire("a1", "alice", () => "A1", { hold: false });
    await sessions.acquire("b1", "bob", () => "B1", { hold: false });
    await sessions.acquire("a2", "alice", () => "A2", { hold: false });
    expect(closed).toEqual([{ value: "A1", held: false, reason: "evicted" }]);
    expect(sessions.valuesOf("alice")).toEqual(["A2"]);
    expect(sessions.valuesOf("bob")).toEqual(["B1"]);
    await sessions.acquire("a2", "alice", () => "never");
    expect(await reasonOf(sessions.acquire("a3", "alice", () => "A3"))).toBe("full");
  });

  test("idle entries close after idleMs with one timer", async () => {
    const { sessions, closed } = registry({ idleMs: 20 });
    await sessions.acquire("a", "p", () => "A", { hold: false });
    await sessions.acquire("b", "p", () => "B");
    await sleep(50);
    expect(closed).toEqual([{ value: "A", held: false, reason: "idle" }]);
    sessions.release("b");
    await sleep(50);
    expect(closed.map((entry) => entry.value)).toEqual(["A", "B"]);
    expect(sessions.size).toBe(0);
  });

  test("an exclusive hold refuses a second; shared holds count", async () => {
    const { sessions } = registry();
    await sessions.acquire("a", "p", () => "A");
    expect(await reasonOf(sessions.acquire("a", "p", () => "never"))).toBe("busy");
    expect(await reasonOf(sessions.acquire("a", "p", () => "never", { hold: "shared" }))).toBe("busy");
    sessions.release("a");
    await sessions.acquire("a", "p", () => "never", { hold: "shared" });
    await sessions.acquire("a", "p", () => "never", { hold: "shared" });
    expect(await reasonOf(sessions.acquire("a", "p", () => "never"))).toBe("busy");
    sessions.release("a");
    expect(sessions.isHeld("a")).toBe(true);
    sessions.release("a");
    expect(sessions.isHeld("a")).toBe(false);
  });

  test("hold takes an open entry synchronously", async () => {
    const { sessions } = registry();
    expect(sessions.hold("a", "p")).toBeUndefined();
    await sessions.acquire("a", "p", () => "A", { hold: false });
    expect(sessions.hold("a", "q")).toBeUndefined();
    expect(sessions.hold("a", "p")).toBe("A");
    expect(() => sessions.hold("a", "p", "shared")).toThrow(RegistryError);
    sessions.release("a");
    expect(sessions.isHeld("a")).toBe(false);
  });

  test("the key is scoped to its principal", async () => {
    const { sessions, closed } = registry();
    await sessions.acquire("a", "alice", () => "A", { hold: false });
    expect(await reasonOf(sessions.acquire("a", "bob", () => "never"))).toBe("foreign");
    expect(sessions.get("a", "bob")).toBeUndefined();
    expect(await sessions.close("a", "bob")).toBe(false);
    expect(closed).toEqual([]);
    expect(sessions.principalOf("a")).toBe("alice");
    expect(await sessions.close("a", "alice")).toBe(true);
    expect(closed).toEqual([{ value: "A", held: false, reason: "closed" }]);
  });

  test("concurrent first acquires share one open; a failed open is forgotten", async () => {
    const { sessions } = registry();
    let opens = 0;
    const open = async () => {
      opens += 1;
      await sleep(5);
      return "A";
    };
    const results = await Promise.all([
      sessions.acquire("a", "p", open, { hold: false }),
      sessions.acquire("a", "p", open, { hold: false }),
    ]);
    expect(results).toEqual(["A", "A"]);
    expect(opens).toBe(1);
    expect(
      await reasonOf(
        sessions.acquire("b", "p", () => {
          throw new RegistryError("busy", "open failed");
        }),
      ),
    ).toBe("busy");
    expect(sessions.size).toBe(1);
  });

  test("closeAll closes held entries, refuses later acquires, and closes an open in flight", async () => {
    const { sessions, closed } = registry();
    await sessions.acquire("a", "p", () => "A");
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const late = sessions.acquire("b", "p", async () => {
      await gate;
      return "B";
    });
    await sessions.closeAll();
    finish();
    expect(await reasonOf(late)).toBe("closed");
    expect(closed).toEqual([
      { value: "A", held: true, reason: "closed" },
      { value: "B", held: false, reason: "closed" },
    ]);
    expect(await reasonOf(sessions.acquire("c", "p", () => "C"))).toBe("closed");
    // A release after the close is a no-op.
    sessions.release("a");
    expect(sessions.size).toBe(0);
  });

  test("release of a replaced value is ignored", async () => {
    const { sessions } = registry();
    await sessions.acquire("a", "p", () => "A");
    await sessions.close("a");
    await sessions.acquire("a", "p", () => "A2");
    sessions.release("a", "A");
    expect(sessions.isHeld("a")).toBe(true);
    sessions.release("a", "A2");
    expect(sessions.isHeld("a")).toBe(false);
  });

  test("a throwing close is ignored and size and closed report the state", async () => {
    const sessions = createSessionRegistry<string, string>({
      close: () => {
        throw new Error("close failed");
      },
    });
    await sessions.acquire("a", "p", () => "A", { hold: false });
    expect(sessions.size).toBe(1);
    expect(sessions.closed).toBe(false);
    expect(await sessions.close("a")).toBe(true);
    expect(sessions.size).toBe(0);
    await sessions.closeAll();
    expect(sessions.closed).toBe(true);
  });

  test("invalid bounds are refused", () => {
    expect(() => createSessionRegistry({ maxOpen: 0, close: () => {} })).toThrow(TypeError);
    expect(() => createSessionRegistry({ idleMs: 1.5, close: () => {} })).toThrow(TypeError);
  });
});
