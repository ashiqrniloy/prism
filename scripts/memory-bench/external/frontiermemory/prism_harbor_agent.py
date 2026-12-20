"""The Harbor seam for FrontierMemory's task stage (plan 220.1 Task 11).

Harbor runs a trial (the task's containers, the agent, the separate verifier); the Prism agent itself runs in the
adapter's host process (``run.mjs``), which keeps the model credentials: Harbor and the task containers never see them
(several task compose files forward provider keys from the environment into the containers, so the adapter starts
Harbor with a scrubbed environment).

``PrismTaskAgent`` connects to the host's Unix socket (``--ak socket=<path>``), sends the trial's instruction and MCP
servers, then serves the host's requests until it says ``done``:

- ``exec``: a shell command in the agent container (``environment.exec``), as the task's default user;
- ``mcp``: one MCP request to a task server, through ``prism_mcp_client.py`` copied into the container;
- ``upload``: a host folder into the container (the offline oracle replay stages the pinned task's ``solution/``);
- ``done``: the ATIF trajectory (written to the agent log folder, ``/logs/agent/trajectory.json`` in the container, which
  the APEX graders read) and the run's token counts and mechanism counters (``agent_result.metadata.prism``).

Messages are one JSON object per line. The seam never interprets the agent's work; a closed socket without ``done``
fails the trial (an infrastructure failure: no reward, rerun).

    python3 -I prism_harbor_agent.py self-check   # the Harbor API this file relies on
"""

from __future__ import annotations

import asyncio
import base64
import json
import shlex
import sys
from pathlib import Path, PurePosixPath
from typing import Any

MCP_CLIENT = Path(__file__).with_name("prism_mcp_client.py")
REMOTE_MCP_CLIENT = "/tmp/prism-mcp-client.py"
# One line may carry a whole command output or trajectory.
LINE_LIMIT = 64 * 1024 * 1024
# Every exec runs non-interactive: no pager or prompt can wait on a terminal nobody reads (gate M-4.1 run 1: `git log`
# opened /usr/bin/pager in a podman exec and hung 1h42m; Harbor's own exec timeout did not fire under the podman shim).
EXEC_ENV = {"PAGER": "cat", "GIT_PAGER": "cat", "MANPAGER": "cat", "SYSTEMD_PAGER": "", "LESS": "FRX", "GIT_TERMINAL_PROMPT": "0"}
# The host-side bound past the requested timeout: the seam answers even when the environment's own timeout does not fire.
EXEC_GRACE_SEC = 30
DEFAULT_EXEC_SEC = 600


async def bounded_exec(environment: Any, command: str, *, cwd: str | None, timeout_sec: int) -> dict[str, Any]:
    """One exec with :data:`EXEC_ENV`, answered within ``timeout_sec`` plus :data:`EXEC_GRACE_SEC` whatever happens inside."""
    try:
        result = await asyncio.wait_for(
            environment.exec(command, cwd=cwd, env=dict(EXEC_ENV), timeout_sec=timeout_sec), timeout_sec + EXEC_GRACE_SEC
        )
    except asyncio.TimeoutError:
        return {"stdout": "", "stderr": f"command timed out after {timeout_sec}s", "returnCode": 124}
    return {"stdout": result.stdout or "", "stderr": result.stderr or "", "returnCode": result.return_code}

from harbor.agents.base import BaseAgent
from harbor.agents.capabilities import AgentCapabilities
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext


def task_name_of(logs_dir: Path) -> str:
    """The task a trial runs: the folder name of the trial config's ``task.path`` (trial names are truncated)."""
    config = json.loads((logs_dir.parent / "config.json").read_text())
    return PurePosixPath(config["task"]["path"]).name


class PrismTaskAgent(BaseAgent):
    """The Prism agent on a FrontierMemory task, driven from the adapter's host process."""

    # ATIF out; the task's MCP servers are proxied to the host agent (`mcp` requests).
    capabilities = AgentCapabilities(atif=True, mcp_servers=True)

    def __init__(self, logs_dir: Path, model_name: str | None = None, *args: Any, socket: str | None = None, **kwargs: Any) -> None:
        super().__init__(logs_dir, model_name, *args, **kwargs)
        if not socket:
            raise ValueError("PrismTaskAgent needs --ak socket=<path> (the adapter's host socket)")
        self._socket = socket
        self._metadata: dict[str, Any] = {}

    @staticmethod
    def name() -> str:
        return "prism-frontiermemory"

    def version(self) -> str:
        return "0.13.0"

    async def setup(self, environment: BaseEnvironment) -> None:
        if self.mcp_servers:
            await environment.upload_file(MCP_CLIENT, REMOTE_MCP_CLIENT)

    async def _serve(self, request: dict[str, Any], environment: BaseEnvironment) -> dict[str, Any]:
        op = request.get("op")
        if op == "exec":
            timeout = int(request.get("timeoutSec") or DEFAULT_EXEC_SEC)
            return await bounded_exec(environment, request["command"], cwd=request.get("cwd"), timeout_sec=timeout)
        if op == "mcp":
            servers = {server.name: server for server in self.mcp_servers}
            server = servers.get(request.get("server"))
            if server is None or not server.url:
                return {"error": {"message": f"unknown MCP server {request.get('server')!r}"}}
            encoded = base64.b64encode(json.dumps(request.get("params") or {}).encode()).decode()
            command = " ".join(shlex.quote(part) for part in ["python3", REMOTE_MCP_CLIENT, server.url, request["method"], encoded])
            result = await bounded_exec(environment, command, cwd=None, timeout_sec=int(request.get("timeoutSec") or DEFAULT_EXEC_SEC))
            try:
                return json.loads(result["stdout"])
            except json.JSONDecodeError:
                return {"error": {"message": f"MCP client exit {result['returnCode']}: {result['stderr'][-2000:]}"}}
        if op == "upload":
            await environment.upload_dir(request["source"], request["target"])
            return {"ok": True}
        return {"error": {"message": f"unknown op {op!r}"}}

    async def run(self, instruction: str, environment: BaseEnvironment, context: AgentContext) -> None:
        reader, writer = await asyncio.open_unix_connection(self._socket, limit=LINE_LIMIT)
        try:
            start = {
                "op": "start",
                "trial": self.session_id,
                "task": task_name_of(self.logs_dir),
                "instruction": instruction,
                "mcpServers": [{"name": s.name, "transport": s.transport, "url": s.url} for s in self.mcp_servers],
            }
            writer.write((json.dumps(start) + "\n").encode())
            await writer.drain()
            while True:
                line = await reader.readline()
                if not line:
                    raise RuntimeError("the Prism host closed the trial without finishing it")
                request = json.loads(line)
                if request.get("op") == "done":
                    self._finish(request, context)
                    return
                if request.get("op") == "failed":
                    raise RuntimeError(f"the Prism host failed the trial: {request.get('error')}")
                try:
                    response = await self._serve(request, environment)
                except Exception as error:  # noqa: BLE001 - reported to the agent as a tool error
                    response = {"error": {"message": f"{type(error).__name__}: {error}"}}
                writer.write((json.dumps({"id": request.get("id"), **response}) + "\n").encode())
                await writer.drain()
        finally:
            writer.close()

    def _finish(self, done: dict[str, Any], context: AgentContext) -> None:
        trajectory = done.get("trajectory")
        if trajectory is not None:
            self.logs_dir.mkdir(parents=True, exist_ok=True)
            (self.logs_dir / "trajectory.json").write_text(json.dumps(trajectory, indent=2))
        usage = done.get("usage") or {}
        context.n_input_tokens = usage.get("inputTokens")
        context.n_cache_tokens = usage.get("cacheReadTokens")
        context.n_output_tokens = usage.get("outputTokens")
        self._metadata = {"prism": done.get("metadata") or {}}
        context.metadata = {**(context.metadata or {}), **self._metadata}

    def populate_context_post_run(self, context: AgentContext) -> None:
        context.metadata = {**(context.metadata or {}), **self._metadata}


def self_check() -> dict[str, Any]:
    """The Harbor API this seam relies on, asserted against the installed version."""
    import importlib.metadata
    import inspect

    from harbor.agents.base import BaseAgent as Base
    from harbor.environments.base import BaseEnvironment as Env, ExecResult
    from harbor.models.agent.context import AgentContext as Context
    from harbor.models.task.config import MCPServerConfig

    run = inspect.signature(Base.run)
    assert list(run.parameters) == ["self", "instruction", "environment", "context"], run
    exec_ = inspect.signature(Env.exec)
    for name in ("command", "cwd", "env", "timeout_sec"):
        assert name in exec_.parameters, exec_
    assert {"stdout", "stderr", "return_code"} <= set(ExecResult.model_fields), ExecResult.model_fields
    assert {"name", "transport", "url"} <= set(MCPServerConfig.model_fields)
    assert {"n_input_tokens", "n_cache_tokens", "n_output_tokens", "metadata"} <= set(Context.model_fields)
    for method in ("upload_file", "upload_dir"):
        assert callable(getattr(Env, method)), method
    assert "logs_dir" in inspect.signature(Base.__init__).parameters
    return {"ok": True, "harbor": importlib.metadata.version("harbor"), "agentDir": str(PurePosixPath("/logs/agent"))}


if __name__ == "__main__":
    if sys.argv[1:] == ["self-check"]:
        print(json.dumps(self_check()))
    else:
        sys.exit("usage: prism_harbor_agent.py self-check")
