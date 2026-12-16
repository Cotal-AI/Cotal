"""Plugin installed separately for chats a person opens in their own gateway."""
import atexit
import json
import select
import subprocess
import threading
from pathlib import Path

from hermes_constants import get_hermes_home


def register(ctx):
    here = Path(__file__).parent
    setup = json.loads((here / "setup.json").read_text())
    argv = setup["argv"]
    child = subprocess.Popen(
        [argv[0], str(here / "connected.mjs"), str(here / "setup.json"), str(get_hermes_home())],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf-8",
    )
    atexit.register(child.stdin.close)
    lock = threading.Lock()
    if not select.select([child.stdout], [], [], 10)[0]:
        child.stdin.close()
        raise RuntimeError("Cotal connection host did not start; run Cotal setup again")
    line = child.stdout.readline(2 * 1024 * 1024)
    if not line.endswith("\n"):
        child.stdin.close()
        raise RuntimeError("Cotal could not start the Hermes connection host; run Cotal setup again")

    def handler(name):
        def call(args, session_id=None, **context):
            if not isinstance(session_id, str) or not session_id:
                return "This tool requires a native Hermes chat."
            request = json.dumps({"session": session_id, "tool": name, "args": args})
            if len(request.encode("utf-8")) > 256 * 1024:
                return "The Cotal tool request is too large."
            with lock:
                if child.poll() is not None:
                    return "The Cotal connection host stopped. Restart the Hermes gateway."
                child.stdin.write(request + "\n")
                child.stdin.flush()
                if not select.select([child.stdout], [], [], 90)[0]:
                    child.stdin.close()
                    return "The Cotal connection host did not answer. Restart the Hermes gateway."
                answer = child.stdout.readline(2 * 1024 * 1024)
                if not answer.endswith("\n"):
                    child.stdin.close()
                    return "The Cotal connection host stopped or sent an invalid reply."
                return json.loads(answer)["text"]
        return call

    for tool in json.loads(line)["tools"]:
        ctx.register_tool(name=tool["name"], toolset="cotal-connected", schema=tool, handler=handler(tool["name"]))
