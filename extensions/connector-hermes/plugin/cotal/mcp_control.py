"""Manage an already configured MCP server using Hermes's profile and registry."""
from __future__ import annotations

import asyncio
from .native import NativeRefused, managed_inventory_available

ACTIONS = ("mcp-enable", "mcp-disable", "mcp-remove", "mcp-reconnect")


def available() -> bool:
    if not managed_inventory_available():
        return False
    from tools import mcp_tool

    return bool(mcp_tool._MCP_AVAILABLE)


def act(frame: dict) -> dict:
    import gateway.run as run
    import yaml
    from hermes_cli.config import atomic_config_write
    from tools import mcp_tool

    if not available():
        raise NativeRefused("failed-precondition", "this Hermes gateway does not serve MCP writes")
    action, name = frame.get("action"), frame.get("key")
    if action not in ACTIONS or not isinstance(name, str):
        raise NativeRefused("bad-request", "unknown MCP action")
    path = run._gateway_config_home() / "config.yaml"
    with path.open(encoding="utf-8") as file:
        config = yaml.safe_load(file)
    servers = config.get("mcp_servers", {})
    effective = mcp_tool._load_mcp_config().get(name)
    if not isinstance(servers.get(name), dict) or not effective:
        raise NativeRefused("not-found", "Hermes does not configure that server")
    enabled = mcp_tool._parse_boolish(effective.get("enabled", True), default=True)
    if enabled != frame.get("enabled"):
        raise NativeRefused("failed-precondition", "the MCP server changed; read it again")
    with mcp_tool._lock:
        server = mcp_tool._servers.get(name)
        connecting = name in mcp_tool._server_connecting
        loop = mcp_tool._mcp_loop
    if connecting:
        raise NativeRefused("failed-precondition", "Hermes is connecting that MCP server")
    if action == "mcp-reconnect":
        if not enabled or server is None or server.session is None or loop is None or not loop.is_running():
            raise NativeRefused("failed-precondition", "the MCP server has no live connection to reconnect")
        if not mcp_tool._signal_reconnect_and_wait(name, server, op_description="operator reconnect"):
            raise RuntimeError("Hermes did not confirm a new MCP connection")
        return {"reconnected": True}

    if action in ("mcp-enable", "mcp-disable") and enabled == (action == "mcp-enable"):
        raise NativeRefused("failed-precondition", "the MCP server already has that setting")
    if action != "mcp-enable" and server is not None and (loop is None or not loop.is_running()):
        raise NativeRefused("failed-precondition", "Hermes cannot close the MCP connection")
    if action == "mcp-remove":
        del servers[name]
    else:
        servers[name]["enabled"] = action == "mcp-enable"
    atomic_config_write(path, config)
    if action == "mcp-enable":
        mcp_tool.register_mcp_servers({name: {**effective, "enabled": True}})
    elif server is not None:
        asyncio.run_coroutine_threadsafe(server.shutdown(), loop).result(timeout=15)
        with mcp_tool._lock:
            if mcp_tool._servers.get(name) is server:
                del mcp_tool._servers[name]
    row = next((row for row in mcp_tool.get_mcp_status() if row.get("name") == name), None)
    if action == "mcp-remove" and row is None:
        return {"removed": True}
    if row is not None and (not row["disabled"]) == (action == "mcp-enable"):
        return {"enabled": not row["disabled"]}
    raise RuntimeError("Hermes did not confirm the MCP configuration change")
