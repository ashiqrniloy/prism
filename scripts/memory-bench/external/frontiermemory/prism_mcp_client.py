"""One MCP request to a task's streamable-HTTP server, from inside the task container (plan 220.1 Task 11).

The Prism task agent runs on the host, but a FrontierMemory task's MCP servers (the AutomationBench, EnterpriseOps and
APEX sidecars) are reachable only on the task's compose network. The Harbor seam copies this file into the agent
container and runs it once per request:

    python3 /tmp/prism-mcp-client.py <url> <method> <base64 JSON params>

It opens a session (``initialize`` and ``notifications/initialized``), sends the one request and prints the JSON-RPC
result (or ``{"error": ...}``) on stdout. Standard library only: the task images carry python3, nothing else is assumed.
"""

from __future__ import annotations

import base64
import json
import sys
import urllib.request

PROTOCOL_VERSION = "2025-06-18"


def post(url: str, payload: dict, session_id: str | None) -> tuple[dict | None, str | None]:
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        "MCP-Protocol-Version": PROTOCOL_VERSION,
    }
    if session_id:
        headers["mcp-session-id"] = session_id
    request = urllib.request.Request(url, data=json.dumps(payload).encode(), headers=headers, method="POST")
    with urllib.request.urlopen(request, timeout=300) as response:
        sid = response.headers.get("mcp-session-id") or session_id
        kind = response.headers.get("content-type", "")
        raw = response.read().decode("utf-8", errors="replace")
    if "id" not in payload:
        return None, sid
    if "text/event-stream" in kind:
        for line in raw.splitlines():
            if line.startswith("data:"):
                message = json.loads(line[5:].strip())
                if message.get("id") == payload["id"]:
                    return message, sid
        raise RuntimeError("no JSON-RPC response in the event stream")
    return json.loads(raw), sid


def main(argv: list[str]) -> int:
    url, method, encoded = argv[1], argv[2], argv[3]
    params = json.loads(base64.b64decode(encoded).decode())
    try:
        hello, sid = post(url, {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
            "protocolVersion": PROTOCOL_VERSION, "capabilities": {},
            "clientInfo": {"name": "prism-frontiermemory", "version": "1.0"}}}, None)
        if hello is None or "error" in hello:
            raise RuntimeError(f"initialize failed: {hello and hello.get('error')}")
        post(url, {"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}}, sid)
        message, _ = post(url, {"jsonrpc": "2.0", "id": 2, "method": method, "params": params}, sid)
        if message is None:
            raise RuntimeError("empty response")
        out = {"error": message["error"]} if "error" in message else {"result": message.get("result")}
    except Exception as error:  # noqa: BLE001 - every failure is reported to the agent as a tool error
        out = {"error": {"message": f"{type(error).__name__}: {error}"}}
    sys.stdout.write(json.dumps(out))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
