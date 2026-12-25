import { ignore } from "@arnilo/prism/util";
import type { Client, Transport } from "@modelcontextprotocol/client";
import { McpBridgeClosedError, McpBridgeError } from "./types.js";

/** One live client connection, shared by everything a bridge offers over it (tools, resources, prompts). */
export interface McpConnection {
  readonly client: Client;
  readonly transport: Transport;
  readonly serverId: string;
  closed: boolean;
  /** Drops what the bridge holds from the server. */
  readonly reset: () => void;
  readonly onConnectionLost?: (error: unknown) => void;
}

/**
 * Reports the server going away. A stdio child that exits closes the transport, which lands here, so `closed`
 * turns true. An explicit close sets `closed` first and is never reported as a drop.
 */
export function watchConnection(connection: McpConnection): void {
  const { client } = connection;
  const previous = client.onclose;
  client.onclose = () => {
    previous?.();
    dropConnection(connection, new McpBridgeError(`MCP server "${connection.serverId}" closed the connection`));
  };
}

export async function closeConnection(connection: McpConnection): Promise<void> {
  if (connection.closed) return;
  connection.closed = true;
  connection.reset();
  try {
    await connection.client.close();
  } catch (error) {
    ignore("mcp client shutdown is best effort; the client may already be closed")(error);
  }
  try {
    await connection.transport.close();
  } catch (error) {
    ignore("mcp transport shutdown is best effort; the transport may already be closed")(error);
  }
}

const LOST_CODE =
  /^(CONNECTION_CLOSED|NOT_CONNECTED|ECONNREFUSED|ECONNRESET|EPIPE|ENOTFOUND|EHOSTUNREACH|ConnectionRefused|ConnectionClosed|UND_ERR_SOCKET)$/;
const LOST_MESSAGE = /^(Not connected|Connection closed|fetch failed)$|Unable to connect/;

/**
 * Whether a request error means the connection is gone: the SDK's closed or not-connected errors, an HTTP 404
 * (the server dropped the session), or a network failure. A request timeout or a server error is not a drop.
 */
function isConnectionLostError(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 4; current = (current as { cause?: unknown }).cause, depth += 1) {
    const value = current as { readonly code?: unknown; readonly status?: unknown; readonly message?: unknown };
    if (value.status === 404) return true;
    // A numeric code is a JSON-RPC error: the server answered, so its message says nothing about the connection.
    if (typeof value.code === "number") return false;
    if (typeof value.code === "string" && LOST_CODE.test(value.code)) return true;
    if (typeof value.message === "string" && LOST_MESSAGE.test(value.message)) return true;
  }
  return false;
}

/** A failed request that shows the connection is gone closes the bridge and reports the drop. */
export function noteConnectionError(connection: McpConnection, error: unknown): void {
  if (isConnectionLostError(error)) dropConnection(connection, error);
}

/** Closes the bridge after a drop and notifies once; a bridge Prism closed itself is never reported. */
function dropConnection(connection: McpConnection, error: unknown): void {
  if (connection.closed) return;
  void closeConnection(connection);
  try {
    connection.onConnectionLost?.(error);
  } catch (listenerError) {
    ignore("the listener owns its failures")(listenerError);
  }
}

export function assertOpen(connection: McpConnection): void {
  if (connection.closed) throw new McpBridgeClosedError();
}
