"""Exercise the live fork's plugin export and resume.py's ``fork-snapshot`` on installed Hermes 0.19.0.

Run with that Hermes's Python: python -I live-fork.probe.py <plugin parent> <resume.py>
"""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import types

sys.path.insert(0, str(Path(sys.argv[1]).resolve(strict=True)))
from hermes_state import SessionDB  # noqa: E402
from cotal import native  # noqa: E402

SCRIPT = Path(sys.argv[2]).resolve(strict=True)
SESSION = "20261204_210000_abcdef"


def main(root: Path) -> None:
    cwd = str(root / "project")
    os.mkdir(cwd)
    gateway = root / "gateway"
    gateway.mkdir()
    db = SessionDB(db_path=gateway / "state.db")
    db.create_session(SESSION, "cotal", model="mock-model")
    db.set_session_title(SESSION, "Operator chat")
    db.append_message(SESSION, "user", "ECHO:alpha-123")
    db.append_message(SESSION, "assistant", "alpha-123 — ünïcode", finish_reason="stop")

    source = object()
    running: dict = {}
    runner = types.SimpleNamespace(
        _session_key_for_source=lambda s: "operator" if s is source else "other",
        _running_agents=running,
        session_store=types.SimpleNamespace(_entries={"operator": types.SimpleNamespace(session_id=SESSION)}),
        _session_db=types.SimpleNamespace(_db=db),
    )

    def refused(code, *args):
        try:
            native.fork_source(runner, source, *args)
        except native.NativeRefused as e:
            assert e.code == code, (e.code, code)
            return
        raise AssertionError("fork_source answered")

    os.environ.pop(native.MANAGED_ENV, None)
    refused("bad-request", cwd)
    os.environ[native.MANAGED_ENV] = "1"
    refused("bad-request", "relative")
    running["operator"] = object()
    refused("failed-precondition", cwd)
    running.clear()
    first = native.fork_source(runner, source, cwd)
    assert first == native.fork_source(runner, source, cwd), "the export is the same bytes while nothing changes"
    exported = json.loads(first["snapshot"])
    assert first["session"] == SESSION and exported["cwd"] == cwd and exported["session"] == SESSION and exported["title"] == "Operator chat"
    assert [m["content"] for m in exported["messages"]] == ["ECHO:alpha-123", "alpha-123 — ünïcode"]
    text = first["snapshot"]
    revision = hashlib.sha256(text.encode()).hexdigest()
    reference = "hfr1_" + "b" * 24

    def fork(name, **change):
        seat = root / name
        seat.mkdir(exist_ok=True)
        session = change.pop("source", SESSION)
        approval = {"cwd": cwd, "store": "live:rt-1", "revision": revision, "reference": reference, "snapshot": text, **change}
        result = subprocess.run([sys.executable, "-I", str(SCRIPT), "fork-snapshot", session, str(seat)],
                                input=json.dumps(approval), capture_output=True, text=True, timeout=60, env={**os.environ, "HERMES_HOME": str(seat)})
        return result, seat

    def rejected(name, **change):
        result, seat = fork(name, **change)
        assert result.returncode == 3 and not result.stdout and "list it again" in result.stderr, result
        assert not (seat / "cotal-resume.json").exists()

    result, seat = fork("seat")
    assert result.returncode == 0, result
    marker = json.loads(result.stdout)
    assert marker["source"] == reference and marker["created"] is True and set(marker["retained"]) == {"store", "revision"}
    copy = SessionDB(db_path=seat / "state.db", read_only=True)
    try:
        assert [m["content"] for m in copy.get_messages_as_conversation(marker["fork"])] == ["ECHO:alpha-123", "alpha-123 — ünïcode"]
        row = copy.get_session(marker["fork"])
        assert row["cwd"] == cwd and row["title"] == "Operator chat" and row["model"] == "mock-model"
        assert json.loads(row["model_config"]) == {"_branched_from": SESSION}, row["model_config"]
    finally:
        copy.close()
    again, _ = fork("seat")
    assert again.returncode == 3 and "fresh name" in again.stderr, again
    reopened = subprocess.run([sys.executable, "-I", str(SCRIPT), "fork-retained", str(seat), reference, cwd], capture_output=True, text=True, timeout=60)
    assert reopened.returncode == 0 and json.loads(reopened.stdout)["fork"] == marker["fork"], reopened

    rejected("digest", revision="0" * 64)
    rejected("store", store="a" * 64)
    rejected("cwd", cwd=str(root / "elsewhere"))
    rejected("session", source="20261204_210000_ffffff")
    other = json.dumps({**exported, "format": "other"})
    rejected("format", snapshot=other, revision=hashlib.sha256(other.encode()).hexdigest())
    rejected("extra", extra="x")

    db.append_message(SESSION, "user", "later")
    assert native.fork_source(runner, source, cwd)["snapshot"] != text, "a new message changes the export"
    db.close()
    print("hermes live fork: plugin export refusals, exact snapshot fork, retained reopen, and approval mismatches passed")


with tempfile.TemporaryDirectory(prefix="hermes-live-fork-") as temp:
    main(Path(temp).resolve())
