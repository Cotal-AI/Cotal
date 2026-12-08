"""Exercise the bound copy through the launcher's subprocess on installed Hermes 0.19.0."""
import hashlib
import json
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile

from hermes_state import SessionDB


def main(script: Path, root: Path) -> None:
    source, replacement = root / "source%?#", root / "replacement"
    cwd, elsewhere = str(root / "project"), str(root / "elsewhere")
    for path in (source, replacement, Path(cwd), Path(elsewhere)):
        path.mkdir()
    native_id = "20261202_040000_111111"
    reference = "hfr1_" + "a" * 24

    def seed(home, text):
        db = SessionDB(db_path=home / "state.db")
        try:
            db.create_session(native_id, "cli", cwd=cwd, model="fixture")
            db.set_session_title(native_id, "Fixture session")
            db.append_message(native_id, "user", "Fixture request", timestamp=1764620000)
            db.append_message(native_id, "assistant", text, finish_reason="stop", timestamp=1764620001)
            db.end_session(native_id, "exit")
        finally:
            db.close()

    def snapshot(home=source, directory=cwd):
        return read_bound_source(str(home), native_id, directory)[0]

    def digest(home):
        return hashlib.sha256((home / "state.db").read_bytes()).hexdigest()

    def copy(home, name, binding=None):
        destination = root / name
        destination.mkdir(exist_ok=True)
        args = [sys.executable, "-I", str(script), "fork" if binding is None else "fork-bound", str(home), native_id, str(destination)]
        result = subprocess.run(args, input=json.dumps({**binding, "reference": reference}) if binding is not None else "", capture_output=True, text=True, timeout=30)
        return result, destination

    def refused(home, name, approval):
        result, dest = copy(home, name, approval)
        assert result.returncode == 3 and not result.stdout and "list it again" in result.stderr, result
        assert not (dest / "state.db").exists() and not (dest / "cotal-resume.json").exists()

    def copied(result, dest, content, expected_source=native_id):
        assert result.returncode == 0, result
        fork = json.loads(result.stdout)
        assert fork["source"] == expected_source and fork["fork"] != native_id and fork["created"] is True
        db = SessionDB(db_path=dest / "state.db", read_only=True)
        try:
            assert db.get_messages_as_conversation(fork["fork"])[-1]["content"] == content
        finally:
            db.close()
        return fork

    def recover(dest, directory=cwd, ref=reference):
        args = [sys.executable, "-I", str(script), "fork-retained", str(dest), ref, directory]
        return subprocess.run(args, capture_output=True, text=True, timeout=30)

    read_bound_source = runpy.run_path(str(script))["read_bound_source"]
    seed(source, "Approved assistant text")
    seed(replacement, "Different assistant text")
    approved = snapshot()
    before = digest(source)
    def catalog(directory):
        args = [sys.executable, "-I", str(script), "list-bound", str(source), directory]
        result = subprocess.run(args, check=True, capture_output=True, text=True, timeout=30)
        assert "Approved assistant text" not in result.stdout and "Fixture request" not in result.stdout
        return json.loads(result.stdout)
    rows = catalog(cwd)
    assert rows["store"] == approved["store"] and rows["supported"] and len(rows["sessions"]) == 1
    assert rows["sessions"][0]["revision"] == approved["revision"] and rows["sessions"][0]["state"] == "saved"
    assert catalog(elsewhere)["sessions"] == [] and digest(source) == before
    result, dest = copy(source, "valid", approved)
    fork = copied(result, dest, "Approved assistant text", reference)
    marker = dest / "cotal-resume.json"
    assert native_id not in marker.read_text() and marker.stat().st_mode & 0o077 == 0 and digest(source) == before
    result, _ = copy(source, "valid", approved)
    assert result.returncode == 3 and "choose a fresh name" in result.stderr and (dest / "state.db").exists()
    missing_source = root / "unavailable-original"
    source.rename(missing_source)
    kept = digest(dest)
    result = recover(dest)
    assert result.returncode == 0 and json.loads(result.stdout) == {**fork, "created": False}, result
    assert digest(dest) == kept
    missing_source.rename(source)
    absent = root / "missing-retained"
    for result in (recover(absent), recover(dest, elsewhere), recover(dest, ref="hfr1_" + "b" * 24)):
        assert result.returncode == 3 and not result.stdout and "retained Hermes fork is missing or changed" in result.stderr, result
    assert not absent.exists()
    marker.chmod(0o644)
    result = recover(dest)
    assert result.returncode == 3 and not result.stdout, result
    marker.chmod(0o600)
    db = SessionDB(db_path=dest / "state.db")
    try:
        db.append_message(fork["fork"], "assistant", "Changed retained copy")
    finally:
        db.close()
    result = recover(dest)
    assert result.returncode == 3 and not result.stdout, result
    result, _ = copy(source, source.name, approved)
    assert result.returncode == 3 and digest(source) == before
    refused(source, "wrong-cwd", {**approved, "cwd": elsewhere})

    db = SessionDB(db_path=source / "state.db")
    try:
        db.set_session_title(native_id, "Edited after listing")
    finally:
        db.close()
    new = snapshot()
    assert approved["store"] == new["store"] and approved["revision"] != new["revision"]
    changed = digest(source)
    refused(source, "same-store-stale", approved)
    assert digest(source) == changed

    # The configured path and ID stayed the same, but the file is a different store.
    (source / "state.db").rename(root / "approved.db")
    (replacement / "state.db").rename(source / "state.db")
    replacement_digest = digest(source)
    assert snapshot()["store"] != new["store"]
    refused(source, "replacement-stale", new)
    assert digest(source) == replacement_digest
    # Legacy explicit mode retains the original behavior on a normal profile path.
    source.rename(root / "legacy-source")
    copied(*copy(root / "legacy-source", "legacy"), "Different assistant text")
    print("bound Hermes fork: source guard, opaque retained recovery without original, stale/missing/wrong local copy refusal, and legacy passed")


with tempfile.TemporaryDirectory(prefix="hermes-bound-fork-") as temp:
    main(Path(sys.argv[1]).resolve(strict=True), Path(temp).resolve())
