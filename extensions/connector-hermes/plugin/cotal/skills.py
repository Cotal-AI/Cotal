"""Read the gateway's skill commands and refresh the managed profile between turns."""

from __future__ import annotations

import os
from typing import Any

from . import native


def live() -> bool:
    return (
        os.getenv("COTAL_HERMES_MANAGED") == "1"
        and bool(os.getenv("COTAL_SKILLS_DIR"))
        and os.getenv("COTAL_HERMES_LIVE_SKILLS") == "1"
    )


def listed(source: Any) -> dict:
    from agent.skill_commands import get_skill_commands
    from agent.skill_utils import get_disabled_skill_names

    disabled = get_disabled_skill_names(platform=source.platform.value)
    return {"skills": [
        {"name": info["name"], "path": info["skill_md_path"]}
        for info in get_skill_commands().values()
        if info["name"] not in disabled
    ]}


def refresh(runner: Any) -> None:
    from agent.prompt_builder import clear_skills_system_prompt_cache
    from agent.skill_commands import scan_skill_commands

    if not live():
        raise RuntimeError("This Hermes profile cannot refresh managed skills while it runs.")
    if runner._running_agents:
        raise native.NativeRefused("failed-precondition", "Wait for the Hermes turn to finish.")

    # A resumed conversation restores its saved system prompt even with a fresh agent.
    db = native._db(runner)
    for session in runner.session_store.list_sessions():
        db.update_system_prompt(session.session_id, None)
    clear_skills_system_prompt_cache(clear_snapshot=True)
    with runner._agent_cache_lock:
        for agent, *_ in runner._agent_cache.values():
            if hasattr(agent, "_cached_system_prompt"):
                agent._cached_system_prompt = None
    scan_skill_commands()
