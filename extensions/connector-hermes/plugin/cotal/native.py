"""The Hermes seat's native controls (src/native.ts): what the gateway itself holds, read through
Hermes's own registries and session database, and the session metadata writes the owner may make on
a managed profile.

Each read answers native coordinates and plain values. The sidecar turns them into the closed rows
of the agent endpoint, and mints the opaque ids the mesh sees, so a session id, a path or a server
configuration never leaves this socket. Nothing here starts a model, connects a server or reads a
credential.

The functions used are Hermes's own across the supported 0.18 to 0.21 range: ``get_mcp_status``,
the plugin manager's ``list_plugins``, ``get_skill_commands``, the session database's
``list_sessions_rich``, ``get_messages``, ``set_session_title`` and ``set_session_archived``, and the
approval mode reader.
"""
from __future__ import annotations

import json
import os
from importlib.metadata import PackageNotFoundError, version
from typing import Any, Optional

from .commands import operator_skills

# The source the gateway's session store records for a chat on this platform.
SOURCE = "cotal"
# How many sessions one read lists, newest activity first.
SESSIONS_MAX = 1000
# A history row's text crosses the socket with one character more than the endpoint keeps, so the
# sidecar can tell a cut text from one that fits exactly.
TEXT_MAX = 4097
# Set by the launcher only for the profile it wrote: the one place a write may land.
MANAGED_ENV = "COTAL_HERMES_MANAGED"
# The live fork export's format name (resume.py reads it) and its size bound, the Manager's largest
# fork snapshot.
FORK_FORMAT = "cotal-hermes-live-session/1"
FORK_BYTES_MAX = 2 * 1024 * 1024


class NativeRefused(Exception):
    """Hermes would not do it, and nothing was written. ``code`` is the refusal's."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def _db(runner: Any) -> Any:
    """The gateway's own session database, unwrapped from its async door."""
    wrapper = getattr(runner, "_session_db", None)
    db = getattr(wrapper, "_db", wrapper)
    if db is None:
        raise RuntimeError("the gateway has no session database, so its sessions cannot be read")
    return db


def current_session(runner: Any, source: Any) -> Optional[str]:
    """The session the operator chat runs now, without creating one."""
    store = getattr(runner, "session_store", None)
    if store is None:
        return None
    entry = (getattr(store, "_entries", None) or {}).get(runner._session_key_for_source(source))
    return getattr(entry, "session_id", None)


def _owned(db: Any, key: Any) -> dict:
    """The session ``key`` names, when it is one this platform's chats hold."""
    row = db.get_session(key) if isinstance(key, str) and key else None
    if not row or row.get("source") != SOURCE:
        raise NativeRefused("not-found", "the seat's Hermes profile holds no such session")
    return row


def _text(content: Any) -> str:
    """The text of a stored message: the string, or the text parts of a multimodal list."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(str(p.get("text") or "") for p in content if isinstance(p, dict) and p.get("type") == "text" and p.get("text"))
    return ""


def mcp() -> dict:
    """Each MCP server the profile configures, as the gateway's registry reports it now."""
    from tools import mcp_tool

    rows = [
        {
            "key": str(s.get("name")),
            "transport": s.get("transport"),
            "status": s.get("status"),
            "disabled": bool(s.get("disabled")),
            "tools": s.get("tools") if s.get("status") == "connected" else None,
        }
        for s in mcp_tool.get_mcp_status()
    ]
    return {"client": bool(getattr(mcp_tool, "_MCP_AVAILABLE", False)), "rows": rows}


def _plugin_load_failed(plugin: dict) -> bool:
    """In 0.19.0 the registry records both loader errors and skipped plugins in `error`."""
    error = plugin.get("error")
    if plugin.get("enabled") is not False or plugin.get("kind") == "exclusive" or not isinstance(error, str):
        return False
    key = plugin.get("key") or plugin.get("name")
    return error not in (
        "disabled via config",
        f"not enabled in config (run `hermes plugins enable {key}` to activate)",
    )


def extensions(source: Any) -> dict:
    """The gateway's plugins and the skills it knows for the operator platform."""
    from hermes_cli.plugins import get_plugin_manager

    qualified = _qualified_inventory_version()
    rows = [
        {
            "key": f"plugin:{p.get('key') or p.get('name')}",
            "category": "plugin",
            "name": p.get("name"),
            "description": p.get("description") or None,
            "version": p.get("version") or None,
            "enabled": bool(p.get("enabled")),
            "source": p.get("source"),
            **({"loadFailed": True} if qualified and _plugin_load_failed(p) else {}),
        }
        for p in get_plugin_manager().list_plugins()
    ]
    for slash, description, disabled in operator_skills(source):
        rows.append({
            "key": f"skill:{slash}", "category": "skill", "name": slash.lstrip("/"),
            "description": description or None, **({"enabled": False} if disabled else {}),
        })
    return {"rows": rows}


def sessions(runner: Any, source: Any) -> dict:
    """This platform's sessions, archived ones included, newest activity first."""
    db = _db(runner)
    current = current_session(runner, source)
    listed = db.list_sessions_rich(source=SOURCE, limit=SESSIONS_MAX, include_archived=True, order_by_last_active=True)
    return {
        "rows": [
            {
                "key": s["id"],
                "title": s.get("title") or None,
                "updatedAt": s.get("last_active") or s.get("started_at"),
                "archived": bool(s.get("archived")),
                "current": s["id"] == current,
            }
            for s in listed
        ]
    }


def history(runner: Any, key: Any, offset: int, limit: int) -> dict:
    """One page of a session's user and assistant text, oldest first. ``version`` changes whenever
    the session gains or loses a message."""
    db = _db(runner)
    _owned(db, key)
    messages = db.get_messages(key)
    visible = []
    for m in messages:
        text = _text(m.get("content")) if m.get("role") in ("user", "assistant") else ""
        if text:
            visible.append({"key": str(m.get("id")), "role": m["role"], "text": text[:TEXT_MAX], "at": m.get("timestamp")})
    last = messages[-1].get("id") if messages else 0
    return {"total": len(visible), "version": f"{len(messages)}:{last}", "rows": visible[offset:offset + limit]}


def settings(runner: Any, source: Any) -> dict:
    """Project command approvals and the current native agent's applied compression switch."""
    from tools.approval import _get_approval_mode

    rows = [{"setting": "approval-mode", "value": _get_approval_mode()}]
    if managed_inventory_available():
        enabled = _automatic_compression(runner, source)
        if enabled is not None:
            rows.append({"setting": "auto-compression", "value": enabled})
    return {"rows": rows}


def _automatic_compression(runner: Any, source: Any) -> Optional[bool]:
    """Read the same cached AIAgent that the 0.19.0 gateway constructed for this chat."""
    session = current_session(runner, source)
    if session is None:
        return None
    key = runner._session_key_for_source(source)
    with runner._agent_cache_lock:
        entry = runner._agent_cache.get(key)
        if not isinstance(entry, tuple) or len(entry) != 4 or entry[3] != session:
            return None
        agent = entry[0]
        if getattr(agent, "session_id", None) != session:
            return None
        enabled = getattr(agent, "compression_enabled", None)
    return enabled if type(enabled) is bool and current_session(runner, source) == session else None


def _qualified_inventory_version() -> bool:
    """Whether the installed gateway has the measured registry and runtime shapes."""
    try:
        return version("hermes-agent") == "0.19.0"
    except PackageNotFoundError:
        return False


def managed_inventory_available() -> bool:
    """Only the managed 0.19.0 gateway has these qualified session runtime reads."""
    return os.environ.get(MANAGED_ENV) == "1" and _qualified_inventory_version()


def tasks(runner: Any, source: Any) -> dict:
    """A bounded view of this durable session's async delegations, not the gateway's /agents list."""
    if not managed_inventory_available():
        raise NativeRefused("bad-request", "the gateway does not serve native tasks")
    from tools.async_delegation import list_async_delegations

    session = current_session(runner, source)
    if session is None:
        return {"session": None, "rows": []}
    routing_key = runner._session_key_for_source(source)
    rows = []
    states = {"running": "running", "completed": "completed", "success": "completed",
              "error": "failed", "failed": "failed", "interrupted": "stopped"}
    for row in list_async_delegations():
        if row.get("parent_session_id") != session or row.get("session_key") != routing_key:
            continue
        key = row.get("delegation_id")
        status = row.get("status")
        if not isinstance(key, str) or not key or len(key) > 128 or not isinstance(status, str) or len(rows) == 128:
            raise RuntimeError("Hermes returned a malformed or oversized delegation snapshot")
        rows.append({"key": key, "state": states.get(status, "unknown")})
    if current_session(runner, source) != session:
        raise NativeRefused("failed-precondition", "the gateway changed sessions during the task read")
    return {"session": session, "rows": rows}


def checkpoints(runner: Any, source: Any) -> dict:
    """The active transcript's final replies, without opening a session or returning any content."""
    if not managed_inventory_available():
        raise NativeRefused("bad-request", "the gateway does not serve native checkpoints")
    routing_key = runner._session_key_for_source(source)
    running = runner._running_agents
    if routing_key in running:
        raise NativeRefused("failed-precondition", "wait for the Hermes turn to finish")
    session = current_session(runner, source)
    if session is None:
        return {"session": None, "rows": []}
    db = _db(runner)
    _owned(db, session)
    messages = db.get_messages(session, limit=4097)
    if len(messages) > 4096:
        raise RuntimeError("Hermes returned too many active transcript entries")
    rows = []
    pending = False
    for message in messages:
        if message.get("session_id") != session:
            raise RuntimeError("Hermes returned another session's transcript entry")
        role = message.get("role")
        if role == "user":
            pending = True
        elif pending and role == "assistant" and message.get("finish_reason") == "stop" and not message.get("tool_calls"):
            key = message.get("id")
            if type(key) is not int or key <= 0:
                raise RuntimeError("Hermes returned an invalid transcript coordinate")
            rows.append({"key": str(key)})
            pending = False
    if current_session(runner, source) != session or routing_key in runner._running_agents:
        raise NativeRefused("failed-precondition", "the Hermes session changed during the checkpoint read")
    return {"session": session, "rows": rows[-256:][::-1]}


def fork_source(runner: Any, source: Any, directory: Any) -> dict:
    """The operator chat's current session as one exact export for a live fork, read only while no
    turn runs it. The export is the copy ``resume.py`` makes from a session: its row's title and
    model, and the transcript ``get_messages_as_conversation`` returns, with the seat's directory.
    The sidecar takes the digest of these bytes as the fork's revision."""
    if not managed_inventory_available():
        raise NativeRefused("bad-request", "the gateway does not serve a live fork source")
    if not isinstance(directory, str) or not os.path.isabs(directory):
        raise NativeRefused("bad-request", "a live fork source needs the seat's directory")
    routing_key = runner._session_key_for_source(source)
    if routing_key in runner._running_agents:
        raise NativeRefused("failed-precondition", "wait for the Hermes turn to finish")
    session = current_session(runner, source)
    if session is None:
        raise NativeRefused("not-found", "the operator chat has no session to fork")
    db = _db(runner)
    row = _owned(db, session)
    history = db.get_messages_as_conversation(session)
    if not history:
        raise NativeRefused("not-found", "the operator chat's session has no messages to fork")
    export = {
        "format": FORK_FORMAT,
        "cwd": directory,
        "session": session,
        "title": row.get("title") or None,
        "model": row.get("model") or None,
        "messages": history,
    }
    text = json.dumps(export, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    if len(text.encode("utf-8")) > FORK_BYTES_MAX:
        raise NativeRefused("failed-precondition", "the Hermes session is larger than a live fork carries")
    if current_session(runner, source) != session or routing_key in runner._running_agents:
        raise NativeRefused("failed-precondition", "the Hermes session changed during the fork read")
    return {"session": session, "snapshot": text}


def read(runner: Any, source: Any, frame: dict) -> dict:
    kind = frame.get("kind")
    if kind == "checkpoints":
        return checkpoints(runner, source)
    if kind == "tasks":
        return tasks(runner, source)
    if kind == "mcp":
        return mcp()
    if kind == "extensions":
        return extensions(source)
    if kind == "sessions":
        return sessions(runner, source)
    if kind == "history":
        return history(runner, frame.get("key"), int(frame.get("offset") or 0), int(frame.get("limit") or 20))
    if kind == "settings":
        return settings(runner, source)
    raise NativeRefused("bad-request", f"the seat reads no native {kind!r}")


def act(runner: Any, source: Any, frame: dict) -> dict:
    """Rename, archive or unarchive one of this platform's sessions on the managed profile, and
    answer what Hermes holds afterwards. Refusals write nothing."""
    if os.environ.get(MANAGED_ENV) != "1":
        raise NativeRefused("failed-precondition", "this seat runs the operator's own Hermes profile, which the connector does not edit")
    db = _db(runner)
    key = frame.get("key")
    _owned(db, key)
    action = frame.get("action")
    if action == "rename":
        title = frame.get("title")
        if not isinstance(title, str):
            raise NativeRefused("bad-request", "a session title is text")
        try:
            clean = db.sanitize_title(title)
        except ValueError as e:
            raise NativeRefused("bad-request", str(e)) from None
        if clean != title:
            raise NativeRefused("bad-request", "Hermes would store this title differently; use a title without control characters, edge spaces or repeated spaces")
        try:
            db.set_session_title(key, title)
        except ValueError:
            # Hermes's own message names the other session's id, which stays on this side.
            raise NativeRefused("failed-precondition", "another session of this profile already has this title") from None
        return {"title": db.get_session_title(key)}
    if action == "archive":
        archived = frame.get("archived") is True
        if archived and key == current_session(runner, source):
            raise NativeRefused("failed-precondition", "the operator chat runs this session now")
        db.set_session_archived(key, archived)
        return {"archived": bool((db.get_session(key) or {}).get("archived"))}
    raise NativeRefused("bad-request", f"the seat carries out no native {action!r}")
