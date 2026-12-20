import type { ToolDefinition } from "@arnilo/prism";
import { reqString } from "./args.js";
import { WorkToolError } from "./errors.js";
import { resolveWorkLimits } from "./limits.js";
import { normalizeCalendarPage, normalizeFilePage, normalizeMailMessage, normalizeMailPage, normalizeTaskPage } from "./normalize.js";
import {
  ARTIFACT,
  assertExternalAllowed,
  draftRecipients,
  executeApprovedMutation,
  fileDraftPayload,
  fileGet,
  listResult,
  listToolSchema,
  mergeDraftArgs,
  objectSchema,
  requireUnlessDraft,
  result,
  sourceCount,
  writeToolSchema,
} from "./tool-helpers.js";
import type { Microsoft365Adapter, Microsoft365Op, WorkToolsOptions } from "./types.js";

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
  if (m365.allowedOps.has("mail.send")) {
    tools.push({
      name: "m365_mail_draft_send",
      description: "Create a mail draft for approval, then send only when host approval gate allows. Never sends without approval.",
      parameters: writeToolSchema({
        to: { type: "string" },
        subject: { type: "string" },
        bodyContents: { type: "string" },
        cc: { type: "string" },
        bcc: { type: "string" },
        bodyContentType: { type: "string" },
      }),
      execute: async (args, context) => {
        const payload = await mergeDraftArgs(args, m365, {
          fields: ["to", "subject", "bodyContents", "cc", "bcc", "bodyContentType"],
          required: ["to", "subject", "bodyContents"],
        });
        assertExternalAllowed(options, draftRecipients(payload));
        return result(
          context,
          "m365_mail_draft_send",
          provider,
          await executeApprovedMutation(options, m365, "mail.send", payload, context),
        );
      },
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
  if (m365.allowedOps.has("calendar.add")) {
    tools.push({
      name: "m365_calendar_draft_add",
      description: "Draft a calendar event; executes only after host approval.",
      parameters: writeToolSchema({
        subject: { type: "string" },
        start: { type: "string" },
        end: { type: "string" },
        calendarName: { type: "string" },
        calendarId: { type: "string" },
      }),
      execute: async (args, context) => {
        const payload = await mergeDraftArgs(args, m365, {
          fields: ["subject", "start", "end", "calendarName", "calendarId"],
          required: ["subject", "start", "end"],
        });
        return result(
          context,
          "m365_calendar_draft_add",
          provider,
          await executeApprovedMutation(options, m365, "calendar.add" satisfies Microsoft365Op, payload, context),
        );
      },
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
  if (m365.allowedOps.has("file.get")) {
    tools.push({
      name: "m365_file_get",
      description: "Download a Microsoft 365 file by id into a host artifact or contained sandbox path. Downloaded bytes are untrusted.",
      parameters: objectSchema({ id: { type: "string" }, destPath: { type: "string" } }, ["id"]),
      execute: async (args, context) => result(context, "m365_file_get", provider, await fileGet(options, m365, provider, args, context)),
    });
  }
  if (m365.allowedOps.has("file.add")) {
    tools.push({
      name: "m365_file_draft_upload",
      description: "Draft a file upload from an artifact or a contained sandbox path; executes only after host approval.",
      parameters: writeToolSchema({
        folderUrl: { type: "string" },
        sandboxPath: { type: "string" },
        artifact: ARTIFACT,
        name: { type: "string" },
        siteUrl: { type: "string" },
      }),
      execute: async (args, context) => {
        const source = sourceCount(args);
        if (source === 0 && typeof args.draftId !== "string")
          throw new WorkToolError("ERR_PRISM_WORK_INPUT", "file upload requires a source");
        if (source > 0) reqString(args, "folderUrl");
        const payload = source === 0 ? args : await fileDraftPayload(options, provider, args, context);
        return result(
          context,
          "m365_file_draft_upload",
          provider,
          await executeApprovedMutation(options, m365, "file.add", payload, context),
        );
      },
    });
  }
  if (m365.allowedOps.has("file.copy")) {
    tools.push({
      name: "m365_file_draft_copy",
      description: "Draft a Microsoft 365 file copy; executes only after host approval.",
      parameters: writeToolSchema({ webUrl: { type: "string" }, sourceUrl: { type: "string" }, targetUrl: { type: "string" } }),
      execute: async (args, context) => {
        requireUnlessDraft(args, ["webUrl", "sourceUrl", "targetUrl"]);
        return result(context, "m365_file_draft_copy", provider, await executeApprovedMutation(options, m365, "file.copy", args, context));
      },
    });
  }
  if (m365.allowedOps.has("file.share")) {
    tools.push({
      name: "m365_file_draft_share",
      description: "Draft an organization-scoped sharing link; anonymous scope denied. Requires approval.",
      parameters: writeToolSchema({
        webUrl: { type: "string" },
        fileUrl: { type: "string" },
        fileId: { type: "string" },
        type: { type: "string" },
      }),
      execute: async (args, context) => {
        requireUnlessDraft(args, ["webUrl", "type"]);
        return result(
          context,
          "m365_file_draft_share",
          provider,
          await executeApprovedMutation(options, m365, "file.share", { ...args, scope: "organization" }, context),
        );
      },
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
  if (m365.allowedOps.has("todo.add")) {
    tools.push({
      name: "m365_todo_draft_add",
      description: "Draft a To Do task; executes only after host approval (capability-gated).",
      parameters: writeToolSchema({ title: { type: "string" }, listName: { type: "string" }, listId: { type: "string" } }),
      execute: async (args, context) => {
        requireUnlessDraft(args, ["title"]);
        return result(context, "m365_todo_draft_add", provider, await executeApprovedMutation(options, m365, "todo.add", args, context));
      },
    });
  }
  if (m365.allowedOps.has("todo.complete")) {
    tools.push({
      name: "m365_todo_draft_complete",
      description: "Draft To Do completion; executes only after host approval (capability-gated).",
      parameters: writeToolSchema({ id: { type: "string" }, listName: { type: "string" }, listId: { type: "string" } }),
      execute: async (args, context) => {
        requireUnlessDraft(args, ["id"]);
        return result(
          context,
          "m365_todo_draft_complete",
          provider,
          await executeApprovedMutation(options, m365, "todo.complete", args, context),
        );
      },
    });
  }
}
