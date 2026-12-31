"""The slash commands a Hermes seat never runs for its owner, because they widen what its launch fixed.

A seat's approvals are what its launch set: ``approvals.mode`` in the managed profile, or the
operator's own profile. The seat offers no way to widen them, so it neither lists nor runs:

- ``/yolo`` and every alias Hermes resolves to it, which turns command approvals off for the chat;
- ``/approvals``, which can change the profile's approval mode;
- ``/approve`` with ``session`` or ``always``, which approves a command and remembers its pattern for
  the session or in the profile's permanent allowlist. The owner answers an approval on the prompt
  desk, whose choices say what each one remembers;
- ``/memory approval`` and ``/skills approval``, which switch the review of the agent's memory and
  skill writes on or off in the profile.

The command is read the way the gateway reads it: the first word after the slash, in lower case,
without a ``@bot`` suffix, resolved through Hermes's own registry so an alias resolves to its command.
"""
from __future__ import annotations

from typing import Optional

# A whole command that widens approvals.
WIDENING = frozenset({"yolo", "approvals"})
# The arguments of /approve that remember an approval beyond the one command.
REMEMBERING = frozenset({"session", "always", "permanent", "permanently"})
# The commands whose ``approval`` subcommand switches a write review gate.
GATED = frozenset({"memory", "skills"})


def _canonical(word: str) -> str:
    from hermes_cli.commands import resolve_command

    raw = word.lower().lstrip("/").split("@", 1)[0]
    cmd = resolve_command(raw)
    return cmd.name if cmd is not None else raw


def widening_name(name: str) -> Optional[str]:
    """The widening command ``name`` resolves to, or None."""
    canonical = _canonical(name)
    return canonical if canonical in WIDENING else None


def widening_turn(text: str) -> Optional[str]:
    """What a turn's text would widen, as the slash command that does it, or None."""
    stripped = (text or "").lstrip()
    if not stripped.startswith("/"):
        return None
    words = stripped.split()
    first = words[0]
    if "/" in first[1:].split("@", 1)[0]:
        return None
    canonical = _canonical(first)
    args = [w.lower() for w in words[1:]]
    if canonical in WIDENING:
        return f"/{canonical}"
    if canonical == "approve" and REMEMBERING.intersection(args):
        return f"/approve {' '.join(a for a in args if a in REMEMBERING)}"
    if canonical in GATED and args[:1] == ["approval"]:
        return f"/{canonical} approval"
    return None
