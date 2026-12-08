"""The owner's ``set-model`` on a Hermes seat (src/commands.ts): the model and the reasoning effort the
whole gateway runs from its next turn, in every chat.

The managed profile's ``config.yaml`` holds both, as the launch wrote them (``model`` and
``agent.reasoning_effort``). The gateway reads that file again for every turn, builds a new agent
when the model changed, and gives each turn the effort it resolves then, so a write lands from the
next turn. A chat's own ``/model`` or ``/reasoning`` would still win there, so the switch also clears
those per-chat overrides, in memory and in the session store, and the answer is true in every chat.

The answer is read back through Hermes's own resolution of the file, not taken from the request. A
model the provider does not list and an effort this Hermes does not take are refused before
anything is written. The functions used are Hermes's own across the supported 0.18 to 0.21 range.
"""
from __future__ import annotations

import logging
from typing import Any, Callable, Optional

logger = logging.getLogger(__name__)


class SwitchRefused(Exception):
    """Hermes would not run the switch, and nothing was written. ``code`` is the refusal's."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def effort_name(reasoning: Optional[dict]) -> Optional[str]:
    """The effort a resolved reasoning config stands for: ``none`` when thinking is off, and absent
    when nothing is set and the provider's default applies."""
    if not isinstance(reasoning, dict):
        return None
    if reasoning.get("enabled") is False:
        return "none"
    effort = reasoning.get("effort")
    return str(effort) if effort else None


def _hermes() -> dict:
    """Hermes's own config path, readers, writer and resolvers."""
    import gateway.run as run
    import yaml
    from hermes_cli.config import atomic_config_write
    from hermes_constants import VALID_REASONING_EFFORTS, parse_reasoning_effort

    path = run._gateway_config_home() / "config.yaml"

    def raw() -> dict:
        # The file as written, without the gateway's overlays, so a write keeps only what it held.
        with open(path, encoding="utf-8") as f:
            data = yaml.safe_load(f)
        return data if isinstance(data, dict) else {}

    def effort(cfg: dict, model: str) -> Optional[dict]:
        try:
            from hermes_constants import resolve_reasoning_config
        except ImportError:  # 0.18 reads the global effort only
            agent = cfg.get("agent") if isinstance(cfg.get("agent"), dict) else {}
            return parse_reasoning_effort(agent.get("reasoning_effort", ""))
        return resolve_reasoning_config(cfg, model)

    return {
        "path": path,
        "raw": raw,
        "load": run._load_gateway_config,
        "write": atomic_config_write,
        "model": run._resolve_gateway_model,
        "effort": effort,
        "efforts": ["none", *VALID_REASONING_EFFORTS],
    }


def _listed(catalog: Callable[[], dict], model: str) -> None:
    """Refuse a model the provider Hermes resolves does not list, and refuse when the list cannot be
    read: a model Hermes cannot reach is found mid-turn, after the switch answered."""
    listed = catalog()
    if "unavailable" in listed:
        raise SwitchRefused("failed-precondition", f"Hermes cannot list its models to check {model}: {listed['unavailable']}")
    if model not in listed.get("models", []):
        raise SwitchRefused("not-found", f"the {listed.get('provider')} provider Hermes runs lists no model {model}")


def _clear_overrides(runner: Any, *, model: bool, effort: bool) -> None:
    """Drop each chat's own ``/model`` (``model``) and ``/reasoning`` (``effort``) override, so the
    profile's value is the one every chat runs. Each chat's cached agent goes too."""
    keys: set = set()
    if model:
        overrides = getattr(runner, "_session_model_overrides", None) or {}
        keys.update(overrides)
        overrides.clear()
        store = getattr(runner, "session_store", None)
        entries = getattr(store, "_entries", None) or {}
        for key, entry in list(entries.items()):
            if getattr(entry, "model_override", None):
                keys.add(key)
                try:
                    store.set_model_override(key, None)
                except Exception:
                    logger.exception("cotal: could not clear the stored model override of %s", key)
    if effort:
        overrides = getattr(runner, "_session_reasoning_overrides", None) or {}
        keys.update(overrides)
        overrides.clear()
    for key in keys:
        try:
            runner._evict_cached_agent(key)
        except Exception:
            logger.exception("cotal: could not drop the cached agent of %s", key)


def switch(runner: Any, model: Optional[str], variant: Optional[str], *, catalog: Callable[[], dict], hermes: Optional[dict] = None) -> dict:
    """Write ``model`` and ``variant`` (each None to keep it) to the profile and answer what Hermes
    now resolves: ``{"model", "variant"?}``. Raises :class:`SwitchRefused` with nothing written."""
    h = hermes or _hermes()
    if variant is not None and variant not in h["efforts"]:
        raise SwitchRefused("failed-precondition", f"Hermes takes the reasoning efforts {', '.join(h['efforts'])}, not \"{variant}\"")
    if model is not None:
        _listed(catalog, model)
    cfg = h["raw"]()
    if model is not None:
        current = cfg.get("model")
        # A Windows custom endpoint writes the model as a block with its provider (src/launch.ts).
        if isinstance(current, dict):
            current["default"] = model
        else:
            cfg["model"] = model
    if variant is not None:
        agent = cfg.get("agent") if isinstance(cfg.get("agent"), dict) else {}
        agent["reasoning_effort"] = variant
        cfg["agent"] = agent
    h["write"](h["path"], cfg)
    _clear_overrides(runner, model=model is not None, effort=variant is not None)
    written = h["load"]() or {}
    runs = str(h["model"](written) or "")
    effort = effort_name(h["effort"](written, runs))
    return {"model": runs, **({"variant": effort} if effort is not None else {})}
