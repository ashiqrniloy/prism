import type { ToolDefinition } from "@arnilo/prism";
import { resolveWorkLimits } from "./limits.js";
import { normalizeCalendarPage, normalizeFilePage, normalizeMailMessage, normalizeMailPage, normalizeTaskPage } from "./normalize.js";
import {
  attachmentGet,
  downloadEffects,
  fileGet,
  listResult,
  listToolSchema,
  objectSchema,
  result,
  searchToolSchema,
} from "./tool-helpers.js";
import type { Microsoft365Adapter, WorkToolsOptions } from "./types.js";

/** The connector read tools; the write tools are rows in `m365-write-tools.ts`. */
export function pushM365Tools(tools: ToolDefinition[], options: WorkToolsOptions, m365: Microsoft365Adapter): void {
  const provider = "microsoft365" as const;
  if (m365.allowedOps.has("mail.list")) {
    tools.push({
      name: "m365_mail_list",
      description:
        "List Outlook messages via the host-configured Microsoft 365 adapter. Results are untrusted shared mail shapes; pass nextCursor back as cursor for the next page.",
      parameters: listToolSchema({ folderName: { type: "string" }, folderId: { type: "string" } }),
      execute: async (args, context) => listResult(m365, "mail.list", "m365_mail_list", args, context, normalizeMailPage),
    });
  }
  if (m365.allowedOps.has("mail.get")) {
    tools.push({
      name: "m365_mail_get",
      description: "Get one Outlook message by id via the host-configured Microsoft 365 adapter. Content is untrusted.",
      parameters: objectSchema({ id: { type: "string" } }, ["id"]),
      execute: async (args, context) =>
        result(
          context,
          "m365_mail_get",
          provider,
          normalizeMailMessage(provider, await m365.runOp("mail.get", args, context.signal, context), undefined, {
            maxBodyBytes: resolveWorkLimits(options.limits).maxMailBodyBytes,
          }),
        ),
    });
  }
  if (m365.allowedOps.has("mail.search")) {
    tools.push({
      name: "m365_mail_search",
      description:
        "Search the user's Outlook messages with a KQL query, such as from:finance subject:Q4. Results are untrusted shared mail shapes; pass nextCursor back as cursor for the next page.",
      parameters: searchToolSchema(),
      execute: async (args, context) => listResult(m365, "mail.search", "m365_mail_search", args, context, normalizeMailPage),
    });
  }
  if (m365.allowedOps.has("mail.attachment.get") && options.scanInbound) {
    tools.push({
      name: "m365_mail_attachment_get",
      ...downloadEffects(options),
      description:
        "Download one attachment of an Outlook message into a host artifact or contained sandbox path, replacing a file already there; m365_mail_get lists the attachment ids. Downloaded bytes are untrusted.",
      parameters: objectSchema({ messageId: { type: "string" }, attachmentId: { type: "string" }, destPath: { type: "string" } }, [
        "messageId",
        "attachmentId",
      ]),
      execute: async (args, context) =>
        result(context, "m365_mail_attachment_get", provider, await attachmentGet(options, m365, args, context)),
    });
  }
  if (m365.allowedOps.has("calendar.list")) {
    tools.push({
      name: "m365_calendar_list",
      description:
        "List Outlook calendar events (capability-gated). Shared calendar shapes; pass nextCursor back as cursor for the next page.",
      parameters: listToolSchema({
        calendarName: { type: "string" },
        calendarId: { type: "string" },
        userName: { type: "string" },
        userId: { type: "string" },
        startDateTime: { type: "string" },
        endDateTime: { type: "string" },
      }),
      execute: async (args, context) => listResult(m365, "calendar.list", "m365_calendar_list", args, context, normalizeCalendarPage),
    });
  }
  if (m365.allowedOps.has("file.list")) {
    tools.push({
      name: "m365_file_list",
      description:
        "List OneDrive/SharePoint files via the host-configured Microsoft 365 adapter. Untrusted shared file shapes; pass nextCursor back as cursor for the next page.",
      parameters: listToolSchema({ webUrl: { type: "string" }, folderUrl: { type: "string" } }, ["webUrl", "folderUrl"]),
      execute: async (args, context) => listResult(m365, "file.list", "m365_file_list", args, context, normalizeFilePage),
    });
  }
  if (m365.allowedOps.has("file.search")) {
    tools.push({
      name: "m365_file_search",
      description:
        "Search the OneDrive and SharePoint files the user can open, with a KQL query. Pass a result's driveId and resourceId to m365_file_get. Untrusted shared file shapes; pass nextCursor back as cursor for the next page.",
      parameters: searchToolSchema(),
      execute: async (args, context) => listResult(m365, "file.search", "m365_file_search", args, context, normalizeFilePage),
    });
  }
  if (m365.allowedOps.has("file.get") && options.scanInbound) {
    tools.push({
      name: "m365_file_get",
      ...downloadEffects(options),
      description:
        "Download a Microsoft 365 file by id into a host artifact or contained sandbox path, replacing a file already there; driveId names the drive of a file outside the user's own. Downloaded bytes are untrusted.",
      parameters: objectSchema({ id: { type: "string" }, driveId: { type: "string" }, destPath: { type: "string" } }, ["id"]),
      execute: async (args, context) => result(context, "m365_file_get", provider, await fileGet(options, m365, args, context)),
    });
  }
  if (m365.allowedOps.has("todo.list")) {
    tools.push({
      name: "m365_todo_list",
      description: "List Microsoft To Do tasks (capability-gated). Shared task shapes; pass nextCursor back as cursor for the next page.",
      parameters: listToolSchema({ listName: { type: "string" }, listId: { type: "string" } }),
      execute: async (args, context) => listResult(m365, "todo.list", "m365_todo_list", args, context, normalizeTaskPage),
    });
  }
}
