"""Drive the REAL Cotal adapter's ``commands`` request (plugin/cotal/commands.py) and report the list
it answers.

Invoked by `operator-commands.smoke.ts`. The upstream `gateway`, `hermes_cli` and `agent` packages
are not installed in CI, so the probe stubs the names the plugin imports from them: a small command
registry with Hermes's availability rule, one plugin command, two skill commands and the slash
access policy. The adapter and the list it builds are the connector's own code. The probe prints the
answers and the TypeScript side grades them.
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
import types
from dataclasses import dataclass

PLUGIN_PARENT = sys.argv[1]

# ---- stub ONLY the upstream imports --------------------------------------------------------
_base = types.ModuleType("gateway.platforms.base")


class BasePlatformAdapter:
    def __init__(self, config=None, platform=None):
        pass

    def build_source(self, **kw):
        return types.SimpleNamespace(platform=types.SimpleNamespace(value="cotal"), **kw)


class MessageEvent:
    def __init__(self, **kw):
        self.__dict__.update(kw)


class MessageType:
    TEXT = "text"


class SendResult:
    def __init__(self, **kw):
        pass


_base.BasePlatformAdapter = BasePlatformAdapter
_base.MessageEvent = MessageEvent
_base.MessageType = MessageType
_base.SendResult = SendResult
_base.cache_image_from_bytes = lambda data, ext=".jpg": ""
_session = types.ModuleType("gateway.session")
_session.build_session_key = lambda source, **kw: ""
_cfg = types.ModuleType("gateway.config")


class Platform:
    def __init__(self, name):
        self.name = name


class PlatformConfig:
    pass


_cfg.Platform = Platform
_cfg.PlatformConfig = PlatformConfig


@dataclass
class CommandDef:
    name: str
    description: str
    args_hint: str = ""
    cli_only: bool = False
    gateway_config_gate: str | None = None
    aliases: tuple = ()


_commands = types.ModuleType("hermes_cli.commands")
_commands.COMMAND_REGISTRY = [
    CommandDef("status", "Show session info"),
    CommandDef("model", "Switch model", "[model]"),
    CommandDef("compress", "Compress the context", aliases=("compact",)),
    CommandDef("resume", "Resume a session", "[name]"),
    CommandDef("paste", "Paste from the clipboard", cli_only=True),
    CommandDef("verbose", "Toggle tool progress", cli_only=True, gateway_config_gate="display.verbose"),
    CommandDef("quiet", "Hide tool progress", cli_only=True, gateway_config_gate="display.quiet"),
    # Widens the approvals the launch set, so the seat never lists it (permissions.py).
    CommandDef("yolo", "Toggle YOLO mode", aliases=("unsafe",)),
    CommandDef("approvals", "Set the approval mode"),
]
# Hermes's rule: a command not marked CLI-only, or a CLI-only one whose config gate is on.
_commands._is_gateway_available = lambda cmd, gates: not cmd.cli_only or (cmd.gateway_config_gate is not None and cmd.name in gates)
_commands._resolve_config_gates = lambda: {"verbose"}
_commands._iter_plugin_command_entries = lambda: [("deploy", "Deploy the site", "<env>"), ("unsafe", "A plugin reusing the alias", "")]
# Hermes's resolver: a name or an alias, without its slash, to its command.
_commands.resolve_command = lambda name: next((c for c in _commands.COMMAND_REGISTRY if name in (c.name, *c.aliases)), None)
# The gateway checks slash access only for a command its registry knows.
_commands.is_gateway_known_command = lambda name: name in {c.name for c in _commands.COMMAND_REGISTRY}

_skills = types.ModuleType("agent.skill_commands")
_skills.get_skill_commands = lambda: {
    "/release-notes": {"name": "release-notes", "description": "Write release notes"},
    "/blank": {},
    "/cotal-only": {"name": "cotal_only"},
}
_skill_utils = types.ModuleType("agent.skill_utils")
SKILL_PLATFORMS = []


def get_disabled_skill_names(platform=None):
    SKILL_PLATFORMS.append(platform)
    return {"cotal_only", "not-installed"} if platform == "cotal" else set()


_skill_utils.get_disabled_skill_names = get_disabled_skill_names
_plugins = types.ModuleType("hermes_cli.plugins")
_plugins.get_plugin_manager = lambda: types.SimpleNamespace(list_plugins=lambda: [])

POLICY = {"enabled": False}
SEEN = []
_access = types.ModuleType("gateway.slash_access")


class Policy:
    def __init__(self, enabled):
        self.enabled = enabled

    def can_run(self, user_id, name):
        return user_id == "operator" and name in {"status", "help"}


def policy_for_source(config, source):
    SEEN.append({"config": config, "user": source.user_id, "chat": source.chat_id})
    return Policy(POLICY["enabled"])


_access.policy_for_source = policy_for_source

sys.modules.update(
    {
        "gateway": types.ModuleType("gateway"),
        "gateway.platforms": types.ModuleType("gateway.platforms"),
        "gateway.platforms.base": _base,
        "gateway.config": _cfg,
        "gateway.session": _session,
        "gateway.slash_access": _access,
        "hermes_cli": types.ModuleType("hermes_cli"),
        "hermes_cli.commands": _commands,
        "hermes_cli.plugins": _plugins,
        "agent": types.ModuleType("agent"),
        "agent.skill_commands": _skills,
        "agent.skill_utils": _skill_utils,
    }
)

# The adapter's constructor builds the bridge client singleton, which reads this path and does not
# dial it. The request under test never touches the socket.
os.environ.setdefault("COTAL_BRIDGE_SOCKET", "/nonexistent/cotal-operator-commands.sock")
os.environ.setdefault("COTAL_CONTROL_KEY", "operator-commands-probe-token")
os.environ.setdefault("COTAL_CONTROL_VERSION", "1")
sys.path.insert(0, PLUGIN_PARENT)

from cotal.adapter import CotalAdapter  # noqa: E402

adapter = CotalAdapter(PlatformConfig())
out = {}
try:
    asyncio.run(adapter._commands())
    out["no_runner"] = None
except RuntimeError as e:
    out["no_runner"] = str(e)
adapter.gateway_runner = types.SimpleNamespace(config="the-gateway-config")
out["open"] = asyncio.run(adapter._commands())["commands"]
POLICY["enabled"] = True
out["gated"] = asyncio.run(adapter._commands())["commands"]
out["extensions"] = asyncio.run(adapter._native({"t": "native", "kind": "extensions"}))["rows"]
out["skillPlatforms"] = list(SKILL_PLATFORMS)
out["seen"] = list(SEEN)


async def handler(event):
    return event.text


POLICY["enabled"] = False
adapter.gateway_runner._handle_compress_command = handler
adapter.gateway_runner._handle_resume_command = handler
adapter.gateway_runner._is_user_authorized = lambda _: True
adapter.gateway_runner._session_key_for_source = lambda _: "operator"
adapter.gateway_runner._running_agents = {}
adapter._active_sessions = {}


async def execute(name, args=""):
    try:
        return await adapter._session_request({"t": "session_command", "name": name, "args": args})
    except Exception as exc:
        return {"code": getattr(exc, "code", None), "message": str(exc)}


out["compact"] = asyncio.run(execute("compact"))
out["resume"] = asyncio.run(execute("resume", "First chat"))
out["cross_room"] = asyncio.run(execute("resume", "--all"))
out["bad_compact"] = asyncio.run(execute("compact", "--preview"))
os.environ["COTAL_HERMES_MANAGED"] = "1"
try:
    asyncio.run(adapter._session_request({"t": "busy_mode", "mode": "queue"}))
except Exception as exc:
    out["unsupported_busy"] = {
        "code": getattr(exc, "code", None), "message": str(exc),
        "unchanged": not hasattr(adapter.gateway_runner, "_busy_input_mode")
        and not hasattr(adapter.gateway_runner, "_busy_text_mode") and not hasattr(adapter, "_busy_text_mode"),
    }
print("RESULT " + json.dumps(out))
