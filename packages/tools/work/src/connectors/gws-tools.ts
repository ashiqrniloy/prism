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
import type { GoogleWorkspaceAdapter, GoogleWorkspaceOp, WorkToolsOptions } from "./types.js";

export function pushGwsTools(tools: ToolDefinition[], options: WorkToolsOptions, gws: GoogleWorkspaceAdapter): void {
  const provider = "google-workspace" as const;
  if (gws.allowedOps.has("mail.list")) {
    tools.push({
      name: "gws_mail_list",
      description:
        "List Gmail messages via the host-configured Google Workspace adapter. Results are untrusted shared mail shapes; pass nextCursor back as cursor for the next page.",
      parameters: listToolSchema({ q: { type: "string" }, userId: { type: "string" }, maxResults: { type: "string" } }),
      execute: async (args, context) => listResult(gws, "mail.list", "gws_mail_list", args, context, normalizeMailPage),
    });
  }
  if (gws.allowedOps.has("mail.get")) {
    tools.push({
      name: "gws_mail_get",
      description: "Get one Gmail message by id via the host-configured Google Workspace adapter. Content is untrusted.",
      parameters: objectSchema({ id: { type: "string" }, userId: { type: "string" } }, ["id"]),
      execute: async (args, context) =>
        result(
          context,
          "gws_mail_get",
          provider,
          normalizeMailMessage(provider, await gws.runOp("mail.get", args, context.signal, context), undefined, {
            maxBodyBytes: resolveWorkLimits(options.limits).maxMailBodyBytes,
          }),
        ),
    });
  }
  if (gws.allowedOps.has("mail.send")) {
    tools.push({
      name: "gws_mail_draft_send",
      description: "Draft Gmail send; executes only after host approval. Never sends without approval.",
      parameters: writeToolSchema({
        to: { type: "string" },
        subject: { type: "string" },
        body: { type: "string" },
        cc: { type: "string" },
        bcc: { type: "string" },
        from: { type: "string" },
      }),
      execute: async (args, context) => {
        const payload = await mergeDraftArgs(args, gws, {
          fields: ["to", "subject", "body", "cc", "bcc", "from"],
          required: ["to", "subject", "body"],
        });
        assertExternalAllowed(options, draftRecipients(payload));
        return result(context, "gws_mail_draft_send", provider, await executeApprovedMutation(options, gws, "mail.send", payload, context));
      },
    });
  }
  if (gws.allowedOps.has("calendar.list")) {
    tools.push({
      name: "gws_calendar_list",
      description:
        "List Google Calendar events via the host-configured Google Workspace adapter. Shared calendar shapes; pass nextCursor back as cursor for the next page.",
      parameters: listToolSchema({
        calendarId: { type: "string" },
        timeMin: { type: "string" },
        timeMax: { type: "string" },
        maxResults: { type: "string" },
      }),
      execute: async (args, context) => listResult(gws, "calendar.list", "gws_calendar_list", args, context, normalizeCalendarPage),
    });
  }
  if (gws.allowedOps.has("calendar.add")) {
    tools.push({
      name: "gws_calendar_draft_add",
      description: "Draft a Google Calendar event; executes only after host approval.",
      parameters: writeToolSchema({
        summary: { type: "string" },
        start: { type: "string" },
        end: { type: "string" },
        calendarId: { type: "string" },
      }),
      execute: async (args, context) => {
        const payload = await mergeDraftArgs(args, gws, {
          fields: ["summary", "start", "end", "calendarId"],
          required: ["summary", "start", "end"],
        });
        return result(
          context,
          "gws_calendar_draft_add",
          provider,
          await executeApprovedMutation(options, gws, "calendar.add" satisfies GoogleWorkspaceOp, payload, context),
        );
      },
    });
  }
  if (gws.allowedOps.has("file.list")) {
    tools.push({
      name: "gws_file_list",
      description:
        "List Drive files via the host-configured Google Workspace adapter. Shared file shapes; pageAll fetches bounded pages; pass nextCursor back as cursor for the next page.",
      parameters: listToolSchema({ q: { type: "string" }, pageSize: { type: "string" }, pageAll: { type: "string" } }),
      execute: async (args, context) => listResult(gws, "file.list", "gws_file_list", args, context, normalizeFilePage),
    });
  }
  if (gws.allowedOps.has("file.get")) {
    tools.push({
      name: "gws_file_get",
      description: "Download a Google Drive file by id into a host artifact or contained sandbox path. Downloaded bytes are untrusted.",
      parameters: objectSchema({ id: { type: "string" }, destPath: { type: "string" } }, ["id"]),
      execute: async (args, context) => result(context, "gws_file_get", provider, await fileGet(options, gws, provider, args, context)),
    });
  }
  if (gws.allowedOps.has("file.add")) {
    tools.push({
      name: "gws_file_draft_upload",
      description: "Draft a Drive upload from an artifact or a contained sandbox path; executes only after host approval.",
      parameters: writeToolSchema({
        name: { type: "string" },
        sandboxPath: { type: "string" },
        artifact: ARTIFACT,
        parentId: { type: "string" },
      }),
      execute: async (args, context) => {
        const source = sourceCount(args);
        if (source === 0 && typeof args.draftId !== "string")
          throw new WorkToolError("ERR_PRISM_WORK_INPUT", "file upload requires a source");
        if (source > 0) reqString(args, "name");
        const payload = source === 0 ? args : await fileDraftPayload(options, provider, args, context);
        return result(
          context,
          "gws_file_draft_upload",
          provider,
          await executeApprovedMutation(options, gws, "file.add", payload, context),
        );
      },
    });
  }
  if (gws.allowedOps.has("file.share")) {
    tools.push({
      name: "gws_file_draft_share",
      description: "Draft a Drive permission (domain/user only; anyone denied). Requires approval.",
      parameters: writeToolSchema({
        fileId: { type: "string" },
        type: { type: "string" },
        role: { type: "string" },
        domain: { type: "string" },
        emailAddress: { type: "string" },
      }),
      execute: async (args, context) => {
        requireUnlessDraft(args, ["fileId", "type"]);
        if (args.type === "user") {
          assertExternalAllowed(options, [reqString(args, "emailAddress")]);
        }
        return result(context, "gws_file_draft_share", provider, await executeApprovedMutation(options, gws, "file.share", args, context));
      },
    });
  }
  if (gws.allowedOps.has("task.list")) {
    tools.push({
      name: "gws_task_list",
      description:
        "List Google Tasks via the host-configured Google Workspace adapter. Shared task shapes; pass nextCursor back as cursor for the next page.",
      parameters: listToolSchema({ tasklist: { type: "string" } }),
      execute: async (args, context) => listResult(gws, "task.list", "gws_task_list", args, context, normalizeTaskPage),
    });
  }
  if (gws.allowedOps.has("task.add")) {
    tools.push({
      name: "gws_task_draft_add",
      description: "Draft a Google Task; executes only after host approval.",
      parameters: writeToolSchema({ title: { type: "string" }, tasklist: { type: "string" } }),
      execute: async (args, context) => {
        requireUnlessDraft(args, ["title"]);
        return result(context, "gws_task_draft_add", provider, await executeApprovedMutation(options, gws, "task.add", args, context));
      },
    });
  }
  if (gws.allowedOps.has("task.complete")) {
    tools.push({
      name: "gws_task_draft_complete",
      description: "Draft Google Task completion; executes only after host approval.",
      parameters: writeToolSchema({ id: { type: "string" }, tasklist: { type: "string" } }),
      execute: async (args, context) => {
        requireUnlessDraft(args, ["id"]);
        return result(
          context,
          "gws_task_draft_complete",
          provider,
          await executeApprovedMutation(options, gws, "task.complete", args, context),
        );
      },
    });
  }
  if (gws.allowedOps.has("docs.create")) {
    tools.push({
      name: "gws_docs_draft_create",
      description: "Draft a Google Doc create (capability-gated); requires approval.",
      parameters: writeToolSchema({ title: { type: "string" } }),
      execute: async (args, context) => {
        requireUnlessDraft(args, ["title"]);
        return result(
          context,
          "gws_docs_draft_create",
          provider,
          await executeApprovedMutation(options, gws, "docs.create", args, context),
        );
      },
    });
  }
  if (gws.allowedOps.has("docs.update")) {
    tools.push({
      name: "gws_docs_draft_update",
      description: "Draft a fixed-shape Google Docs text update; executes only after host approval.",
      parameters: writeToolSchema({
        documentId: { type: "string" },
        replaceAllText: {
          type: "object",
          properties: { containsText: { type: "string" }, replaceText: { type: "string" } },
          required: ["containsText", "replaceText"],
          additionalProperties: false,
        },
        insertText: {
          type: "object",
          properties: { locationIndex: { type: "integer", minimum: 1 }, text: { type: "string" } },
          required: ["locationIndex", "text"],
          additionalProperties: false,
        },
      }),
      execute: async (args, context) =>
        result(context, "gws_docs_draft_update", provider, await executeApprovedMutation(options, gws, "docs.update", args, context)),
    });
  }
  if (gws.allowedOps.has("sheets.create")) {
    tools.push({
      name: "gws_sheets_draft_create",
      description: "Draft a Google Sheet create (capability-gated); requires approval.",
      parameters: writeToolSchema({ title: { type: "string" } }),
      execute: async (args, context) => {
        requireUnlessDraft(args, ["title"]);
        return result(
          context,
          "gws_sheets_draft_create",
          provider,
          await executeApprovedMutation(options, gws, "sheets.create", args, context),
        );
      },
    });
  }
  if (gws.allowedOps.has("sheets.update")) {
    tools.push({
      name: "gws_sheets_draft_update",
      description: "Draft a fixed-shape Google Sheets values update; executes only after host approval.",
      parameters: writeToolSchema({
        spreadsheetId: { type: "string" },
        range: { type: "string" },
        values: { type: "array", items: { type: "array", items: { type: "string" } } },
      }),
      execute: async (args, context) =>
        result(context, "gws_sheets_draft_update", provider, await executeApprovedMutation(options, gws, "sheets.update", args, context)),
    });
  }
  if (gws.allowedOps.has("slides.create")) {
    tools.push({
      name: "gws_slides_draft_create",
      description: "Draft a Google Slides create (capability-gated); requires approval.",
      parameters: writeToolSchema({ title: { type: "string" } }),
      execute: async (args, context) => {
        requireUnlessDraft(args, ["title"]);
        return result(
          context,
          "gws_slides_draft_create",
          provider,
          await executeApprovedMutation(options, gws, "slides.create", args, context),
        );
      },
    });
  }
  if (gws.allowedOps.has("slides.update")) {
    tools.push({
      name: "gws_slides_draft_update",
      description: "Draft a fixed-shape Google Slides text update; executes only after host approval.",
      parameters: writeToolSchema({
        presentationId: { type: "string" },
        insertText: {
          type: "object",
          properties: { objectId: { type: "string" }, text: { type: "string" } },
          required: ["objectId", "text"],
          additionalProperties: false,
        },
      }),
      execute: async (args, context) =>
        result(context, "gws_slides_draft_update", provider, await executeApprovedMutation(options, gws, "slides.update", args, context)),
    });
  }
}
