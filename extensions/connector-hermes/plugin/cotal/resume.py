"""Fork a Hermes session for ``cotal spawn --resume`` (launcher side), and seed each mesh chat from
that fork (adapter side).

Hermes' own fork is the gateway's ``/branch``: a new session row whose messages are copied from the
current one, with ``_branched_from`` in its model config. This module does the same copy in two
steps, because the source lives in the operator's profile and the seat runs in its own:

  1. ``fork`` (run by the launcher before the seat joins the mesh) opens the operator's
     ``state.db`` read-only, copies the named session into a new session in the seat's
     ``state.db``, and publishes ``cotal-resume.json`` next to it. The source is only read.
  2. ``seed_chat`` (called by the adapter) gives each mesh chat whose session does not descend from
     that fork a branch of it, the way ``/branch`` does, so the chat's first turn carries the source
     context.

Standalone on purpose: the launcher runs this file as a script, outside the plugin package.
"""
from __future__ import annotations

import hashlib
import inspect
import json
import os
import sqlite3
import stat
import sys
import uuid
from datetime import datetime
from importlib.metadata import version
from pathlib import Path
from typing import Any
from urllib.parse import quote

MARKER = "cotal-resume.json"
SOURCE_CHANGED = "the Hermes saved session changed; list it again"
DESTINATION_OWNED = "this Hermes seat already holds a database; choose a fresh name"
SOURCE_ROWS_MAX = 1024
SOURCE_BYTES_MAX = 4 * 1024 * 1024


def _new_session_id() -> str:
    # Hermes' own shape for a session id (gateway /branch, SessionStore).
    return f"{datetime.now().strftime('%Y%m%d_%H%M%S')}_{uuid.uuid4().hex[:6]}"


def _copy_messages(db: Any, session_id: str, history: list) -> None:
    """Append ``history`` to ``session_id`` with the fields gateway ``/branch`` carries. Unlike
    ``/branch`` a failed row raises: a fork that silently dropped a message would be a truncated
    transcript presented as the source. Hermes before 0.19 stores no ``api_content`` sidecar, so
    there is none to carry and its ``append_message`` takes none."""
    sidecar = None
    if "api_content" in inspect.signature(db.append_message).parameters:
        from agent.turn_context import extract_api_content_sidecar as sidecar
    for msg in history:
        db.append_message(
            session_id=session_id,
            role=msg.get("role", "user"),
            content=msg.get("content"),
            tool_name=msg.get("tool_name") or msg.get("name"),
            tool_calls=msg.get("tool_calls"),
            tool_call_id=msg.get("tool_call_id"),
            finish_reason=msg.get("finish_reason"),
            reasoning=msg.get("reasoning"),
            reasoning_content=msg.get("reasoning_content"),
            reasoning_details=msg.get("reasoning_details"),
            codex_reasoning_items=msg.get("codex_reasoning_items"),
            codex_message_items=msg.get("codex_message_items"),
            **({"api_content": sidecar(msg)} if sidecar else {}),
        )


def _fork_title(db: Any, title: str) -> str:
    """The fork's title in the seat's database: the source's own, which Hermes already held to its
    length bound. When an earlier fork there holds it (the operator removed the marker to fork
    again), the next free ``#N`` the way ``/branch`` numbers a branch, with the title cut so the
    number still fits ``MAX_TITLE_LENGTH``. The marker keeps the source title whole."""
    if not db.get_session_by_title(title):
        return title
    base, _, n = db.get_next_title_in_lineage(title).rpartition(" #")
    n = int(n)
    while True:
        name = f"{base[: db.MAX_TITLE_LENGTH - len(str(n)) - 2].rstrip()} #{n}"
        if not db.get_session_by_title(name):
            return name
        n += 1


def _source_identity(path: Path) -> tuple[Path, str]:
    resolved = path.resolve(strict=True)
    record = resolved.stat()
    if not stat.S_ISREG(record.st_mode) or record.st_uid != os.geteuid():
        raise LookupError(SOURCE_CHANGED)
    identity = json.dumps([str(resolved), record.st_dev, record.st_ino]).encode()
    return resolved, hashlib.sha256(identity).hexdigest()


def _revision(src: Any, source_id: str, row: dict) -> str:
    revision = hashlib.sha256()
    size = 0

    def add(data: dict) -> None:
        nonlocal size
        encoded = json.dumps(data, sort_keys=True, default=lambda blob: {"hex": blob.hex()}).encode()
        size += len(encoded)
        if size > SOURCE_BYTES_MAX:
            raise LookupError(SOURCE_CHANGED)
        revision.update(encoded)
        revision.update(b"\n")

    add(row)
    active = False
    rows = src._conn.execute("SELECT * FROM messages WHERE session_id = ? ORDER BY id LIMIT ?", (source_id, SOURCE_ROWS_MAX + 1))
    for i, message in enumerate(rows):
        if i >= SOURCE_ROWS_MAX:
            raise LookupError(SOURCE_CHANGED)
        active = active or message["active"] == 1
        add(dict(message))
    if not active:
        raise LookupError(SOURCE_CHANGED)
    return revision.hexdigest()


def read_bound_source(source_home: str, source_id: str, cwd: str, approved: dict | None = None) -> tuple[dict, dict, list]:
    """Read an exact directory and revision in the same SQLite snapshot as the copied transcript."""
    from hermes_state import SessionDB

    if sys.platform != "linux" or version("hermes-agent") != "0.19.0":
        raise LookupError("this Hermes build does not support a bound saved-session fork")
    if not Path(cwd).is_absolute():
        raise LookupError(SOURCE_CHANGED)
    path = Path(source_home) / "state.db"
    try:
        resolved, store = _source_identity(path)
        if approved is not None and approved.get("store") != store:
            raise LookupError(SOURCE_CHANGED)
        # SessionDB builds a file URI internally. Encode the filename before handing it over.
        src = SessionDB(db_path=quote(str(resolved), safe="/"), read_only=True)
        try:
            src._conn.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, SOURCE_BYTES_MAX)
            src._conn.execute("BEGIN")
            row = src.get_session(source_id)
            if not row or row.get("cwd") != cwd:
                raise LookupError(SOURCE_CHANGED)
            binding = {"cwd": cwd, "store": store, "revision": _revision(src, source_id, row)}
            if approved is not None and binding != approved:
                raise LookupError(SOURCE_CHANGED)
            history = src.get_messages_as_conversation(source_id)
            if not history or _source_identity(path) != (resolved, store):
                raise LookupError(SOURCE_CHANGED)
            return binding, row, history
        finally:
            src.close()
    except (OSError, sqlite3.Error) as exc:
        raise LookupError(SOURCE_CHANGED) from exc


def fork(source_home: str, source_id: str, seat_home: str, approved: dict | None = None) -> dict:
    """Fork ``source_id`` from ``source_home`` into ``seat_home``, or return the seat's existing
    explicit fork. A bound fork must open the approved source and cannot reuse an old destination."""
    from hermes_state import SessionDB

    seat = Path(seat_home)
    marker_path = seat / MARKER
    destination = seat / "state.db"
    if approved is not None and (destination.exists() or destination.is_symlink() or marker_path.exists() or marker_path.is_symlink()):
        raise LookupError(DESTINATION_OWNED)
    if marker_path.exists():
        # A relaunch continues the seat's own fork and does not read the source again, so the
        # fork outlives the source it came from.
        try:
            marker = json.loads(marker_path.read_text())
        except ValueError as e:
            raise LookupError(f"{marker_path} is not valid JSON ({e}); remove it to fork again") from None
        if marker.get("source") != source_id:
            raise LookupError(
                f"this seat already forked Hermes session {marker.get('source')!r}, not {source_id!r}; "
                "spawn the resume under a new name"
            )
        db = SessionDB(db_path=seat / "state.db")
        try:
            if not db.get_messages_as_conversation(marker["fork"]):
                raise LookupError(f"this seat's fork {marker['fork']!r} of {source_id!r} has no messages in {seat / 'state.db'}")
        finally:
            db.close()
        return {**marker, "created": False}

    if approved is not None:
        _, row, history = read_bound_source(source_home, source_id, approved["cwd"], approved)
        title = row.get("title")
    else:
        source_db = Path(source_home) / "state.db"
        if not source_db.is_file():
            raise LookupError(f"cannot resume Hermes session {source_id!r}: {source_db} does not exist")
        src = SessionDB(db_path=source_db, read_only=True)
        try:
            row = src.get_session(source_id)
            history = src.get_messages_as_conversation(source_id) if row else []
            title = src.get_session_title(source_id) if row else None
        finally:
            src.close()
        if not row:
            raise LookupError(f"cannot resume Hermes session {source_id!r}: no such session in {source_db}")
        if not history:
            raise LookupError(f"cannot resume Hermes session {source_id!r}: it has no messages in {source_db}")

    if approved is not None:
        try:
            destination.touch(mode=0o600, exist_ok=False)
        except FileExistsError:
            raise LookupError(DESTINATION_OWNED) from None
    fork_id = _new_session_id()
    db = SessionDB(db_path=destination)
    try:
        db.create_session(
            session_id=fork_id,
            source="cotal",
            model=row.get("model"),
            # The parent lives in another profile's database, so it cannot be parent_session_id
            # (a foreign key into this one). The provenance rides model_config, as /branch does.
            model_config={"_branched_from": source_id, "_cotal_source_home": str(source_home)},
        )
        _copy_messages(db, fork_id, history)
        if title:
            db.set_session_title(fork_id, _fork_title(db, title))
    finally:
        db.close()

    digest = hashlib.sha256(json.dumps(history, sort_keys=True, default=str).encode()).hexdigest()
    marker = {"source": source_id, "fork": fork_id, "title": title, "messages": len(history), "transcriptSha256": digest}
    # Published by rename after the fork is committed, so a torn write never leaves a marker that
    # names a fork, or parses to nothing.
    tmp = marker_path.with_name(f".{MARKER}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(marker))
    os.replace(tmp, marker_path)
    return {**marker, "created": True}


def _descends_from(db: Any, session_id: str, fork_id: str) -> bool:
    """Whether ``session_id`` is ``fork_id`` or follows it through ``parent_session_id``: a branch
    ``seed_chat`` made, or a session Hermes split off one when it compressed the context."""
    seen = set()
    while session_id and session_id not in seen:
        if session_id == fork_id:
            return True
        seen.add(session_id)
        row = db.get_session(session_id)
        session_id = row.get("parent_session_id") if row else None
    return False


def seed_chat(store: Any, source: Any, fork_id: str) -> bool:
    """Branch ``fork_id`` into the chat ``source`` names, unless the chat already holds history that
    descends from this fork. Returns whether it branched. A chat holding history from an earlier seat
    of the same name is switched to the branch too; that history stays in the database under its own
    session. Called on the gateway loop with no await between the check and the switch, so two
    messages for one new chat cannot both branch it."""
    db = getattr(store, "_db", None)
    if db is None:
        raise RuntimeError("the gateway session store has no session database, so the resumed fork cannot be seeded")
    entry = store.get_or_create_session(source)
    # Read through the database, which raises, not store.load_transcript, which returns [] on any
    # error: an unreadable chat taken for an empty one would be switched off its own history.
    if db.get_messages_as_conversation(entry.session_id) and _descends_from(db, entry.session_id, fork_id):
        return False
    history = db.get_messages_as_conversation(fork_id)
    if not history:
        raise RuntimeError(f"the resumed fork {fork_id!r} has no messages, so this chat cannot start from it")
    branch_id = _new_session_id()
    db.create_session(
        session_id=branch_id,
        source="cotal",
        model_config={"_branched_from": fork_id},
        parent_session_id=fork_id,
    )
    _copy_messages(db, branch_id, history)
    if store.switch_session(entry.session_key, branch_id) is None:
        raise RuntimeError(f"could not switch chat {entry.session_key!r} onto its branch of the resumed fork")
    return True


if __name__ == "__main__":
    # Both modes take source home, native ID and destination home. Bound mode reads its approval on stdin.
    try:
        approved = None
        if len(sys.argv) != 5 or sys.argv[1] not in {"fork", "fork-bound"}:
            raise LookupError("invalid Hermes fork request")
        if sys.argv[1] == "fork-bound":
            try:
                approved = json.loads(sys.stdin.read(16385))
            except ValueError:
                raise LookupError(SOURCE_CHANGED) from None
            if not isinstance(approved, dict) or set(approved) != {"cwd", "store", "revision"} or not all(isinstance(v, str) for v in approved.values()):
                raise LookupError(SOURCE_CHANGED)
        print(json.dumps(fork(sys.argv[2], sys.argv[3], sys.argv[4], approved)))
    except LookupError as e:
        print(str(e), file=sys.stderr)
        sys.exit(3)
