"""Run the REAL Cotal adapter and bridge client against the suite's bridge server, over a stand-in for
the gateway that queues as Hermes does: one turn at a time for each chat, the next message in a slot of
the adapter, a few more in a queue of the runner, and any further one dropped without an error. After
four turns in a row it puts the message it is about to run back into the slot. A message that comes
during a turn interrupts that turn.

Invoked by `full-queue.smoke.ts`. Only the upstream `gateway` package is stubbed, because it is not
installed in CI. The probe prints each message a turn starts with, each one that interrupts a turn and
each one the stand-in drops, and ends the running turn of the chat named on a line of its input. With `!`
before the chat it breaks the connection to the bridge first. With `stop` it stops the turn: as in Hermes,
the message in the slot then starts, and the chat counts as free although that turn runs.
"""
from __future__ import annotations

import asyncio
import json
import socket
import sys
import types
from datetime import datetime

PLUGIN_PARENT, CAP = sys.argv[1], int(sys.argv[2])


def say(**what) -> None:
    print("EVENT " + json.dumps(what), flush=True)


class Runner:
    """The gateway's queue, under the names the adapter reads."""

    _BUSY_QUEUE_MAX_PENDING = CAP

    def __init__(self):
        self._queued_events: dict[str, list] = {}

    def _queue_depth(self, session_key, *, adapter=None):
        return len(self._queued_events.get(session_key, [])) + (session_key in adapter._pending_messages)


class BasePlatformAdapter:
    def __init__(self, config=None, platform=None):
        self.config = types.SimpleNamespace(extra={})
        self.turns: dict[str, asyncio.Event] = {}
        self._active_sessions: dict = {}
        self._pending_messages: dict = {}
        self._session_tasks: dict[str, asyncio.Task] = {}
        self._background_tasks: set = set()
        self._running = False

    def build_source(self, **kw):
        return types.SimpleNamespace(**kw)

    def _mark_connected(self):
        self._running = True
        say(connected=True)

    async def handle_message(self, event):
        chat = event.source.chat_id
        if chat not in self._active_sessions:
            return self.begin(chat, event)
        say(chat=chat, interrupts=event.text)
        if self.gateway_runner._queue_depth(chat, adapter=self) >= CAP:
            say(chat=chat, dropped=event.text)
        elif chat in self._pending_messages:
            self.gateway_runner._queued_events.setdefault(chat, []).append(event)
        else:
            self._pending_messages[chat] = event

    def begin(self, chat, event):
        self._active_sessions[chat] = self.turns[chat] = asyncio.Event()
        self._session_tasks[chat] = asyncio.ensure_future(self.work(chat, event))

    def stop(self, chat):
        self._session_tasks[chat].cancel()
        self.begin(chat, self._pending_messages.pop(chat))
        del self._active_sessions[chat]

    async def work(self, chat, event):
        queued, in_a_row = self.gateway_runner._queued_events, 0
        while event is not None:
            self.turns[chat].clear()
            await self.on_processing_start(event)
            say(chat=chat, turn=event.text)
            await self.turns[chat].wait()
            following = self._pending_messages.pop(chat, None)
            if queued.get(chat):
                if following is None:
                    following = queued[chat].pop(0)
                else:
                    self._pending_messages[chat] = queued[chat].pop(0)
            in_a_row += 1
            if following is not None and in_a_row == 4:
                self._pending_messages[chat] = following
                following, in_a_row = self._pending_messages.pop(chat), 0
            await self.on_processing_complete(event, "success")
            event = following
        self._active_sessions.pop(chat, None)


class MessageEvent:
    def __init__(self, **kw):
        self.text, self.source, self.message_id = kw.get("text"), kw.get("source"), kw.get("message_id")
        self.timestamp = datetime.now()


def stub(name: str, **members) -> None:
    module = types.ModuleType(name)
    module.__dict__.update(members)
    sys.modules[name] = module


stub("gateway")
stub("gateway.platforms")
stub("gateway.platforms.base", BasePlatformAdapter=BasePlatformAdapter, MessageEvent=MessageEvent, MessageType=types.SimpleNamespace(TEXT="text"),
     SendResult=types.SimpleNamespace, cache_image_from_bytes=lambda data, ext=".jpg": "")
stub("gateway.config", Platform=lambda name: name, PlatformConfig=object)
stub("gateway.session", build_session_key=lambda source, **kw: source.chat_id)
stub("gateway.session_context", get_session_env=lambda name, default="": default)
stub("gateway.stream_consumer", GatewayStreamConsumer=type("GatewayStreamConsumer", (), {"_draft_id_counter": 0}))
sys.path.insert(0, PLUGIN_PARENT)

from cotal import replies  # noqa: E402
from cotal.adapter import CotalAdapter  # noqa: E402


async def main() -> None:
    adapter = CotalAdapter(object())
    adapter.gateway_runner = Runner()
    await adapter.connect()
    say(question=replies.issue(dict(chat_id="channel:eng", chat_name="#eng", chat_type="group", user_id="eve", user_name="eve")))
    loop = asyncio.get_running_loop()
    while line := await loop.run_in_executor(None, sys.stdin.readline):
        *how, chat = line.split()
        if how == ["stop"]:
            adapter.stop(chat)
            continue
        if how == ["!"]:
            adapter._client._sock.shutdown(socket.SHUT_RDWR)
        adapter.turns[chat].set()


asyncio.run(main())
