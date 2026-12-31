"""Private connected-chat transport for Hermes 0.19.0.

Use the native read-only SessionDB (hermes_state.py:1026–1056), its gateway
routing reader (:2133–2140), get_session (:3251), and get_messages (:4505).
The routing scope is Hermes's resolved sessions directory (gateway/session.py:1082–1091).
"""
import atexit
import hashlib
import json
import re
import select
import subprocess
import tempfile
import threading
import time
import uuid
from queue import Empty, Queue
from importlib.metadata import version
from pathlib import Path

from hermes_constants import get_hermes_home
from hermes_state import SessionDB


def native_read(home, session, request):
    if not isinstance(session, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", session):
        raise ValueError("invalid Hermes session")
    db = SessionDB(db_path=home / "state.db", read_only=True)
    try:
        row = db.get_session(session)
        if not row or row.get("source") == "cotal" or row.get("archived") or not row.get("session_key"):
            raise ValueError("not a person-owned Hermes chat")
        key = row["session_key"]
        if request.get("route", key) != key:
            raise ValueError("Hermes route changed")
        routing = db.load_gateway_routing_entries(scope=str((home / "sessions").resolve()))
        if json.loads(routing.get(key, "{}")).get("session_id") != session:
            raise ValueError("Hermes routing no longer names that session")
        kind = request.get("kind")
        if kind == "binding":
            return {"cwd": row.get("cwd"), "session_key": key}
        if kind == "sessions":
            return {"rows": [{"key": session, "title": row.get("title"), "updatedAt": row.get("started_at"), "current": True}]}
        if kind != "history" or request.get("key") != session:
            raise ValueError("not a connected history read")
        offset, limit = request.get("offset"), request.get("limit")
        if type(offset) is not int or type(limit) is not int or offset < 0 or not 1 <= limit <= 100:
            raise ValueError("invalid history page")
        visible = []
        messages = db.get_messages(session, limit=10001)
        if len(messages) > 10000:
            raise ValueError("Hermes transcript exceeds the connected history bound")
        for message in messages:
            role, content = message.get("role"), message.get("content")
            if role not in ("user", "assistant"):
                continue
            if isinstance(content, list):
                content = "\n".join(part["text"] for part in content if isinstance(part, dict) and part.get("type") == "text" and isinstance(part.get("text"), str))
            if isinstance(content, str) and content:
                visible.append({"key": str(message.get("id")), "role": role, "text": content[:4097], "at": message.get("timestamp")})
        digest = hashlib.sha256(json.dumps(visible, ensure_ascii=True).encode()).hexdigest()
        return {"total": len(visible), "version": digest, "rows": visible[offset:offset + limit]}
    finally:
        db.close()


def register(ctx):
    if version("hermes-agent") != "0.19.0":
        raise RuntimeError("Connected Hermes requires Hermes 0.19.0")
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
    write_lock = threading.Lock()
    if not select.select([child.stdout], [], [], 10)[0]:
        child.stdin.close()
        raise RuntimeError("Cotal connection host did not start; run Cotal setup again")
    line = child.stdout.readline(2 * 1024 * 1024)
    if not line.endswith("\n"):
        child.stdin.close()
        raise RuntimeError("Cotal could not start the Hermes connection host; run Cotal setup again")
    results = Queue(maxsize=1)

    def send(frame):
        with write_lock:
            child.stdin.write(json.dumps(frame) + "\n")
            child.stdin.flush()

    def relay_reads():
        while True:
            line = child.stdout.readline(2 * 1024 * 1024)
            if not line.endswith("\n"):
                return
            frame = json.loads(line)
            if "toolResult" in frame:
                results.put(frame["toolResult"])
                continue
            response = {"reply": frame["read"]}
            try:
                response["data"] = native_read(home, frame["session"], frame["request"])
            except Exception:
                pass  # The host reports a fixed unavailable result without exposing the profile.
            try:
                send(response)
            except OSError:
                return

    threading.Thread(target=relay_reads, name="cotal-hermes-reads", daemon=True).start()

    def handler(name):
        def call(args, session_id=None, **context):
            if not isinstance(session_id, str) or not session_id:
                return "This tool requires a native Hermes chat."
            request = {"session": session_id, "tool": name, "args": args}
            if len(json.dumps(request).encode("utf-8")) > 256 * 1024:
                return "The Cotal tool request is too large."
            with lock:
                if child.poll() is not None:
                    return "The Cotal connection host stopped. Restart the Hermes gateway."
                try:
                    send(request)
                    return results.get(timeout=90)["text"]
                except (Empty, OSError):
                    child.stdin.close()
                    return "The Cotal connection host did not answer. Restart the Hermes gateway."
        return call

    register_events(ctx, home, journals)
    register_turns(ctx, home, journals, send)
    for tool in json.loads(line)["tools"]:
        ctx.register_tool(name=tool["name"], toolset="cotal-connected", schema=tool, handler=handler(tool["name"]))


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
    row = native_read(home, session, {"kind": "binding", "route": binding["route"]})
    if row["session_key"] == binding["route"]:
        return path, binding.get("withholdText") is True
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
            binding = bound_journal(home, journals, session_id)
        except Exception:
            return
        if binding is not None:
            with lock:
                if len(pending) >= 128:
                    pending.pop(next(iter(pending)))
                pending[(session_id, turn_id)] = (binding, user_message, None)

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
            binding, user, assistant = held
            path, withheld = binding
            turn = uuid.uuid4().hex
            ts = time.time_ns() // 1_000_000

            def record(kind, **fields):
                return json.dumps({"k": kind, "rid": uuid.uuid4().hex, "key": turn, "ts": ts, **fields}) + "\n"

            text = record("start")
            if isinstance(user, str) and user:
                text += record("user", content="" if withheld else user[:16384], withheld=withheld)
            if isinstance(assistant, str) and assistant:
                text += record("assistant", content="" if withheld else assistant[:16384], withheld=withheld)
            text += record("done", outcome="cancelled" if interrupted else "success" if completed else "failure")
            try:
                if bound_journal(home, journals, session_id) == binding:
                    with path.open("a", encoding="utf-8") as journal:
                        journal.write(text)
            except Exception:
                return

    ctx.register_hook("pre_llm_call", start)
    ctx.register_hook("post_llm_call", answer)
    ctx.register_hook("on_session_end", end)


def own_review():
    """Hermes reviews a chat by itself now and then, in a turn of its own under that chat's session id. It can run
    beside the chat's next turn, and it fires every hook here."""
    try:
        from tools.skill_provenance import is_background_review
        return bool(is_background_review())
    except Exception:
        return False


def register_turns(ctx, home, journals, tell):
    """Tell the host when a connected chat's turn starts and ends. A turn whose model request is refused
    reaches no `on_session_end`, so the request's last failed attempt ends it, with Hermes's reason."""
    working, refused = set(), set()

    def connected(session):
        try:
            return bound_journal(home, journals, session) is not None
        except Exception:
            return False

    def edge(session, ended, **why):
        """Whether the host was told. The end of a turn it was told of goes out also when the chat was moved or
        archived meanwhile."""
        if own_review() or not (connected(session) or ended and session in working):
            return False
        try:
            tell({"turn": session, "at": time.time_ns() // 1_000_000, "ended": ended, **why})
        except Exception:
            return False  # The roster is best effort. The chat goes on.
        if ended:
            working.discard(session)
        else:
            working.add(session)
        return True

    def failed(session_id=None, reason=None, status_code=None, retryable=False, retry_count=None, max_retries=None, **_):
        if own_review() or (retryable and isinstance(retry_count, int) and isinstance(max_retries, int) and retry_count + 1 < max_retries):
            return
        if edge(session_id, True, reason=str(reason or ""), status=status_code if isinstance(status_code, int) else None):
            refused.add(session_id)

    def answered(session_id=None, **_):
        # Hermes went on after all, as with another provider.
        if session_id in refused and not own_review():
            refused.discard(session_id)
            edge(session_id, False)

    def started(session_id=None, **_):
        if not own_review():
            refused.discard(session_id)
        edge(session_id, False)

    ctx.register_hook("pre_llm_call", started)
    ctx.register_hook("api_request_error", failed)
    ctx.register_hook("post_api_request", answered)
    ctx.register_hook("on_session_end", lambda session_id=None, **_: edge(session_id, True))
