import type { JsonObject } from "@arnilo/prism";
import { EVENT_TIME } from "./calendar-body.js";
import { ARTIFACT, requireUnlessDraft } from "./tool-helpers.js";
import type { Microsoft365Op } from "./types.js";
import { ATTENDEES, eventUpdatePayload, targetField, targetPayload, uploadPayload } from "./write-rows.js";
import { argsPayload, mergedPayload, type WriteToolSpec } from "./write-tool.js";

const STRING = { type: "string" } as const;
/** Anything but the plain-text type is shown to the outbound check as HTML too; the adapters refuse an unknown type. */
const isHtml = ({ bodyContentType }: JsonObject) => bodyContentType !== undefined && bodyContentType !== "Text";

/** The Microsoft 365 write tools, one row per operation. */
export const M365_WRITE_TOOLS: readonly WriteToolSpec<Microsoft365Op>[] = [
  {
    name: "m365_mail_draft_send",
    description: "Create a mail draft for approval, then send only when host approval gate allows. Never sends without approval.",
    op: "mail.send",
    outbound: { subject: "subject", text: ["bodyContents"], html: isHtml },
    sendsToRecipients: true,
    properties: { to: STRING, subject: STRING, bodyContents: STRING, cc: STRING, bcc: STRING, bodyContentType: STRING },
    build: mergedPayload({
      fields: ["to", "subject", "bodyContents", "cc", "bcc", "bodyContentType"],
      required: ["to", "subject", "bodyContents"],
    }),
  },
  {
    name: "m365_mail_draft_reply",
    description:
      "Draft a reply to an Outlook message by messageId; executes only after host approval. It goes to the message's Reply-To addresses, or else its sender, and to nobody else. The recipients are fixed when the draft is made and are not arguments.",
    op: "mail.reply",
    readsTarget: "once",
    outbound: { subject: "subject", text: ["bodyContents"], html: isHtml },
    sendsToRecipients: true,
    properties: { messageId: STRING, bodyContents: STRING, bodyContentType: STRING },
    build: targetPayload({ op: "mail.reply", id: "messageId", fields: ["bodyContents", "bodyContentType"], required: ["bodyContents"] }),
  },
  {
    name: "m365_calendar_draft_add",
    description: "Draft a calendar event, with guests in attendees who get an invitation; executes only after host approval.",
    op: "calendar.add",
    outbound: { subject: "subject" },
    properties: { subject: STRING, start: EVENT_TIME, end: EVENT_TIME, attendees: ATTENDEES, calendarName: STRING, calendarId: STRING },
    target: targetField(["calendarName", "calendarId"], "the default calendar"),
    build: mergedPayload({
      fields: ["subject", "start", "end", "attendees", "calendarName", "calendarId"],
      required: ["subject", "start", "end"],
    }),
  },
  {
    name: "m365_calendar_draft_update",
    description:
      "Draft a change to an Outlook calendar event; executes only after host approval. Fields left out stay as they are. attendees replaces the whole guest list, so name everyone who should stay. A guest or room that stays keeps its answer. The provider notifies guests.",
    op: "calendar.update",
    readsTarget: "recheck",
    outbound: { subject: "subject" },
    properties: { eventId: STRING, subject: STRING, start: EVENT_TIME, end: EVENT_TIME, attendees: ATTENDEES },
    target: targetField(["eventId"]),
    build: eventUpdatePayload({ op: "calendar.update", id: "eventId", fields: ["subject", "start", "end", "attendees"] }),
  },
  {
    name: "m365_calendar_draft_delete",
    description:
      "Draft the deletion of an Outlook calendar event; executes only after host approval. The provider tells the guests it is cancelled.",
    op: "calendar.delete",
    readsTarget: "recheck",
    outbound: {},
    properties: { eventId: STRING },
    target: targetField(["eventId"]),
    build: targetPayload({ op: "calendar.delete", id: "eventId", fields: [] }),
  },
  {
    name: "m365_file_draft_upload",
    description: "Draft a file upload from an artifact or a contained sandbox path; executes only after host approval.",
    op: "file.add",
    outbound: {},
    properties: { folderUrl: STRING, sandboxPath: STRING, artifact: ARTIFACT, name: STRING, siteUrl: STRING },
    target: targetField(["folderUrl"]),
    build: uploadPayload("folderUrl"),
  },
  {
    name: "m365_file_draft_copy",
    description: "Draft a Microsoft 365 file copy; executes only after host approval.",
    op: "file.copy",
    outbound: {},
    properties: { webUrl: STRING, sourceUrl: STRING, targetUrl: STRING },
    target: targetField(["targetUrl"]),
    build: argsPayload(["webUrl", "sourceUrl", "targetUrl"]),
  },
  {
    name: "m365_file_draft_share",
    description: "Draft an organization-scoped sharing link; anonymous scope denied. Requires approval.",
    op: "file.share",
    outbound: {},
    sendsToRecipients: true,
    properties: { webUrl: STRING, fileUrl: STRING, fileId: STRING, type: STRING },
    target: () => "the whole organization",
    build: ({ args }) => {
      requireUnlessDraft(args, ["webUrl", "type"]);
      return { ...args, scope: "organization" };
    },
  },
  {
    name: "m365_todo_draft_add",
    description: "Draft a To Do task; executes only after host approval (capability-gated).",
    op: "todo.add",
    outbound: { subject: "title" },
    properties: { title: STRING, listName: STRING, listId: STRING },
    target: targetField(["listName", "listId"], "the default list"),
    build: argsPayload(["title"]),
  },
  {
    name: "m365_todo_draft_complete",
    description: "Draft To Do completion; executes only after host approval (capability-gated).",
    op: "todo.complete",
    outbound: "none",
    properties: { id: STRING, listName: STRING, listId: STRING },
    target: targetField(["id"]),
    build: argsPayload(["id"]),
  },
];
