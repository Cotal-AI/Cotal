"""Read the managed gateway on its event loop while the sidecar fences new inputs."""
import json
import os
from collections.abc import Mapping, Set
from pathlib import Path
from typing import Any


def _cron_refusal(home: Path) -> str | None:
    # Hermes's scheduler is independent of the platform adapter. Even a disabled job may be
    # re-enabled without a mesh turn, so only an empty store is safe to sleep.
    try:
        jobs = json.loads((home / "cron" / "jobs.json").read_text())
    except FileNotFoundError:
        return None
    except (OSError, ValueError):
        return "the Hermes cron job store could not be read"
    rows = jobs.get("jobs") if isinstance(jobs, dict) else jobs
    if not isinstance(rows, list):
        return "the Hermes cron job store is not recognized"
    return "the Hermes gateway has scheduled jobs" if rows else None


def _background_refusal() -> str | None:
    try:
        from tools.async_delegation import list_async_delegations
    except ModuleNotFoundError as error:
        return None if error.name == "tools.async_delegation" else "the Hermes gateway's background work could not be checked"
    terminal = {"completed", "success", "error", "failed", "interrupted"}
    if any(row.get("status") not in terminal for row in list_async_delegations()):
        return "the Hermes gateway has background work that can start a turn"
    return None


def _command_running() -> bool | None:
    """Whether a command of the agent's terminal goes on outside a turn. It ends with the gateway. None: not known."""
    try:
        from tools.process_registry import process_registry

        return any(row.get("status") == "running" for row in process_registry.list_sessions())
    except Exception:  # noqa: BLE001 - another Hermes release may keep its commands elsewhere
        return None


def gateway_idle(adapter: Any) -> dict:
    def refuse(reason: str) -> dict:
        return {"idle": False, "reason": reason}

    if os.environ.get("COTAL_HERMES_DURABLE_PROFILE") != "1":
        return refuse("this Hermes profile does not support sleep")
    runner = adapter.gateway_runner
    active = getattr(adapter, "_active_sessions", None)
    running = getattr(runner, "_running_agents", None)
    pending = getattr(adapter, "_pending_messages", None)
    platforms = getattr(runner, "adapters", None)
    if not isinstance(active, (Mapping, Set)) or not all(isinstance(value, Mapping) for value in (running, pending, platforms)):
        return refuse("this Hermes gateway does not expose its chat queues and platforms")
    if any(other is not adapter for other in platforms.values()):
        return refuse("the Hermes gateway has another platform that can start turns")
    if adapter._busy or active or running or pending or adapter._session_control.locked():
        return refuse("a Hermes chat has a turn running or a message waiting")
    reason = _cron_refusal(Path(os.environ["HERMES_HOME"])) or _background_refusal()
    if reason:
        return refuse(reason)
    command = _command_running()
    if command:
        return refuse("a background command is running")
    return {"idle": True, "background": "unknown" if command is None else "none"}
