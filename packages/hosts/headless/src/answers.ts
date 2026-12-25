import type { HostUiRequestKind, OwnershipScope } from "@arnilo/prism";
import type { CheckpointStore } from "@arnilo/prism-extensions/workflows";
import { answerLimit } from "./limits.js";

export interface RoutedAnswer {
  readonly route: string;
  readonly kind: HostUiRequestKind;
  readonly status: "answered" | "dismissed" | "unavailable" | "late" | "error";
  readonly sessionId?: string;
  readonly approvalId?: string;
  readonly at: string;
}

export interface AnswerQuery {
  readonly sessionId?: string;
  readonly limit?: number;
}

type StoredAnswer = RoutedAnswer & { readonly seq: number; readonly key: string };

const NAMESPACE = "headless.answers";
const byOrder = (a: { at: string; seq: number }, b: { at: string; seq: number }) => a.at.localeCompare(b.at) || a.seq - b.seq;

const isHeld = (error: unknown) => (error as { code?: unknown } | undefined)?.code === "ERR_PRISM_LIFECYCLE_HELD";

export function createAnswerLog(maxAnswers: number, store?: CheckpointStore, ownership: OwnershipScope = {}) {
  const scope = { tenantId: ownership.tenantId, accountId: ownership.accountId, userId: ownership.userId };
  const memory: RoutedAnswer[] = [];
  let sequence = 0;
  let lateWrite: Promise<void> = Promise.resolve();
  let lateFailure: unknown;
  // This scope's durable keys, oldest first. Read once from the store (pruning what is past the bound),
  // then kept in step with each write, so a record costs one write and at most one delete.
  let retained: Promise<string[]> | undefined;

  /** This scope's stored rows, oldest first, read in pages of `maxAnswers`. */
  const storedRows = async (checkpoints: CheckpointStore): Promise<StoredAnswer[]> => {
    const rows: StoredAnswer[] = [];
    let cursor: string | undefined;
    do {
      const page = await checkpoints.listCheckpoints({
        ...scope,
        namespace: NAMESPACE,
        limit: maxAnswers,
        ...(cursor === undefined ? {} : { cursor }),
      });
      for (const row of page.items) {
        // An omitted ownership field is a wildcard in listCheckpoints, so check exact scope here.
        if (row.tenantId !== scope.tenantId || row.accountId !== scope.accountId || row.userId !== scope.userId) continue;
        const value = row.value as RoutedAnswer & { seq?: number };
        rows.push({
          key: row.key,
          route: value.route,
          kind: value.kind,
          status: value.status,
          at: value.at,
          seq: value.seq ?? 0,
          ...(value.sessionId === undefined ? {} : { sessionId: value.sessionId }),
          ...(value.approvalId === undefined ? {} : { approvalId: value.approvalId }),
        });
      }
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    return rows.sort(byOrder);
  };
  const prune = async (checkpoints: CheckpointStore, keys: string[]): Promise<void> => {
    while (keys.length > maxAnswers) {
      const key = keys.shift() as string;
      try {
        await checkpoints.deleteCheckpoint({ ...scope, namespace: NAMESPACE, key });
      } catch (error) {
        // A row under a legal hold stays stored; the next start of this log tries it again.
        if (!isHeld(error)) throw error;
      }
    }
  };
  const retainedKeys = (checkpoints: CheckpointStore): Promise<string[]> => {
    retained ??= (async () => {
      const keys = (await storedRows(checkpoints)).map((row) => row.key);
      await prune(checkpoints, keys);
      return keys;
    })().catch((error) => {
      retained = undefined;
      throw error;
    });
    return retained;
  };

  const record = async (answer: RoutedAnswer): Promise<void> => {
    // The offer order is the contract; `at` alone ties within a millisecond, so store a sequence too.
    const ordered = { ...answer, seq: (sequence += 1) };
    if (store) {
      const keys = await retainedKeys(store);
      const key = crypto.randomUUID();
      await store.saveCheckpoint({ ...scope, namespace: NAMESPACE, key, version: 1, expectedVersion: 0, value: ordered });
      keys.push(key);
      // Durable storage keeps the newest `maxAnswers` rows of this scope, like the in-memory log.
      await prune(store, keys);
    }
    memory.push(Object.freeze({ ...answer }));
    if (memory.length > maxAnswers) memory.splice(0, memory.length - maxAnswers);
  };
  return {
    record,
    recordLate(answer: RoutedAnswer): void {
      lateWrite = lateWrite
        .then(() => record(answer))
        .catch((error) => {
          lateFailure = error;
        });
    },
    async answers(query: AnswerQuery = {}): Promise<readonly RoutedAnswer[]> {
      await lateWrite;
      if (lateFailure !== undefined) throw lateFailure;
      const limit = query.limit === undefined ? maxAnswers : Math.min(answerLimit(query.limit), maxAnswers);
      // Storage keeps at most `maxAnswers` rows of this scope plus those under a legal hold, so this read is bounded too.
      const rows: (RoutedAnswer & { seq: number })[] = store
        ? (await storedRows(store)).map(({ key: _key, ...row }) => row)
        : memory.map((row, index) => ({ ...row, seq: index }));
      return rows
        .filter((row) => query.sessionId === undefined || row.sessionId === query.sessionId)
        .slice(-limit)
        .map(({ seq: _seq, ...row }) => ({ ...row }));
    },
  };
}
