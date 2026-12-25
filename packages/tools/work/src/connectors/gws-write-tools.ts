import { reqString } from "./args.js";
import { EVENT_TIME } from "./calendar-body.js";
import { ARTIFACT, requireUnlessDraft } from "./tool-helpers.js";
import type { GoogleWorkspaceOp } from "./types.js";
import { ATTENDEES, eventUpdatePayload, targetField, targetPayload, uploadPayload } from "./write-rows.js";
import { argsPayload, mergedPayload, type WriteToolSpec } from "./write-tool.js";

const STRING = { type: "string" } as const;

/** The Google Workspace write tools, one row per operation. */
export const GWS_WRITE_TOOLS: readonly WriteToolSpec<GoogleWorkspaceOp>[] = [
  {
    name: "gws_mail_draft_send",
    description: "Draft Gmail send; executes only after host approval. Never sends without approval.",
    op: "mail.send",
    outbound: { subject: "subject", text: ["body"] },
    sendsToRecipients: true,
    properties: { to: STRING, subject: STRING, body: STRING, cc: STRING, bcc: STRING, from: STRING },
    build: mergedPayload({ fields: ["to", "subject", "body", "cc", "bcc", "from"], required: ["to", "subject", "body"] }),
  },
  {
    name: "gws_mail_draft_reply",
    description:
      "Draft a reply to a Gmail message by messageId; executes only after host approval. It goes to the message's Reply-To addresses, or else its sender, and to nobody else. The recipients are fixed when the draft is made and are not arguments.",
    op: "mail.reply",
    readsTarget: "once",
    outbound: { subject: "subject", text: ["body"] },
    sendsToRecipients: true,
    properties: { messageId: STRING, body: STRING },
    build: targetPayload({ op: "mail.reply", id: "messageId", fields: ["body"], required: ["body"] }),
  },
  {
    name: "gws_calendar_draft_add",
    description: "Draft a Google Calendar event, with guests in attendees who get an invitation; executes only after host approval.",
    op: "calendar.add",
    outbound: { subject: "summary" },
    properties: { summary: STRING, start: EVENT_TIME, end: EVENT_TIME, attendees: ATTENDEES, calendarId: STRING },
    target: targetField(["calendarId"], "the primary calendar"),
    build: mergedPayload({ fields: ["summary", "start", "end", "attendees", "calendarId"], required: ["summary", "start", "end"] }),
  },
  {
    name: "gws_calendar_draft_update",
    description:
      "Draft a change to a Google calendar event; executes only after host approval. Fields left out stay as they are. attendees replaces the whole guest list, so name everyone who should stay. A guest or room that stays keeps its answer. The provider notifies guests.",
    op: "calendar.update",
    readsTarget: "recheck",
    outbound: { subject: "summary" },
    properties: { eventId: STRING, calendarId: STRING, summary: STRING, start: EVENT_TIME, end: EVENT_TIME, attendees: ATTENDEES },
    target: targetField(["eventId"]),
    build: eventUpdatePayload({
      op: "calendar.update",
      id: "eventId",
      locate: ["calendarId"],
      fields: ["summary", "start", "end", "attendees"],
    }),
  },
  {
    name: "gws_calendar_draft_delete",
    description:
      "Draft the deletion of a Google calendar event; executes only after host approval. The provider tells the guests it is cancelled.",
    op: "calendar.delete",
    readsTarget: "recheck",
    outbound: {},
    properties: { eventId: STRING, calendarId: STRING },
    target: targetField(["eventId"]),
    build: targetPayload({ op: "calendar.delete", id: "eventId", locate: ["calendarId"], fields: [] }),
  },
  {
    name: "gws_file_draft_upload",
    description: "Draft a Drive upload from an artifact or a contained sandbox path; executes only after host approval.",
    op: "file.add",
    outbound: {},
    properties: { name: STRING, sandboxPath: STRING, artifact: ARTIFACT, parentId: STRING },
    target: targetField(["parentId"], "My Drive"),
    build: uploadPayload("name"),
  },
  {
    name: "gws_file_draft_share",
    description: "Draft a Drive permission (domain/user only; anyone denied). Requires approval.",
    op: "file.share",
    outbound: {},
    sendsToRecipients: true,
    properties: { fileId: STRING, type: STRING, role: STRING, domain: STRING, emailAddress: STRING },
    target: targetField(["fileId"]),
    build: ({ args }) => {
      requireUnlessDraft(args, ["fileId", "type"]);
      if (args.type === "user") reqString(args, "emailAddress");
      if (args.type === "domain") reqString(args, "domain");
      return args;
    },
  },
  {
    name: "gws_task_draft_add",
    description: "Draft a Google Task; executes only after host approval.",
    op: "task.add",
    outbound: { subject: "title" },
    properties: { title: STRING, tasklist: STRING },
    target: targetField(["tasklist"], "the default list"),
    build: argsPayload(["title"]),
  },
  {
    name: "gws_task_draft_complete",
    description: "Draft Google Task completion; executes only after host approval.",
    op: "task.complete",
    outbound: "none",
    properties: { id: STRING, tasklist: STRING },
    target: targetField(["id"]),
    build: argsPayload(["id"]),
  },
  {
    name: "gws_docs_draft_create",
    description: "Draft a Google Doc create (capability-gated); requires approval.",
    op: "docs.create",
    outbound: { subject: "title" },
    properties: { title: STRING },
    target: () => "a new document",
    build: argsPayload(["title"]),
  },
  {
    name: "gws_docs_draft_update",
    description: "Draft a fixed-shape Google Docs text update; executes only after host approval.",
    op: "docs.update",
    outbound: { text: ["replaceAllText", "insertText"] },
    properties: {
      documentId: STRING,
      replaceAllText: {
        type: "object",
        properties: { containsText: STRING, replaceText: STRING },
        required: ["containsText", "replaceText"],
        additionalProperties: false,
      },
      insertText: {
        type: "object",
        properties: { locationIndex: { type: "integer", minimum: 1 }, text: STRING },
        required: ["locationIndex", "text"],
        additionalProperties: false,
      },
    },
    target: targetField(["documentId"]),
    build: argsPayload(),
  },
  {
    name: "gws_sheets_draft_create",
    description: "Draft a Google Sheet create (capability-gated); requires approval.",
    op: "sheets.create",
    outbound: { subject: "title" },
    properties: { title: STRING },
    target: () => "a new spreadsheet",
    build: argsPayload(["title"]),
  },
  {
    name: "gws_sheets_draft_update",
    description: "Draft a fixed-shape Google Sheets values update; executes only after host approval.",
    op: "sheets.update",
    outbound: { text: ["values"] },
    properties: {
      spreadsheetId: STRING,
      range: STRING,
      values: { type: "array", items: { type: "array", items: STRING } },
    },
    target: targetField(["spreadsheetId"]),
    build: argsPayload(),
  },
  {
    name: "gws_slides_draft_create",
    description: "Draft a Google Slides create (capability-gated); requires approval.",
    op: "slides.create",
    outbound: { subject: "title" },
    properties: { title: STRING },
    target: () => "a new presentation",
    build: argsPayload(["title"]),
  },
  {
    name: "gws_slides_draft_update",
    description: "Draft a fixed-shape Google Slides text update; executes only after host approval.",
    op: "slides.update",
    outbound: { text: ["insertText"] },
    properties: {
      presentationId: STRING,
      insertText: {
        type: "object",
        properties: { objectId: STRING, text: STRING },
        required: ["objectId", "text"],
        additionalProperties: false,
      },
    },
    target: targetField(["presentationId"]),
    build: argsPayload(),
  },
];
