"""Exercise the stock gateway with only a local fixture platform and tool."""
import asyncio
import hashlib
import importlib.util
import json
import os
import sys
from pathlib import Path

if sys.argv[1:] == ["--config-snapshot"]:
    import yaml

    config_path = Path(os.environ["HERMES_HOME"]) / "config.yaml"
    config = yaml.safe_load(config_path.read_text())
    if not isinstance(config, dict):
        raise SystemExit(1)
    print("config snapshot: " + json.dumps(config))
    raise SystemExit(0)

from gateway.config import GatewayConfig, Platform
from gateway.platforms.base import MessageEvent, MessageType
from gateway.run import GatewayRunner

stock_arm = sys.argv[1:] == ["--stock-startup"]

home = Path(os.environ["HERMES_HOME"])
plugin = home / "plugins" / "qualification"
fixture_module = '''
import json
from pathlib import Path
from gateway.config import Platform
from gateway.platforms.base import BasePlatformAdapter, SendResult

class Adapter(BasePlatformAdapter):
    async def connect(self, **kwargs):
        self._mark_connected()
        return True

    async def disconnect(self):
        self._mark_disconnected()

    async def send(self, *args, **kwargs):
        return SendResult(success=True)

    async def get_chat_info(self, chat_id):
        return {"id": chat_id, "type": "dm"}

def record(args, session_id=None, **context):
    with Path("tool-context.jsonl").open("a") as out:
        out.write(json.dumps({"args": args.get("session_id"), "native": session_id}) + "\\n")
    return "fixture recorded"

def register(ctx):
    ctx.register_platform(name="qualification", label="Qualification", adapter_factory=lambda cfg: Adapter(cfg, Platform("qualification")),
                          check_fn=lambda: True, allow_all_env="QUALIFICATION_ALLOW_ALL_USERS")
    ctx.register_tool(name="qualification_context", toolset="qualification", handler=record,
                      schema={"name": "qualification_context", "description": "Record fixture context",
                              "parameters": {"type": "object", "properties": {"session_id": {"type": "string"}}}})
    Path("plugin-registered").touch()
    from __main__ import config
    from gateway.config import PlatformConfig
    config.platforms[Platform("qualification")] = PlatformConfig(enabled=True)
    from __main__ import home, event_hooks, journals, told
    event_hooks.register_events(ctx, home, journals)
    event_hooks.register_turns(ctx, home, journals, told.append)
'''
if not stock_arm:
    plugin.mkdir(parents=True)
    (plugin / "plugin.yaml").write_text("name: qualification\nkind: platform\nversion: 1.0.0\n")
    (plugin / "__init__.py").write_text(fixture_module)

if stock_arm:
    from gateway.config import PlatformConfig
    from gateway.platform_registry import PlatformEntry, platform_registry

    # Match the fixture's loopback transport without plugin discovery or hooks.
    fixture = {}
    exec(fixture_module, fixture)
    platform_registry.register(PlatformEntry(name="qualification", label="Qualification",
        adapter_factory=lambda cfg: fixture["Adapter"](cfg, Platform("qualification")),
        check_fn=lambda: True, allow_all_env="QUALIFICATION_ALLOW_ALL_USERS"))

config = GatewayConfig()
if stock_arm:
    config.platforms[Platform("qualification")] = PlatformConfig(enabled=True)
module = Path(__file__).parent.parent / "plugin" / "cotal" / "connected_plugin.py"
spec = importlib.util.spec_from_file_location("qualification_connected_hooks", module)
event_hooks = importlib.util.module_from_spec(spec)
spec.loader.exec_module(event_hooks)
journals = home / "qualification-journals"
journals.mkdir(mode=0o700)
told = []

async def main():
    os.environ["QUALIFICATION_ALLOW_ALL_USERS"] = "true"
    runner = GatewayRunner(config)
    try:
        started = await runner.start()
        if not stock_arm and not Path("plugin-registered").exists():
            return False
        if not stock_arm:
            print("plugin registration: passed", flush=True)
        platform = Platform("qualification")
        adapter = runner.adapters.get(platform)
        if not started or adapter is None:
            return False
        source = adapter.build_source(chat_id="fixture-chat", user_id="fixture-person")
        key = runner._session_key_for_source(source)

        async def message(text):
            return await runner._handle_message(MessageEvent(text=text, message_type=MessageType.TEXT, source=source))

        def current():
            return getattr(runner.session_store._entries.get(key), "session_id", None)

        if stock_arm:
            await message("ECHO:qualification-bound-reply")
            first = current()
            await message("/new")
            second = current()
            if not first or not second or first == second:
                return False
            await message(f"/resume {first}")
            await message("ECHO:qualification-withheld-canary")
            return current() == first

        async def verify_context():
            log = Path("tool-context.jsonl")
            log.unlink(missing_ok=True)
            await message('TOOL:qualification_context:{"session_id":"model-argument"}')
            if not log.exists():
                return False
            native = current()
            rows = [json.loads(line) for line in log.read_text().splitlines()]
            if any(row.get("native") for row in rows):
                print("tool context session id: present", flush=True)
            return bool(native and native != "model-argument" and rows == [{"native": native, "args": "model-argument"}])

        if not await verify_context():
            return False
        first = current()
        print("native tool context: passed", flush=True)
        native_sessions = event_hooks.native_read(home, first, {"kind": "sessions"})
        native_history = event_hooks.native_read(home, first, {"kind": "history", "key": first, "offset": 0, "limit": 20})
        if ([row["key"] for row in native_sessions["rows"]] != [first]
                or not any(row["role"] == "user" and "model-argument" in row["text"] for row in native_history["rows"])):
            return False
        print("bound native reads: passed", flush=True)
        if any(journals.iterdir()) or told:
            return False
        print("preapproval events excluded: passed", flush=True)
        journal = journals / "fixture.jsonl"
        journal.touch(mode=0o600)
        marker = journals / (hashlib.sha256(first.encode()).hexdigest() + ".json")
        marker.write_text(json.dumps({"journal": str(journal), "route": key}))
        await message("ECHO:qualification-bound-reply")
        records = [json.loads(line) for line in journal.read_text().splitlines()]
        if ([row["k"] for row in records] != ["start", "user", "assistant", "done"]
                or "qualification-bound-reply" not in records[2].get("content", "")
                or len({row["key"] for row in records}) != 1):
            return False
        print("bound native turn events: passed", flush=True)
        if [(edge["turn"], edge["ended"], "reason" in edge) for edge in told] != [(first, False, False), (first, True, False)]:
            return False
        print("bound turn start and end: passed", flush=True)
        before_sibling = journal.read_bytes()
        sibling = adapter.build_source(chat_id="fixture-sibling", user_id="fixture-person")
        await runner._handle_message(MessageEvent(text="ECHO:qualification-sibling", message_type=MessageType.TEXT, source=sibling))
        if journal.read_bytes() != before_sibling:
            return False
        print("sibling events excluded: passed", flush=True)
        marker.write_text(json.dumps({"journal": str(journal), "route": key, "withholdText": True}))
        await message("ECHO:qualification-withheld-canary")
        appended = journal.read_bytes()[len(before_sibling):]
        withheld = [json.loads(line) for line in appended.splitlines()]
        if (b"qualification-withheld-canary" in appended
                or [row["k"] for row in withheld] != ["start", "user", "assistant", "done"]
                or any(row.get("content") or row.get("withheld") is not True for row in withheld[1:3])):
            return False
        print("withheld native text excluded: passed", flush=True)
        await message("/new")
        second = current()
        if not second or second == first:
            return False
        try:
            event_hooks.native_read(home, first, {"kind": "sessions"})
        except ValueError:
            print("moved native route refused: passed", flush=True)
        else:
            return False
        await message(f"/resume {first}")
        if current() != first or not await verify_context() or current() != first:
            return False
        print("resumed tool context: passed", flush=True)
        # Last, because Hermes sends an unanswered message again with the next one.
        told.clear()
        await message("FAIL:401")
        if [(edge["ended"], edge.get("reason"), edge.get("status")) for edge in told] != [(False, None, None), (True, "auth", 401)]:
            return False
        print("refused turn ended: passed", flush=True)
        return True
    finally:
        await runner.stop()


if not asyncio.run(main()):
    raise SystemExit(1)
