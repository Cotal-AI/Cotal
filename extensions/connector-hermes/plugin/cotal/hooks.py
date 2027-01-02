"""Hermes lifecycle hooks → Cotal presence (the relay.ts pattern, in Python).

Each hook makes a one-shot connection to connector-core's control socket
(``COTAL_CONTROL_SOCKET``) and runs the control exchange (``control_exchange.py``): the hook and
the sidecar each prove they hold the launch's control key without sending it, then the hook sends
``{"event": {"hook_event_name": ...}}`` and reads the MAC'd reply, which the TS ``hermesHookHandle``
produced while turning the event into a presence change. The socket PATH comes from the launch env;
the KEY and its version come from the launch-material file that env points at
(``COTAL_LAUNCH_MATERIAL``), so that no descendant of the gateway inherits a control-plane secret.
Standalone mode mints and exports ``COTAL_CONTROL_KEY`` and ``COTAL_CONTROL_VERSION`` itself, so
that path is read first and is not deprecated. Before each dial the hook checks that the socket's
directory is private to this user; a directory that is not counts as no endpoint.

Hooks must never block the gateway, so the connection has a short timeout and every socket error is
swallowed. A key that cannot be resolved, a directory that is not private, or a server that does not
prove itself is NOT swallowed the same way: each means presence relays silently do nothing, which
looks exactly like a healthy seat that never does anything, so it warns once on stderr (the
launcher's log) and then stays quiet.

Hermes hook callback signatures vary by version; these take ``*args, **kwargs`` and best-effort
extract what they need, so a signature change degrades to "no detail" rather than an exception.
"""
from __future__ import annotations

import os
import sys
from typing import Any

from . import approvals, journal, streams
from .bridge_client import get_client
from .control_exchange import ClientExchange, ControlConfigError, ExchangeRefused, control_key, socket_dir_problem
from .transport import dial

_TIMEOUT_S = 2.0
_warned = False


def _warn_once(message: str) -> None:
    global _warned
    if _warned:
        return
    _warned = True
    print(f"[cotal-hermes] {message}", file=sys.stderr, flush=True)


def relay(event_name: str, **fields: Any) -> None:
    """Forward one lifecycle event to the connector's control socket; fire-and-forget."""
    path = os.environ.get("COTAL_CONTROL_SOCKET")
    if not path:
        return  # not a Cotal-managed gateway at all; nothing to relay to
    try:
        key = control_key()
    except ControlConfigError as exc:
        _warn_once(f"{exc} - presence relays are disabled for this session")
        return
    if not key:
        # This is the failure that has no other symptom: the seat joins, the sidecar and the bridge
        # work, and presence never moves off its first value. Say so once rather than never.
        _warn_once(
            "control socket is configured but no control key could be resolved "
            "(neither COTAL_CONTROL_KEY nor COTAL_LAUNCH_MATERIAL carries one) - "
            "presence relays are disabled for this session"
        )
        return
    problem = socket_dir_problem(path)
    if problem:
        absent, reason = problem
        if not absent:
            _warn_once(f"{reason}, so the hook connected to nothing - presence relays are disabled for this session")
        return
    try:
        s = dial(path, _TIMEOUT_S)
        try:
            exchange = ClientExchange(s, key)
            exchange.open({"event": {"hook_event_name": event_name, **fields}})
            try:
                exchange.reply(_TIMEOUT_S)  # verified and discarded: the event is what mattered
            except (OSError, ExchangeRefused):
                pass
        finally:
            s.close()
    except ExchangeRefused:
        _warn_once("the control socket did not prove it holds this session's key, so nothing was relayed")
    except OSError:
        pass


def _extract_tool(args: tuple, kwargs: dict) -> tuple[str, Any]:
    """Best-effort tool name + input from whatever Hermes passes the pre_tool_call hook."""
    ctx: dict = {}
    for a in args:
        if isinstance(a, dict):
            ctx = a
            break
    ctx = {**ctx, **kwargs}
    name = ctx.get("tool_name") or ctx.get("name") or ctx.get("tool") or ""
    inp = ctx.get("tool_input") or ctx.get("arguments") or ctx.get("input") or ctx.get("args")
    return str(name), inp


# ---- hook callbacks (registered in __init__.register) -----------------------

def on_session_start(*args: Any, **kwargs: Any) -> None:
    relay("on_session_start")


def pre_llm_call(*args: Any, **kwargs: Any) -> None:
    session = str(kwargs.get("session_id") or "")
    journal.model_called(str(kwargs.get("platform") or ""), str(kwargs.get("sender_id") or ""), session)
    if _own_review():
        return
    _failed_sessions.discard(session)
    relay("pre_llm_call", session=session)


def pre_tool_call(*args: Any, **kwargs: Any) -> None:
    name, inp = _extract_tool(args, kwargs)
    approvals.tool_started(name, str(kwargs.get("tool_call_id") or ""))
    if not _own_review():
        relay("pre_tool_call", tool_name=name, tool_input=inp)


def pre_approval_request(*args: Any, **kwargs: Any) -> None:
    approvals.approval_requested(str(kwargs.get("session_key") or ""))
    relay("approval_wait")


def post_approval_response(*args: Any, **kwargs: Any) -> None:
    approvals.ended(get_client(), str(kwargs.get("session_key") or ""), str(kwargs.get("choice") or ""))
    relay("approval_done")


def post_llm_call(*args: Any, **kwargs: Any) -> None:
    session = str(kwargs.get("session_id") or "")
    journal.model_answered(str(kwargs.get("platform") or ""), session, kwargs.get("assistant_response"))
    if not _own_review():
        relay("post_llm_call", session=session)


def on_session_end(*args: Any, **kwargs: Any) -> None:
    if not _own_review():
        relay("on_session_end", session=str(kwargs.get("session_id") or ""))


def _own_review() -> bool:
    """Hermes reviews a chat by itself now and then, in a turn of its own under that chat's session id. It can run
    beside the chat's next turn, so nothing of it is relayed as that turn's. Seen with Hermes 0.19.0: the review fires
    every hook here, answered or refused, while its requests for a title or a summary fire none."""
    try:
        from tools.skill_provenance import is_background_review
    except ImportError:
        return False
    return bool(is_background_review())


# The chats whose last model request failed, by Hermes's session id.
_failed_sessions: set[str] = set()


def api_request_error(*args: Any, **kwargs: Any) -> None:
    """A model request failed, once per attempt. Relays why, and whether Hermes sends it again."""
    if _own_review():
        return
    session = str(kwargs.get("session_id") or "")
    _failed_sessions.add(session)
    status, tried, limit = (kwargs.get(k) for k in ("status_code", "retry_count", "max_retries"))
    retry = bool(kwargs.get("retryable")) and isinstance(tried, int) and isinstance(limit, int) and tried + 1 < limit
    relay("api_request_error", session=session, reason=str(kwargs.get("reason") or ""), status=status if isinstance(status, int) else None, retry=retry)


def api_request_answered(*args: Any, **kwargs: Any) -> None:
    """The model answered a request. Relayed only for a chat's first answer after a failed one."""
    session = str(kwargs.get("session_id") or "")
    if session in _failed_sessions and not _own_review():
        _failed_sessions.discard(session)
        relay("api_request_answered", session=session)


# ---- event journal (see journal.py); each record wakes the sidecar's reader -----------------

def journal_wake() -> None:
    relay("event_journal")


def pre_api_request(*args: Any, **kwargs: Any) -> None:
    # Once per model request, inside the retry loop, so each stretch of a turn that breaks for a
    # tool call starts here. The chat is read the way the record's own hook reads it.
    platform = str(kwargs.get("platform") or "")
    streams.request_started(platform)
    journal.request_started(platform, str(kwargs.get("session_id") or ""))


def post_api_request(*args: Any, **kwargs: Any) -> None:
    platform = str(kwargs.get("platform") or "")
    message = kwargs.get("assistant_message")
    # The stream closes before the record is written, so none of its text follows the record.
    stream = streams.response_saved(platform, journal.armed() and journal.has_text(message))
    if journal.model_response(platform, message, stream):
        journal_wake()


def post_tool_call(*args: Any, **kwargs: Any) -> None:
    if journal.tool_result(str(kwargs.get("tool_call_id") or ""), kwargs.get("result"), kwargs.get("status")):
        journal_wake()
