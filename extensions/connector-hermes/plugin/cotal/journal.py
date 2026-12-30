"""The turn journal behind a Hermes seat's AG-UI event plane.

Hermes keeps no append-only record of a turn that an outside reader can resume at a cursor: its
session store rewrites a transcript in place when it compacts one, and writes a row again when it
fills a tool-call turn's answer late. So this plugin writes one, from the gateway's per-message
processing callbacks, the adapter's replies in the operator chat, and the ``pre_llm_call``,
``post_llm_call``, ``post_api_request`` and ``post_tool_call`` hooks, all present across the
supported 0.18 to 0.21 range. Each record is appended on the thread that reports it, before the
gateway moves past the step it describes. The sidecar reads the file from a cursor and maps each
record to AG-UI (src/agui-map.ts).

The launcher names the file in ``COTAL_HERMES_EVENTS`` only when the seat's event plane is armed;
without it nothing is written. Only Cotal-platform work is recorded: an adopted profile also serves
the operator's other platforms, whose turns are not the mesh's to see.

A record that cannot be written raises. Hermes logs a raising hook and carries on with the turn, so
the loss is in the gateway log rather than silent.
"""
from __future__ import annotations

import json
import os
import threading
import time
import uuid
from typing import Any, Optional

# The user and chat id of the gateway's operator chat, where the owner's turns run (adapter.py).
OPERATOR = "operator"

_lock = threading.Lock()
# Tool calls a Cotal-platform model response announced, so a result from another platform's turn
# in the same gateway is not recorded.
_calls: set[str] = set()
# The operator chat's message in progress, one at a time: the session the model was called in for it,
# whether that run ended with the model's answer (``post_llm_call``), and the last reply the gateway
# sent in the chat since the call. An answered run's reply is on the journal already as model
# responses. A run Hermes gave up on fires no ``post_llm_call``, and the gateway's last reply then is
# its own error. Replies sent before then are tool progress and interim text.
_operator_session: Optional[str] = None
_operator_answered = False
_operator_last: Optional[str] = None


def _field(obj: Any, name: str) -> Any:
    return obj.get(name) if isinstance(obj, dict) else getattr(obj, name, None)


def _text(content: Any) -> str:
    """The text of a message's content: a string, or the text parts of a part list."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(str(_field(p, "text") or "") for p in content if _field(p, "type") == "text")
    return ""


def _path() -> Optional[str]:
    return os.environ.get("COTAL_HERMES_EVENTS") or None


def has_text(message: Any) -> bool:
    """Whether a model response carries text a record of it would show."""
    return bool(_text(_field(message, "content")).strip())


def armed() -> bool:
    """Whether the seat's event plane is armed, so its records are written."""
    return _path() is not None


def _append(kind: str, **fields: Any) -> bool:
    path = _path()
    if not path:
        return False
    record = {"k": kind, "rid": uuid.uuid4().hex, "ts": int(time.time() * 1000), **fields}
    line = json.dumps(record, ensure_ascii=False, separators=(",", ":"), default=str) + "\n"
    with _lock:
        with open(path, "a", encoding="utf-8") as f:
            f.write(line)
    return True


def processing_started(key: str) -> bool:
    """The gateway began processing one Cotal message (``on_processing_start``)."""
    return _append("start", key=key)


def processing_done(key: str, outcome: str) -> bool:
    """The gateway finished one Cotal message: ``success``, ``failure`` or ``cancelled``."""
    return _append("done", key=key, outcome=outcome)


def model_response(platform: str, message: Any, stream: Optional[str] = None) -> bool:
    """One model response of a Cotal-platform turn (``post_api_request``'s ``assistant_message``),
    naming the ``stream`` its text streamed under (streams.py)."""
    if not _path() or platform != "cotal" or message is None:
        return False
    calls = []
    for call in _field(message, "tool_calls") or []:
        fn = _field(call, "function")
        args = _field(fn, "arguments")
        call_id = str(_field(call, "id") or "")
        if not call_id:
            continue
        calls.append({
            "id": call_id,
            "name": str(_field(fn, "name") or ""),
            "arguments": args if isinstance(args, str) else json.dumps(args if args is not None else {}),
        })
    reasoning = _field(message, "reasoning") or _field(message, "reasoning_content")
    with _lock:
        _calls.update(c["id"] for c in calls)
    return _append(
        "assistant",
        content=_text(_field(message, "content")),
        reasoning=reasoning if isinstance(reasoning, str) else "",
        calls=calls,
        **({"stream": stream} if stream else {}),
    )


def tool_result(tool_call_id: str, result: Any, status: Optional[str]) -> bool:
    """A tool call's result (``post_tool_call``), for a call a Cotal-platform response announced."""
    with _lock:
        if tool_call_id not in _calls:
            return False
        _calls.discard(tool_call_id)
    text = result if isinstance(result, str) else json.dumps(result, default=str)
    return _append("tool", id=tool_call_id, result=text, error=status not in (None, "ok"))


def operator_turn_started() -> None:
    """The gateway began processing an operator-chat message."""
    global _operator_session, _operator_answered, _operator_last
    with _lock:
        _operator_session, _operator_answered, _operator_last = None, False, None


def model_called(platform: str, sender: str, session_id: str) -> None:
    """The model was called for a turn (``pre_llm_call``): the operator chat's, when its sender is
    the operator on the Cotal platform."""
    global _operator_session
    if platform == "cotal" and sender == OPERATOR:
        with _lock:
            _operator_session = session_id


def request_started(platform: str, session_id: str) -> None:
    """A model request starts in the chat of the turn this thread runs. Hermes can give a chat a new
    session id when it compacts the chat in the middle of a turn, so the operator chat's is read again
    at each request."""
    global _operator_session
    if platform != "cotal" or _operator_session is None:
        return
    from gateway.session_context import get_session_env

    if get_session_env("HERMES_SESSION_CHAT_ID", "") != OPERATOR:
        return
    with _lock:
        if _operator_session is not None:
            _operator_session = session_id


def operator_session() -> Optional[str]:
    """The session the operator chat's turn in progress called its model in, if it called it."""
    return _operator_session


def model_answered(platform: str, session_id: str, response: Any) -> None:
    """A run ended with the model's answer (``post_llm_call``): the operator chat's, when it ran in
    the session its model was called in."""
    global _operator_answered
    if platform != "cotal" or not _text(response).strip():
        return
    with _lock:
        if _operator_session is not None and session_id == _operator_session:
            _operator_answered = True


def operator_reply(content: str) -> bool:
    """The gateway's reply in the operator chat. Recorded at once when the model was not called for
    the message in progress: a slash command's output, or a refusal the gateway wrote itself. After
    the call it is held for ``operator_done``."""
    global _operator_last
    if not content.strip():
        return False
    with _lock:
        if _operator_session is not None:
            _operator_last = content
            return False
    return _append("reply", content=content)


def operator_done(outcome: str) -> bool:
    """The operator chat's message is done: record the gateway's last reply when the model was called
    and did not answer, as when Hermes gave up on the provider. A cancelled message records none: the
    last reply of a stopped run can be a progress line."""
    global _operator_session, _operator_last
    with _lock:
        last = _operator_last if _operator_session is not None and not _operator_answered else None
        _operator_session, _operator_last = None, None
    if last is None or outcome == "cancelled":
        return False
    return _append("reply", content=last)
