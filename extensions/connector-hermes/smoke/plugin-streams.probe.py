"""Drive the REAL Cotal adapter's draft methods, ``post_api_request`` and the turn journal
(plugin/cotal/streams.py, journal.py) and report the frames and records they produce.

Invoked by `stream.smoke.ts`. The upstream ``gateway`` package is not installed in CI, so the probe
stubs the names the plugin imports from it: the session context, whose chat id the test sets per
call, and the stream consumer's draft id counter, which the test sets as Hermes would have advanced it. The adapter, the hooks, the stream tracker and the journal are the connector's own.
The probe prints what happened and the TypeScript side grades it.
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
import tempfile
import types

PLUGIN_PARENT = sys.argv[1]
JOURNAL = sys.argv[2]

# ---- stub ONLY the upstream imports --------------------------------------------------------
_base = types.ModuleType("gateway.platforms.base")


class BasePlatformAdapter:
    def __init__(self, config=None, platform=None):
        pass


class SendResult:
    def __init__(self, success=False, message_id=None, error=None, **kw):
        self.success, self.message_id, self.error = success, message_id, error


_base.BasePlatformAdapter = BasePlatformAdapter
_base.MessageEvent = lambda **kw: types.SimpleNamespace(**kw)
_base.MessageType = types.SimpleNamespace(TEXT="text", PHOTO="photo")
_base.SendResult = SendResult
_base.cache_image_from_bytes = lambda data, ext=".jpg": ""
_session = types.ModuleType("gateway.session")
_session.build_session_key = lambda source, **kw: ""
_cfg = types.ModuleType("gateway.config")
_cfg.Platform = lambda name: types.SimpleNamespace(name=name)
_cfg.PlatformConfig = type("PlatformConfig", (), {})
CHAT = {"id": ""}
_context = types.ModuleType("gateway.session_context")
_context.get_session_env = lambda name, default="": CHAT["id"] if name == "HERMES_SESSION_CHAT_ID" else default
_consumer = types.ModuleType("gateway.stream_consumer")
_consumer.GatewayStreamConsumer = type("GatewayStreamConsumer", (), {"_draft_id_counter": 6})

sys.modules.update({
    "gateway": types.ModuleType("gateway"),
    "gateway.platforms": types.ModuleType("gateway.platforms"),
    "gateway.platforms.base": _base,
    "gateway.config": _cfg,
    "gateway.session": _session,
    "gateway.session_context": _context,
    "gateway.stream_consumer": _consumer,
})

_dir = tempfile.mkdtemp(prefix="cotal-streams-probe-")
_material = os.path.join(_dir, "material.json")
with open(os.open(_material, os.O_WRONLY | os.O_CREAT, 0o600), "w", encoding="utf-8") as fh:
    json.dump({"controlKey": "streams-probe-control-key", "controlVersion": 1}, fh)
os.environ["COTAL_LAUNCH_MATERIAL"] = _material
os.environ.setdefault("COTAL_BRIDGE_SOCKET", "/nonexistent/cotal-streams-probe.sock")
os.environ["COTAL_HERMES_EVENTS"] = JOURNAL
sys.path.insert(0, PLUGIN_PARENT)

from cotal import hooks  # noqa: E402
from cotal.adapter import CotalAdapter  # noqa: E402


class Client:
    """The bridge client: records the frames the plugin sends."""

    def __init__(self):
        self.frames = []

    def delta(self, key, text):
        self.frames.append({"t": "delta", "key": key, "text": text})

    def delta_end(self, key):
        self.frames.append({"t": "delta_end", "key": key})

    def busy(self, count, *, checkpoints_changed=False):
        pass

    def refusal(self):
        return None

    def reply(self, target, text, reply_to=None, context_id=None):
        self.frames.append({"t": "reply", "target": target, "text": text})


client = Client()
adapter = CotalAdapter(_cfg.PlatformConfig())
adapter._client = client
hooks.journal_wake = lambda: None


def guarded(fn):
    """A step's result, or the error it raised, so the TypeScript side grades each cell."""
    def run(*args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except Exception as exc:  # noqa: BLE001
            return {"error": f"{type(exc).__name__}: {exc}", "frames": []}
    return run


@guarded
def draft(chat, draft_id, content):
    before = len(client.frames)
    result = asyncio.run(adapter.send_draft(chat_id=chat, draft_id=draft_id, content=content))
    return {"success": result.success, "frames": client.frames[before:]}


@guarded
def request(chat, platform="cotal"):
    """``pre_api_request`` for a model request in ``chat``: Hermes calls it once per request, inside
    its retry loop, so each stretch of a turn that breaks for a tool call starts with one."""
    CHAT["id"] = chat
    hooks.pre_api_request(platform=platform)


@guarded
def respond(chat, content, platform="cotal"):
    """``post_api_request`` for a response in ``chat``, with the stub context naming the chat."""
    CHAT["id"] = chat
    hooks.post_api_request(platform=platform, assistant_message={"content": content, "tool_calls": []})


@guarded
def done(chat):
    before = len(client.frames)
    event = types.SimpleNamespace(source=types.SimpleNamespace(chat_id=chat))
    asyncio.run(adapter.on_processing_complete(event, "success"))
    return client.frames[before:]


out = {}
out["first"] = respond("operator", "before any stream")
out["buttons"] = guarded(lambda: adapter.supports_draft_streaming(chat_id="operator", chat_type="dm", metadata=None))()
out["limit"] = guarded(lambda: adapter.streaming_overflow_limit())()

request("operator")
out["d1"] = draft("operator", 7, "Hel")
out["d2"] = draft("operator", 7, "Hello wor")
out["same"] = draft("operator", 7, "Hello wor")
request("dm:peer", platform="telegram")
out["other_chat"] = draft("dm:peer", 7, "Elsewhere")
respond("dm:peer", "Elsewhere, saved.", platform="telegram")
respond("operator", "Hello world.")
out["late"] = draft("operator", 7, "Hello world")

request("operator")
out["n1"] = draft("operator", 9, "First stretch")
out["n2"] = draft("operator", 10, "Second")
out["broken1"] = draft("operator", 10, "Sec")
out["broken2"] = draft("operator", 10, "Second, longer")
respond("operator", "Second, longer and saved.")

request("operator")
out["ws1"] = draft("operator", 13, "\n\nOutput:")
out["ws2"] = draft("operator", 13, "\n\nOutput: ok \n")
out["ws3"] = draft("operator", 13, "\n\nOutput: ok \nDone")
respond("operator", "Output: ok \nDone.")

request("operator")
out["cut"] = draft("operator", 14, "Interrupted rep")
out["done"] = done("operator")
out["after_done"] = draft("operator", 14, "Interrupted reply")

# A short reply saved before Hermes sent a draft of it, with draft ids taken up to 20.
_consumer.GatewayStreamConsumer._draft_id_counter = 20
request("operator")
respond("operator", "Quick reply.")
out["early_late"] = draft("operator", 20, "Quick reply.")
request("operator")
out["early_next"] = draft("operator", 21, "Next stretch")
respond("operator", "Next stretch, saved.")
# AGTEC-9321. The draft id is assigned when the stream consumer RUNS, not when the draft is
# queued, so a draft queued before the consumer started has no id while the response is being
# saved: the counter still stands at the last id Hermes took, and the draft then arrives with a
# HIGHER id than the save recorded. `early_late` above models an id already allocated at save
# time, which the count already covered; this is the one it cannot, and the seal is what drops it.
_consumer.GatewayStreamConsumer._draft_id_counter = 25
request("operator")
respond("operator", "Unallocated reply.")
out["unallocated_late"] = draft("operator", 26, "Unallocated reply.")
# The next stretch of the same turn starts with its own request, so it streams: the seal is per
# request and not per turn, which a seal cleared at the turn's one `pre_llm_call` would not be.
request("operator")
out["unallocated_next"] = draft("operator", 27, "Stretch after the seal")
respond("operator", "Stretch after the seal, saved.")

out["peer_done"] = done("dm:peer")

before = len(client.frames)
asyncio.run(adapter.send("dm:peer", "\n\nOutput: ok\n\n"))
out["reply"] = client.frames[before:]

# Unsealed, and above every id taken, so the only reason this streams nothing is the unarmed seat.
request("operator")
del os.environ["COTAL_HERMES_EVENTS"]
out["unarmed"] = draft("operator", 30, "Not streamed")

print("RESULT " + json.dumps(out))
os.remove(_material)
os.rmdir(_dir)
