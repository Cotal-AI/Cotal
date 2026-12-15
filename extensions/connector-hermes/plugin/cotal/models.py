"""The models a Hermes seat can run, for the connector's catalog (src/models.ts).

Run under the project-pinned Hermes with the environment a launch builds. It asks Hermes's own
``resolve_runtime_provider`` which provider that environment picks, as the gateway does when it
starts an agent, then lists that provider's models: ``fetch_api_models`` for an OpenAI-compatible
endpoint (``custom``), ``provider_model_ids`` for a named provider. Prints one JSON line,
``{"provider", "models", "efforts"}``, or ``{"unavailable"}`` with Hermes's reason. The three
functions are Hermes's own across the supported 0.18 to 0.21 range. With the argument ``efforts``
it prints only the efforts, which the launcher checks a variant against (src/launch.ts).
"""
from __future__ import annotations

import json
import os
import sys
from importlib.metadata import version


def efforts() -> list:
    """The reasoning efforts this Hermes takes for any model: the levels its gateway's /reasoning
    picker offers, which differ between Hermes versions."""
    from hermes_constants import VALID_REASONING_EFFORTS

    return ["none", *VALID_REASONING_EFFORTS]


def catalog(*, live: bool = False) -> dict:
    from hermes_cli.models import fetch_api_models, provider_model_ids
    from hermes_cli.runtime_provider import resolve_runtime_provider

    try:
        if live:
            # Named providers may substitute a static list or refresh credentials. Neither
            # establishes the live inventory of this seat's current endpoint.
            from hermes_cli.runtime_provider import resolve_requested_provider

            if resolve_requested_provider(None) != "custom":
                return {"unavailable": "the live catalog requires a custom provider"}
            runtime = resolve_runtime_provider(requested="custom")
        else:
            runtime = resolve_runtime_provider()
    except Exception as exc:
        return {"unavailable": f"Hermes resolves no model provider from the environment a launch receives, its provider keys and the spawn.env names: {exc}"}
    provider = str(runtime.get("provider") or "")
    if live and (provider != "custom" or runtime.get("api_mode") != "chat_completions"):
        return {"unavailable": "the gateway did not resolve a compatible custom provider"}
    if provider == "custom":
        ids = fetch_api_models(runtime.get("api_key"), runtime.get("base_url"), timeout=3.0 if live else 5.0, api_mode=runtime.get("api_mode"))
        if ids is None:
            return {"unavailable": "Hermes could not read the model list of the custom endpoint the launch environment names"}
    else:
        ids = provider_model_ids(provider)
    if live and (len(ids) > 2048 or any(not isinstance(i, str) or not 1 <= len(i) <= 256 for i in ids)):
        return {"unavailable": "the live catalog is invalid or too large"}
    return {"provider": provider, "models": [str(i) for i in ids or [] if str(i)], "efforts": efforts()}


def live_catalog() -> dict:
    """Project only selectable IDs and gateway effort settings for the qualified managed adapter."""
    if sys.platform != "linux" or os.environ.get("COTAL_HERMES_MANAGED") != "1" or version("hermes-agent") != "0.19.0":
        raise RuntimeError("this gateway does not serve live model choices")
    listed = catalog(live=True)
    if "unavailable" in listed:
        raise RuntimeError("the gateway could not read its live model choices")
    choices = {"models": listed["models"], "efforts": listed["efforts"]}
    if len(json.dumps(choices)) > 1024 * 1024:
        raise RuntimeError("the gateway's live model choices are too large")
    return choices


if __name__ == "__main__":
    print(json.dumps(efforts() if sys.argv[1:] == ["efforts"] else catalog()))
