import { isA2ATaskId, type JsonRpcRequest, TERMINAL_STATES } from "./codec.js";
import { A2AError } from "./errors.js";
import { parsePageSize, parsePageToken } from "./list-tasks.js";
import type { PageTokens } from "./page-token.js";
import type { PushSender } from "./push.js";
import type { PushConfig } from "./push-config.js";
import type { Caller, TaskRecord } from "./registry.js";
import { lookupTask, type TaskAccess } from "./task-access.js";

/** What a caller may read back: never the token or the credentials. */
interface PushConfigView {
  readonly id: string;
  readonly taskId: string;
  readonly url: string;
}

function view(record: TaskRecord, config: PushConfig): PushConfigView {
  return { id: config.id, taskId: record.id, url: config.url.href };
}

function configId(params: Readonly<Record<string, unknown>>): string {
  if (typeof params.id !== "string" || params.id.length === 0) throw new A2AError("invalidParams", "id must be a push config id");
  return params.id;
}

/** Answers the four push-config methods; each one first proves that the task is the caller's. */
export async function pushConfigMethod(
  access: TaskAccess,
  push: PushSender,
  pageTokens: PageTokens,
  rpc: JsonRpcRequest,
  caller: Caller,
): Promise<unknown> {
  const { params } = rpc;
  if (!isA2ATaskId(params.taskId)) throw new A2AError("invalidParams", "taskId must be a task id");
  const record = await lookupTask(access, params.taskId, caller);
  switch (rpc.method) {
    case "CreateTaskPushNotificationConfig": {
      const config = await push.prepare(params);
      // Checked after the address lookup: the task may have ended meanwhile, and a finished one sends nothing.
      if (TERMINAL_STATES.has(record.state)) throw new A2AError("unsupportedOperation", "The task is in a terminal state");
      push.requireRoom(record);
      record.pushConfigs.set(config.id, config);
      return view(record, config);
    }
    case "GetTaskPushNotificationConfig": {
      const config = record.pushConfigs.get(configId(params));
      if (!config) throw new A2AError("taskNotFound", "Push notification config not found");
      return view(record, config);
    }
    case "DeleteTaskPushNotificationConfig": {
      const id = configId(params);
      record.pushConfigs.get(id)?.controller.abort();
      record.pushConfigs.delete(id);
      return {};
    }
    default:
      return listConfigs(record, pageTokens, params, caller);
  }
}

function listConfigs(record: TaskRecord, pageTokens: PageTokens, params: Readonly<Record<string, unknown>>, caller: Caller) {
  const binding = ["ListTaskPushNotificationConfigs", caller.principalKey, caller.scopeKey, record.id];
  const pageToken = parsePageToken(params.pageToken);
  // This request's `pageSize` has no presence, so 0 means "not set".
  const pageSize = parsePageSize(params.pageSize === 0 ? undefined : params.pageSize);
  const after = pageToken === undefined ? 0 : Number(pageTokens.read(pageToken, binding).seq);
  const rest = [...record.pushConfigs.values()].filter((config) => config.seq > after);
  const page = rest.slice(0, pageSize);
  const last = page.at(-1);
  return {
    configs: page.map((config) => view(record, config)),
    nextPageToken: last && page.length < rest.length ? pageTokens.issue({ seq: String(last.seq) }, binding) : "",
  };
}
