"""Drive the REAL model switch (plugin/cotal/model_switch.py) the adapter runs for the owner's
set-model, and the adapter's own ``model`` request, and report what they did.

Invoked by `model-switch.smoke.ts`. The upstream `gateway`, `hermes_cli` and `hermes_constants`
packages are not installed in CI, so the probe stubs the names the switch imports: the gateway's
config home, reader and model resolution, Hermes's config writer, its efforts and its reasoning
resolution. The stubs resolve from the real file on disk, so what the switch wrote is what is read
back. The switch, the adapter and its answer are the connector's own code.

Mode ``floor`` leaves ``resolve_reasoning_config`` out, as Hermes 0.18 does.
"""
from __future__ import annotations

import asyncio
import importlib
import json
import os
import sys
import tempfile
import types

PLUGIN_PARENT, MODE = sys.argv[1], sys.argv[2]

home = tempfile.mkdtemp(prefix="cotal-hermes-switch-")
config_path = os.path.join(home, "config.yaml")

# Hermes brings PyYAML and CI may not, so a JSON-backed stand-in reads and writes the file. JSON is
# YAML, so the files below are what setupProfile's YAML holds.
yaml = types.ModuleType("yaml")
yaml.safe_load = lambda fh: json.load(fh)
yaml.safe_dump = lambda data, fh: json.dump(data, fh)
sys.modules["yaml"] = yaml


def put(data):
    with open(config_path, "w") as fh:
        json.dump(data, fh)


# As the launch's setupProfile writes it.
put({"plugins": {"enabled": ["cotal"]}, "approvals": {"mode": "manual"}, "agent": {"reasoning_effort": "low"}, "model": "m-one"})


class _Path(str):
    def __truediv__(self, other):
        return _Path(os.path.join(self, other))


def _load():
    """The gateway's reader, which overlays what the file does not hold. A write keeps only the file."""
    with open(config_path) as fh:
        data = yaml.safe_load(fh) or {}
    data["managed_overlay"] = "from the gateway, never the file"
    return data


def _resolve_model(cfg):
    m = cfg.get("model", {})
    return m if isinstance(m, str) else (m.get("default") or m.get("model") or "")


WRITES = []


def _write(path, data):
    WRITES.append(str(path))
    with open(path, "w") as fh:
        yaml.safe_dump(data, fh)


def _parse(effort):
    if effort is False:
        return {"enabled": False}
    effort = str(effort or "").strip().lower()
    if effort == "none":
        return {"enabled": False}
    return {"enabled": True, "effort": effort} if effort in EFFORTS else None


EFFORTS = ("minimal", "low", "medium", "high", "xhigh", "max")
_run = types.ModuleType("gateway.run")
_run._gateway_config_home = lambda: _Path(home)
_run._load_gateway_config = _load
_run._resolve_gateway_model = _resolve_model
_config = types.ModuleType("hermes_cli.config")
_config.atomic_config_write = _write
_constants = types.ModuleType("hermes_constants")
_constants.VALID_REASONING_EFFORTS = EFFORTS
_constants.parse_reasoning_effort = _parse
if MODE != "floor":
    def _resolve_reasoning(cfg, model=""):
        per_model = ((cfg.get("agent") or {}).get("reasoning_overrides") or {}).get(model)
        return _parse(per_model if per_model is not None else (cfg.get("agent") or {}).get("reasoning_effort", ""))
    _constants.resolve_reasoning_config = _resolve_reasoning

# The adapter's own imports, as operator-commands.probe.py stubs them.
_base = types.ModuleType("gateway.platforms.base")


class BasePlatformAdapter:
    def __init__(self, config=None, platform=None):
        pass

    def build_source(self, **kw):
        return types.SimpleNamespace(**kw)


_base.BasePlatformAdapter = BasePlatformAdapter
_base.MessageEvent = lambda **kw: types.SimpleNamespace(**kw)
_base.MessageType = types.SimpleNamespace(TEXT="text", PHOTO="photo")
_base.SendResult = lambda **kw: types.SimpleNamespace(**kw)
_base.cache_image_from_bytes = lambda data, ext=".jpg": ""
_session = types.ModuleType("gateway.session")
_session.build_session_key = lambda source, **kw: ""
_cfg = types.ModuleType("gateway.config")
_cfg.Platform = lambda name: name
_cfg.PlatformConfig = type("PlatformConfig", (), {})

sys.modules.update({
    "gateway": types.ModuleType("gateway"),
    "gateway.run": _run,
    "gateway.platforms": types.ModuleType("gateway.platforms"),
    "gateway.platforms.base": _base,
    "gateway.config": _cfg,
    "gateway.session": _session,
    "hermes_cli": types.ModuleType("hermes_cli"),
    "hermes_cli.config": _config,
    "hermes_constants": _constants,
})
os.environ.setdefault("COTAL_BRIDGE_SOCKET", "/nonexistent/cotal-model-switch.sock")
os.environ.setdefault("COTAL_CONTROL_KEY", "model-switch-probe-token")
os.environ.setdefault("COTAL_CONTROL_VERSION", "1")
sys.path.insert(0, PLUGIN_PARENT)

from cotal import adapter as adapter_mod  # noqa: E402
from cotal import model_switch  # noqa: E402


class Store:
    """The session store's per-chat /model overrides, as Hermes persists them."""

    def __init__(self):
        self._entries = {"chat-a": types.SimpleNamespace(model_override={"model": "m-two"}), "chat-b": types.SimpleNamespace(model_override=None)}
        self.cleared = []

    def set_model_override(self, key, override):
        self.cleared.append(key)
        self._entries[key].model_override = override


class Runner:
    def __init__(self):
        self._session_model_overrides = {"chat-a": {"model": "m-two"}, "chat-c": {"model": "m-three"}}
        self._session_reasoning_overrides = {"chat-a": {"enabled": True, "effort": "high"}}
        self.session_store = Store()
        self.evicted = []

    def _evict_cached_agent(self, key):
        self.evicted.append(key)


CATALOG = {"provider": "custom", "models": ["m-one", "m-two"]}
READS = []


def catalog():
    READS.append(1)
    return CATALOG


def file():
    with open(config_path) as fh:
        return yaml.safe_load(fh)


def attempt(runner, model, variant, cat=catalog):
    try:
        return {"ok": model_switch.switch(runner, model, variant, catalog=cat)}
    except model_switch.SwitchRefused as e:
        return {"refused": e.code, "message": str(e)}


out = {}
before = file()
runner = Runner()
out["bad_effort"] = attempt(runner, None, "bogus")
out["unlisted"] = attempt(runner, "nope", None)
out["unreadable"] = attempt(runner, "m-two", None, lambda: {"unavailable": "no provider"})
out["refused_untouched"] = file() == before and not WRITES and runner.evicted == [] and runner._session_model_overrides != {}

out["both"] = attempt(runner, "m-two", "xhigh")
out["file_after_both"] = file()
out["overrides_after_both"] = {"model": runner._session_model_overrides, "reasoning": runner._session_reasoning_overrides, "stored": {k: e.model_override for k, e in runner.session_store._entries.items()}}
out["evicted_after_both"] = sorted(runner.evicted)

runner2 = Runner()
reads = len(READS)
out["variant_only"] = attempt(runner2, None, "none")
out["variant_only_catalog_reads"] = len(READS) - reads
out["variant_only_kept_model_overrides"] = runner2._session_model_overrides == Runner()._session_model_overrides
out["variant_only_cleared_reasoning"] = runner2._session_reasoning_overrides == {}

runner3 = Runner()
out["model_only"] = attempt(runner3, "m-one", None)
out["model_only_kept_reasoning_overrides"] = runner3._session_reasoning_overrides == Runner()._session_reasoning_overrides

# A Windows custom endpoint's profile writes the model as a block (src/launch.ts).
put({"model": {"default": "m-one", "provider": "custom", "base_url": "http://x/v1"}})
out["block"] = attempt(Runner(), "m-two", None)
out["block_file"] = file()

# With no effort set, nothing is named: the provider's default runs.
put({"model": "m-one"})
out["no_effort"] = attempt(Runner(), "m-two", None)


# The adapter's own request: the frame's fields, the catalog read off the loop, the answer's code.
class Client:
    def __init__(self):
        self.answers = []

    def answer(self, request_id, data=None, error=None, code=None):
        self.answers.append({"id": request_id, "data": data, "error": error, "code": code})


ad = adapter_mod.CotalAdapter.__new__(adapter_mod.CotalAdapter)
ad._client = Client()
ad.gateway_runner = None
adapter_mod.models.catalog = lambda: CATALOG


async def drive():
    ad._loop = asyncio.get_running_loop()
    for frame in ({"t": "model", "id": "r1", "model": "m-one"}, {"t": "model", "id": "r2", "variant": "bogus"}):
        ad.gateway_runner = Runner()
        ad._on_request(frame)
    for _ in range(50):
        if len(ad._client.answers) == 2:
            break
        await asyncio.sleep(0.02)
    ad.gateway_runner = None
    ad._on_request({"t": "model", "id": "r3", "model": "m-one"})
    for _ in range(50):
        if len(ad._client.answers) == 3:
            break
        await asyncio.sleep(0.02)


def _threadsafe(coro, loop):
    """The adapter hands work to the gateway loop from the reader thread; here both are one loop."""
    return asyncio.ensure_future(coro, loop=loop)


adapter_mod.asyncio.run_coroutine_threadsafe = _threadsafe
asyncio.run(drive())
out["adapter_answers"] = sorted(ad._client.answers, key=lambda a: a["id"])


async def adopted():
    commands = importlib.import_module("cotal.commands")
    commands.operator_commands = lambda *_: [{"target": "command", "name": name} for name in ("model", "reasoning")]
    pending = {}
    tools = sys.modules.setdefault("tools", types.ModuleType("tools"))
    tools.slash_confirm = types.SimpleNamespace(
        get_pending=pending.get, clear=pending.pop, clear_if_stale=lambda _: None,
    )
    run = Runner()
    run.config = {}
    run._session_key_for_source = lambda _: "chat-a"
    run._resolve_session_agent_runtime = lambda **_: (run._session_model_overrides["chat-a"]["model"], {})
    run._set_session_reasoning_override = lambda key, effect: run._session_reasoning_overrides.update({key: effect})
    run._resolve_session_reasoning_config = lambda **_: run._session_reasoning_overrides["chat-a"]

    async def command(event):
        if event.text == "/model expensive --session":
            pending["chat-a"] = {"command": "model"}
        else:
            assert event.text == "/model m-one --session"
            run._session_model_overrides["chat-a"] = {"model": "m-one"}

    run._handle_model_command = command
    before = file()
    switched = await model_switch.switch_session(run, object(), "m-one", "low")
    try:
        await model_switch.switch_session(run, object(), "expensive", "high")
    except model_switch.SwitchRefused as exc:
        refusal = exc.code
    else:
        refusal = None
    return {"switched": switched, "unchanged": file() == before and run._session_model_overrides["chat-c"] == {"model": "m-three"},
            "confirmation": refusal, "cleared": not pending, "reasoning": run._session_reasoning_overrides["chat-a"]["effort"]}


out["adopted"] = asyncio.run(adopted())
print("RESULT " + json.dumps(out, default=str))
