"""podman-compose with an idempotent re-merge (plan 220.1 Task 11).

Harbor 0.24.0 passes a task's ``docker-compose.yaml`` twice to podman-compose 1.x (first, to anchor relative build
contexts; again, at its place in the merge order), and podman-compose extends list values on merge, so a sidecar's
``healthcheck.test`` doubles (``["CMD", "curl", ..., "CMD", "curl", ...]``), never passes, and the trial hangs at
``podman wait --condition=healthy``. Here merging a list into an equal list is a no-op; lists from different files still
extend as podman-compose does.

Harbor also spells ``exec``'s no-TTY flag the Compose V2 way (``--no-TTY``, for a task's egress-control network
policy); podman-compose knows only ``-T``, so the argument is translated. ``shim/podman-compose`` runs this file with
the locked venv's Python.
"""

from __future__ import annotations

import sys
from typing import Any

import podman_compose

_rec_merge_one = podman_compose.rec_merge_one


def rec_merge_one(target: dict[str, Any], source: dict[str, Any]) -> dict[str, Any]:
    if isinstance(target, dict) and isinstance(source, dict):
        same = {key for key, value in source.items() if isinstance(value, list) and target.get(key) == value}
        if same:
            source = {key: value for key, value in source.items() if key not in same}
    return _rec_merge_one(target, source)


# rec_merge_one recurses through the module global, so nested lists (healthcheck.test) take this path too.
podman_compose.rec_merge_one = rec_merge_one


def compose_argv(argv: list[str]) -> list[str]:
    """Compose V2 spellings podman-compose does not accept, translated."""
    return ["-T" if arg == "--no-TTY" else arg for arg in argv]


if __name__ == "__main__":
    sys.argv[1:] = compose_argv(sys.argv[1:])
    sys.exit(podman_compose.main())
