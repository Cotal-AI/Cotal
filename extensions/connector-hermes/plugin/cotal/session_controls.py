"""Owner controls on the gateway's operator chat."""
from __future__ import annotations

import os
import shlex
from typing import Any

from gateway.platforms.base import MessageEvent, MessageType

from .commands import operator_commands
from .native import MANAGED_ENV, NativeRefused


async def run(runner: Any, source: Any, frame: dict) -> dict:
    name = frame.get("name")
    args = frame.get("args") or ""
    if name not in ("compact", "resume") or not isinstance(args, str):
        raise NativeRefused("bad-request", "the gateway does not serve this session command")
    if not any(row["target"] == "command" and row["name"] == name for row in operator_commands(runner.config, source)):
        raise NativeRefused("not-found", "Hermes does not offer that command for the operator chat")
    if name == "compact" and args.strip():
        raise NativeRefused("bad-request", "Compact takes no arguments; use /compress for Hermes's compression options")
    if name == "resume":
        try:
            parts = shlex.split(args)
        except ValueError:
            raise NativeRefused("bad-request", "use a session title or an index from /resume") from None
        if {"--all", "--cross-room"}.intersection(parts):
            raise NativeRefused("bad-request", "Resume stays within the operator chat")
    text = f"/{'compress' if name == 'compact' else name} {args}".rstrip()
    event = MessageEvent(text=text, message_type=MessageType.TEXT, source=source)
    # The gateway returns its own response (including a no-op) without publishing it as a model turn.
    handler = runner._handle_compress_command if name == "compact" else runner._handle_resume_command
    output = await handler(event)
    if not isinstance(output, str):
        raise RuntimeError("Hermes did not return a session command result")
    return {"output": output}


def busy_mode(runner: Any, adapter: Any, frame: dict) -> dict:
    if os.environ.get(MANAGED_ENV) != "1":
        raise NativeRefused("failed-precondition", "only a managed gateway serves the busy input option")
    # Hermes 0.19.0 defines the runner fields in gateway/run.py:3040–3041 and reads
    # them at :5856–5857. The adapter defines its field in gateway/platforms/base.py:2467
    # and reads it at :4367. Match the gateway's synchronization at gateway/run.py:7659.
    if not (hasattr(runner, "_busy_input_mode") and hasattr(runner, "_busy_text_mode") and hasattr(adapter, "_busy_text_mode")):
        raise NativeRefused("failed-precondition", "this Hermes build does not expose the busy-input setting")
    if "mode" in frame:
        value = frame["mode"]
        if value not in ("queue", "steer", "interrupt"):
            raise NativeRefused("bad-request", "use queue, steer or interrupt")
        runner._busy_input_mode = value
        runner._busy_text_mode = "queue" if value == "queue" else "interrupt"
        adapter._busy_text_mode = runner._busy_text_mode
    return {"mode": runner._busy_input_mode}
