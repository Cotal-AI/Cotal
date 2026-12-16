"""Plugin installed separately for chats a person opens in their own gateway."""
import atexit
import hashlib
import json
import re
import select
import sqlite3
import subprocess
import tempfile
import threading
import time
import uuid
from contextlib import closing
from pathlib import Path

from hermes_constants import get_hermes_home


def register(ctx):
    here = Path(__file__).parent
    setup = json.loads((here / "setup.json").read_text())
    argv = setup["argv"]
    home = get_hermes_home()
    temporary = tempfile.TemporaryDirectory(prefix="cotal-hermes-chat-")
    journals = Path(temporary.name)
    child = subprocess.Popen(
        [argv[0], str(here / "connected.mjs"), str(here / "setup.json"), str(home), str(journals)],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf-8",
    )
    def close():
        child.stdin.close()
        try:
            child.wait(timeout=10)
        except subprocess.TimeoutExpired:
            return  # The sidecar still holds these files.
        temporary.cleanup()

    atexit.register(close)
    lock = threading.Lock()
    if not select.select([child.stdout], [], [], 10)[0]:
        child.stdin.close()
        raise RuntimeError("Cotal connection host did not start; run Cotal setup again")
    line = child.stdout.readline(2 * 1024 * 1024)
    if not line.endswith("\n"):
        child.stdin.close()
        raise RuntimeError("Cotal could not start the Hermes connection host; run Cotal setup again")

    def handler(name):
        def call(args, session_id=None, **context):
            if not isinstance(session_id, str) or not session_id:
                return "This tool requires a native Hermes chat."
            request = json.dumps({"session": session_id, "tool": name, "args": args})
            if len(request.encode("utf-8")) > 256 * 1024:
                return "The Cotal tool request is too large."
            with lock:
                if child.poll() is not None:
                    return "The Cotal connection host stopped. Restart the Hermes gateway."
                child.stdin.write(request + "\n")
                child.stdin.flush()
                if not select.select([child.stdout], [], [], 90)[0]:
                    child.stdin.close()
                    return "The Cotal connection host did not answer. Restart the Hermes gateway."
                answer = child.stdout.readline(2 * 1024 * 1024)
                if not answer.endswith("\n"):
                    child.stdin.close()
                    return "The Cotal connection host stopped or sent an invalid reply."
                return json.loads(answer)["text"]
        return call

    for tool in json.loads(line)["tools"]:
        ctx.register_tool(name=tool["name"], toolset="cotal-connected", schema=tool, handler=handler(tool["name"]))
    register_events(ctx, home, journals)


def bound_journal(home, journals, session):
    if not isinstance(session, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", session):
        return None
    marker = journals / (hashlib.sha256(session.encode()).hexdigest() + ".json")
    if not marker.is_file():
        return None
    binding = json.loads(marker.read_text())
    path = Path(binding["journal"])
    if path.parent != journals or not path.is_file():
        return None
    with closing(sqlite3.connect((home / "state.db").as_uri() + "?mode=ro", uri=True, timeout=0.1)) as db:
        rows = db.execute("SELECT entry_json FROM gateway_routing WHERE session_key = ? LIMIT 2", (binding["route"],)).fetchall()
    if len(rows) == 1 and json.loads(rows[0][0]).get("session_id") == session:
        return path
    return None


def register_events(ctx, home, journals):
    # Hermes 0.19.0 supplies session_id and turn_id at pre_llm_call
    # (agent/turn_context.py:694–707), post_llm_call and on_session_end
    # (agent/turn_finalizer.py:480–495,611–625).
    pending = {}
    lock = threading.Lock()

    def start(session_id=None, turn_id=None, user_message=None, **_):
        if not isinstance(turn_id, str) or not turn_id:
            return
        try:
            path = bound_journal(home, journals, session_id)
        except (OSError, sqlite3.Error, ValueError, KeyError):
            return
        if path is not None:
            with lock:
                if len(pending) >= 128:
                    pending.pop(next(iter(pending)))
                pending[(session_id, turn_id)] = (path, user_message, None)

    def answer(session_id=None, turn_id=None, assistant_response=None, **_):
        key = (session_id, turn_id)
        with lock:
            held = pending.get(key)
            if held is not None:
                pending[key] = (held[0], held[1], assistant_response)

    def end(session_id=None, turn_id=None, completed=False, interrupted=False, **_):
        with lock:
            held = pending.pop((session_id, turn_id), None)
            if held is None:
                return
            path, user, assistant = held
            turn = uuid.uuid4().hex
            ts = time.time_ns() // 1_000_000

            def record(kind, **fields):
                return json.dumps({"k": kind, "rid": uuid.uuid4().hex, "key": turn, "ts": ts, **fields}) + "\n"

            text = record("start")
            if isinstance(user, str) and user:
                text += record("user", content=user[:16384])
            if isinstance(assistant, str) and assistant:
                text += record("assistant", content=assistant[:16384])
            text += record("done", outcome="cancelled" if interrupted else "success" if completed else "failure")
            try:
                if bound_journal(home, journals, session_id) == path:
                    with path.open("a", encoding="utf-8") as journal:
                        journal.write(text)
            except (OSError, sqlite3.Error, ValueError, KeyError):
                return

    ctx.register_hook("pre_llm_call", start)
    ctx.register_hook("post_llm_call", answer)
    ctx.register_hook("on_session_end", end)
