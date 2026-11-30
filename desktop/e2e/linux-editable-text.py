"""Run against an unpacked Linux desktop in a disposable X11 session with AT-SPI."""

import os
from pathlib import Path
import subprocess
import sys
import time

import pyatspi


def wait_for(check, label):
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        result = check()
        if result is not None:
            return result
        time.sleep(0.05)
    raise AssertionError(f"Timed out waiting for {label}")


def tree(node):
    yield node
    for child in node:
        if child is not None:
            yield from tree(child)


def node(pid, label, roles, focused=False):
    def find():
        for app in pyatspi.Registry.getDesktop(0):
            if app.get_process_id() != pid:
                continue
            for item in tree(app):
                if item.name != label or item.getRoleName() not in roles:
                    continue
                state = item.getState()
                if state.contains(pyatspi.STATE_SHOWING) and (not focused or state.contains(pyatspi.STATE_FOCUSED)):
                    return item
        return None

    return wait_for(find, label)


def activate(pid, label, *roles):
    action = node(pid, label, roles).queryAction()
    assert action.doAction(0), label


def xdo(*args):
    subprocess.run(["xdotool", *args], check=True, timeout=15)


def focus(pid, title):
    xdo("search", "--sync", "--onlyvisible", "--all", "--pid", str(pid),
        "--name", f"^{title}$", "windowfocus", "--sync")


def entry(pid, label):
    focus(pid, label)
    item = node(pid, label, ("entry", "text"), focused=True)
    assert item.getState().contains(pyatspi.STATE_EDITABLE), label
    assert "EditableText" in item.get_interfaces(), label
    return item


def read(item):
    text = item.queryText()
    return text.getText(0, text.characterCount)


def check_editors(pid):
    url = "https://example.test/api/auth"
    focus(pid, "Cotal")
    activate(pid, "Use another Cotal host", "push button", "button")
    host = entry(pid, "Cotal host sign-in URL")
    assert host.queryEditableText().setTextContents(url)
    assert read(host) == url
    xdo("key", "Return")
    focus(pid, "Cotal")
    node(pid, "Edit URL", ("push button", "button"), focused=True)
    activate(pid, "Edit URL", "push button", "button")
    host = entry(pid, "Cotal host sign-in URL")
    assert read(host) == url
    assert host.queryEditableText().setTextContents("https://discard.example.test")
    xdo("key", "Escape")
    focus(pid, "Cotal")
    node(pid, "Edit URL", ("push button", "button"), focused=True)
    activate(pid, "Edit URL", "push button", "button")
    assert read(entry(pid, "Cotal host sign-in URL")) == url
    xdo("key", "Escape")
    focus(pid, "Cotal")

    activate(pid, "Settings", "page tab")
    activate(pid, "Rename", "push button", "button")
    name = entry(pid, "Computer name")
    original = read(name)
    assert name.queryEditableText().setTextContents("Test computer")
    xdo("key", "End")
    xdo("type", "--delay", "30", " name")
    assert read(name) == "Test computer name"
    xdo("key", "Escape")
    focus(pid, "Cotal")
    node(pid, "Rename", ("push button", "button"), focused=True)
    activate(pid, "Rename", "push button", "button")
    assert read(entry(pid, "Computer name")) == original
    xdo("key", "Escape")
    print("Both desktop entries support AT-SPI edits and keyboard controls.")


if __name__ == "__main__":
    binary = Path(sys.argv[1]).resolve(strict=True)
    with subprocess.Popen([binary], env={**os.environ, "DO_NOT_TRACK": "1"}) as app:
        try:
            check_editors(app.pid)
        finally:
            if app.poll() is None:
                app.terminate()
                try:
                    app.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    app.kill()
