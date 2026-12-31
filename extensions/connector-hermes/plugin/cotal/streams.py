"""Reply text Hermes streams to the adapter, as deltas for the event plane (src/events.ts).

Hermes gives a gateway adapter a reply while the model writes it only through its own streaming:
with ``streaming.enabled`` and the draft transport, its stream consumer calls ``send_draft`` with
the text so far, under one draft id for each stretch of text between tool calls. Each stretch is a
stream under a key minted here. The sidecar journals the new text of each draft under the key, and
the ``assistant`` record of the model response that carries the text names the key
(``journal.model_response``), which closes the stream. A draft of a closed stream is dropped.

The stream consumer sends drafts on the gateway's event loop, behind the agent thread that writes
the record, so a short reply can be saved before its first draft. The record seals the chat
(``response_saved``) and the next request unseals it (``request_started``), so a late draft of the
stretch the record carries is dropped rather than streamed a second time, and the next stretch
streams from its own request. A draft holds no id until the consumer runs it, so a count of the ids
taken cannot cover one still queued; the seal is a fact about the chat and covers it.

Drafts arrive on the gateway's event loop and the record is written on the agent's thread, so the
key is closed under the lock before the record is appended: no delta of a stream is sent after the
record that closes it.
"""
from __future__ import annotations

import threading
import uuid
from typing import Any, Optional

_lock = threading.Lock()
# chat id -> the stream open there: its draft id, key, the text streamed so far, and whether a draft
# stopped extending that text, after which the saved record carries the rest.
_open: dict[str, dict] = {}
# chat id -> the draft id of the last stream closed there. Hermes counts draft ids up across the
# process, so a draft at or below it belongs to a closed stream.
_closed: dict[str, int] = {}
# Chats whose last model response is recorded and whose next request has not started. A draft that
# arrives here belongs to the stretch the record already carries, whatever id it holds.
_sealed: set[str] = set()


def draft(client: Any, chat_id: str, draft_id: int, content: str) -> None:
    """One draft of the reply in ``chat_id``: send the text it adds to the stream's last one."""
    with _lock:
        if chat_id in _sealed or draft_id <= _closed.get(chat_id, 0):
            return
        stream = _open.get(chat_id)
        ended = stream["key"] if stream is not None and stream["draft"] != draft_id else None
        if stream is None or ended is not None:
            stream = {"draft": draft_id, "key": "hermes-stream-" + uuid.uuid4().hex, "text": "", "broken": False}
            _open[chat_id] = stream
        # A saved response can lack the blank lines its drafts begin or end with. So the stream
        # leaves out leading whitespace and holds trailing whitespace until text follows it: what
        # streamed is then the start of the saved text, which closes the stream.
        shown = content.strip()
        delta = ""
        if not stream["broken"]:
            if shown.startswith(stream["text"]):
                delta = shown[len(stream["text"]):]
                stream["text"] = shown
            else:
                stream["broken"] = True
        key = stream["key"]
    # A stretch that ended with no response saved for it, as a failed request leaves.
    if ended is not None:
        client.delta_end(ended)
    if delta:
        client.delta(key, delta)


def turn_done(client: Any, chat_id: str) -> None:
    """The gateway finished a message in ``chat_id``: end a stream no saved response closed, as an
    interrupted reply leaves."""
    with _lock:
        stream = _open.pop(chat_id, None)
        if stream is not None:
            _closed[chat_id] = stream["draft"]
    if stream is not None:
        client.delta_end(stream["key"])


def request_started(platform: str) -> None:
    """A model request is starting in the chat of the turn this thread runs: the stretch it answers
    is the one whose drafts may stream from now on. Hermes calls this once per API request, inside
    its retry loop, so a turn that breaks for a tool call starts each later stretch through it."""
    if platform != "cotal":
        return
    from gateway.session_context import get_session_env

    chat = get_session_env("HERMES_SESSION_CHAT_ID", "")
    if not chat:
        return
    with _lock:
        _sealed.discard(chat)


def response_saved(platform: str, text: bool) -> Optional[str]:
    """Close the stream of the model response about to be recorded on ``platform``, in the chat of
    the turn this thread runs, and return its key, and seal the chat until its next request starts.

    A draft the consumer has not run yet holds NO draft id while the record is written: the id is
    assigned when the consumer runs, so the count of ids taken does not cover it and it arrives
    ABOVE that count. The seal is what drops it, because it is a fact about the chat rather than
    about an id. The count is kept beside the seal for the drafts that do hold an id by then.

    Closing the stream and sealing the chat are ONE critical section. A draft that took the lock
    between them would find no stream open and no seal yet, and would stream against a record
    already written, under a key the record does not name."""
    with _lock:
        if platform != "cotal" or not (_open or text):
            return None
    from gateway.session_context import get_session_env

    chat = get_session_env("HERMES_SESSION_CHAT_ID", "")
    if not chat:
        return None
    # Hermes counts draft ids up across the process, in a class attribute of its consumer. Read
    # before the lock: the section below must not import while it holds it.
    from gateway.stream_consumer import GatewayStreamConsumer

    taken = int(GatewayStreamConsumer._draft_id_counter)
    with _lock:
        stream = _open.pop(chat, None)
        _sealed.add(chat)
        if stream is not None:
            _closed[chat] = max(_closed.get(chat, 0), stream["draft"])
            return stream["key"]
        if text:
            _closed[chat] = max(_closed.get(chat, 0), taken)
    return None
