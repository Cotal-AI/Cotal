"""Fire the hooks of connected Hermes chats' plugin (plugin/cotal/connected_plugin.py) in the order Hermes 0.19.0
fires them and print what it tells its host, one JSON list per step.

Invoked by `connected-presence.smoke.ts`. Hermes is not installed in CI, so the probe stubs the two names the
plugin imports from it, its mark of a turn of its own, and the lookup that says which chat is connected.
"""
import importlib.util
import json
import sys
import types

for name, member in (("hermes_constants", "get_hermes_home"), ("hermes_state", "SessionDB")):
    module = types.ModuleType(name)
    setattr(module, member, None)
    sys.modules[name] = module
spec = importlib.util.spec_from_file_location("connected_plugin", sys.argv[1])
plugin = importlib.util.module_from_spec(spec)
spec.loader.exec_module(plugin)
CHAT = sys.argv[2]
archived = []


def bound_journal(home, journals, session):
    if archived and session == CHAT:
        raise ValueError("not a person-owned Hermes chat")
    return ("journal", False) if session == CHAT else None


plugin.bound_journal = bound_journal

reviewing = []


def is_background_review():
    if "unreadable" in reviewing:
        raise RuntimeError("no context")
    return bool(reviewing)


sys.modules["tools"] = types.ModuleType("tools")
sys.modules["tools.skill_provenance"] = types.SimpleNamespace(is_background_review=is_background_review)

hooks, told = {}, []
plugin.register_turns(types.SimpleNamespace(register_hook=hooks.__setitem__), None, None, told.append)


def step(name, hook, session=CHAT, **more):
    told.clear()
    raised = None
    try:
        hooks[hook](session_id=session, turn_id="turn", **more)
    except Exception as error:
        raised = type(error).__name__
    print(json.dumps({"step": name, "told": told, "raised": raised}))


def refused(name, status, reason, retryable, tried, session=CHAT):
    step(name, "api_request_error", session, status_code=status, reason=reason, retryable=retryable, retry_count=tried,
         max_retries=3, error="made-up-words")


step("connected", "on_session_end", completed=True, interrupted=False)
step("start", "pre_llm_call")
refused("tries again", 503, "server_error", True, 0)
step("answered", "post_api_request")
step("end", "on_session_end", completed=True, interrupted=False)
step("start before the refusal", "pre_llm_call")
refused("refused", 401, "auth", False, 0)
step("next start", "pre_llm_call")
refused("last try", 503, "server_error", True, 2)
step("goes on", "post_api_request")
step("last end", "on_session_end", completed=True, interrupted=False)
reviewing.append(True)
step("own review starts", "pre_llm_call")
refused("own review is refused", 401, "auth", False, 0)
step("own review ends", "on_session_end", completed=True, interrupted=False)
reviewing.clear()
refused("another chat", 401, "auth", False, 0, session="another-chat")
step("start before archiving", "pre_llm_call")
archived.append(True)
step("end after archiving", "on_session_end", completed=True, interrupted=False)
step("start after archiving", "pre_llm_call")
step("end of that one", "on_session_end", completed=True, interrupted=False)
archived.clear()
reviewing.append("unreadable")
step("start without the review mark", "pre_llm_call")
step("end without the review mark", "on_session_end", completed=True, interrupted=False)
