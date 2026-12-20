import { expect, test } from "bun:test";
import { RunLimitError, SessionNotFoundError } from "@arnilo/prism";
import { hostErrorBody } from "../errors.js";

function recordingLogger() {
  const records: { message: string; data?: Readonly<Record<string, unknown>> }[] = [];
  const log = (message: string, data?: Readonly<Record<string, unknown>>) => void records.push({ message, ...(data ? { data } : {}) });
  return { records, logger: { debug: log, info: log, warn: log, error: log } };
}

test("internal_error_text_is_not_sent: fixed text and a correlation id; the logger gets the original", () => {
  const { records, logger } = recordingLogger();
  const error = new Error("db password=hunter2 at 10.0.0.5", { cause: Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" }) });
  const body = hostErrorBody(error, { logger, context: "test" });
  expect(body.code).toBe("internal_error");
  expect(body.message).toBe("Internal error");
  expect(body.correlationId).toMatch(/^[0-9a-f-]{36}$/);
  expect(JSON.stringify(body)).not.toContain("hunter2");
  expect(records).toHaveLength(1);
  expect(records[0]?.data?.correlationId).toBe(body.correlationId);
  expect(records[0]?.data?.message).toBe("db password=hunter2 at 10.0.0.5");
  expect(String(records[0]?.data?.cause)).toContain("ECONNREFUSED");
});

test("typed_caller_errors_keep_their_text", () => {
  const { records, logger } = recordingLogger();
  class HostError extends Error {
    constructor(
      readonly code: string,
      message: string,
    ) {
      super(message);
    }
  }
  const expose = (error: unknown) => (error instanceof HostError ? { code: error.code, message: error.message } : undefined);
  expect(hostErrorBody(new HostError("invalid_params", "prompt must be a string"), { logger, expose })).toEqual({
    code: "invalid_params",
    message: "prompt must be a string",
  });
  // A typed error whose code is not a caller code is replaced like any other.
  expect(hostErrorBody(new HostError("internal_error", "stack at /srv"), { logger, expose }).message).toBe("Internal error");
  // Kernel limit and session errors are caller errors without an expose hook.
  expect(hostErrorBody(new RunLimitError({ limit: "maxTurns" } as never)).code).toBe("limit");
  expect(hostErrorBody(new SessionNotFoundError("s1")).code).toBe("session_not_found");
  expect(records).toHaveLength(1);
});

test("a throwing logger and a given correlation id", () => {
  const thrower = {
    debug() {},
    info() {},
    warn() {},
    error: () => {
      throw new Error("logger down");
    },
  };
  expect(hostErrorBody("boom", { logger: thrower, correlationId: "c-1", code: "ERR_X" })).toEqual({
    code: "ERR_X",
    message: "Internal error",
    correlationId: "c-1",
  });
});
