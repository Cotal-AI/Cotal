"""Check the signed-out desktop with X11, AT-SPI, pyatspi and xdotool."""

import argparse
import subprocess
import time

import pyatspi
from gi.repository import Atspi


BUTTONS = {"button", "push button"}
FIELDS = {"entry", "text"}


def find(node, name, roles, focused):
    state = node.getState()
    if (node.name == name and node.getRoleName() in roles and state.contains(pyatspi.STATE_SHOWING)
            and (not focused or state.contains(pyatspi.STATE_FOCUSED))):
        return node
    for child in node:
        if child is not None:
            match = find(child, name, roles, focused)
            if match is not None:
                return match
    return None


def wait_for(app, name, roles, focused=False):
    until = time.monotonic() + 10
    while time.monotonic() < until:
        match = find(app, name, roles, focused)
        if match is not None:
            return match
        time.sleep(0.1)
    raise AssertionError(f"Could not reach {name!r} through AT-SPI")


def send(pid, *args):
    window = subprocess.check_output(["xdotool", "getwindowfocus"], text=True).strip()
    owner = subprocess.check_output(["xdotool", "getwindowpid", window], text=True).strip()
    if owner != str(pid):
        raise AssertionError("The specified desktop process does not own the focused window")
    subprocess.run(["xdotool", *args], check=True)


def tab_to(app, pid, name):
    for _ in range(24):
        if find(app, name, BUTTONS, True) is not None:
            return
        send(pid, "key", "Tab")
        time.sleep(0.1)
    raise AssertionError(f"Tab did not reach {name!r}")


def edit(app, pid, label):
    field = wait_for(app, label, FIELDS, focused=True)
    assert field.getState().contains(pyatspi.STATE_EDITABLE), label
    assert "EditableText" in field.get_interfaces(), label
    field.queryEditableText().setTextContents("AT-SPI input")
    assert field.queryText().getText(0, -1) == "AT-SPI input", label
    send(pid, "key", "ctrl+a")
    send(pid, "type", "Keyboard input")
    until = time.monotonic() + 3
    while time.monotonic() < until:
        if field.queryText().getText(0, -1) == "Keyboard input":
            break
        time.sleep(0.05)
    else:
        raise AssertionError(f"Keyboard input did not reach {label!r}")
    send(pid, "key", "Escape")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pid", type=int, help="PID of the owned, signed-out cotal-desktop window")
    pid = parser.parse_args().pid
    desktop = Atspi.get_desktop(0)
    app = next((node for node in desktop if node.get_process_id() == pid), None)
    if app is None:
        raise AssertionError("The specified desktop process is not present on AT-SPI")
    host = "Use another Cotal host"
    wait_for(app, host, BUTTONS)
    tab_to(app, pid, host)
    send(pid, "key", "Return")
    edit(app, pid, "Cotal host sign-in URL")
    wait_for(app, host, BUTTONS, focused=True)

    send(pid, "key", "ctrl+comma")
    tab_to(app, pid, "Rename")
    send(pid, "key", "Return")
    edit(app, pid, "Computer name")
    wait_for(app, "Rename", BUTTONS, focused=True)
    print("Host URL and computer name support AT-SPI and keyboard editing with focus restored on cancel.")


if __name__ == "__main__":
    main()
