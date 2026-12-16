"""Read installed source only: even the title setter internally reads SessionDB."""
import ast
from importlib.metadata import distribution


def main():
    release = distribution("hermes-agent")
    if release.version != "0.19.0":
        return False
    print("exact Hermes distribution: passed")

    def tree(path):
        return ast.parse(release.locate_file(path).read_text(encoding="utf-8"))

    def method(source, name):
        return next(node for node in ast.walk(source)
                    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == name)

    def calls(source, name):
        return [node for node in ast.walk(source) if isinstance(node, ast.Call)
                and isinstance(node.func, ast.Attribute) and node.func.attr == name]

    state = tree("hermes_state.py")
    setter = method(state, "set_session_title")
    parameters = [arg.arg for arg in (*setter.args.posonlyargs, *setter.args.args, *setter.args.kwonlyargs)]
    unconditional = calls(setter, "_set_session_title")
    implementation = ast.unparse(method(state, "_set_session_title"))
    no_revision = (parameters == ["self", "session_id", "title"] and setter.args.vararg is None and setter.args.kwarg is None
                   and len(unconditional) == 1 and any(k.arg == "only_if_empty" and isinstance(k.value, ast.Constant)
                                                       and k.value.value is False for k in unconditional[0].keywords)
                   and "SET title = ? WHERE id = ?" in implementation and "AND title IS NULL" in implementation)
    if no_revision:
        print("title setter has no revision predicate: passed")

    gateway = method(tree("gateway/slash_commands.py"), "_handle_title_command")
    gateway_writer = any(len(call.args) == 2 and not call.keywords for call in calls(gateway, "set_session_title"))
    if gateway_writer:
        print("gateway title calls the unfenced setter: passed")

    dashboard = tree("hermes_cli/web_server.py")
    independent_writer = any(len(call.args) == 2 and not call.keywords for call in calls(dashboard, "set_session_title"))
    if independent_writer:
        print("independent title writer calls the unfenced setter: passed")

    async_db = next(node for node in ast.walk(state) if isinstance(node, ast.ClassDef) and node.name == "AsyncSessionDB")
    offloaded = bool(calls(async_db, "to_thread"))
    if offloaded:
        print("async database door offloads the write: passed")
    return no_revision and gateway_writer and independent_writer and offloaded


if __name__ == "__main__":
    try:
        success = main()
    except Exception:
        success = False
    raise SystemExit(0 if success else 1)
