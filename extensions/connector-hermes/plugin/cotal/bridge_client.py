"""Persistent client to the Cotal sidecar's bridge socket.

The sidecar (``src/sidecar.ts``) owns the mesh endpoint and exposes a unix-socket bridge; this is
the in-gateway half. Every (re)connect opens with a ``subscribe`` carrying the bridge token, which
``control_exchange.bridge_token`` derives from the launch's control key, so the key itself never
crosses this socket. The socket sits beside the control socket, in a directory only this user can
enter, and every dial checks that directory first. One background thread owns a blocking ``AF_UNIX`` connection and dispatches
frames — inbound mesh messages go to the adapter's callback, tool results resolve pending calls.
Writes are newline-delimited JSON under a lock; it reconnects with backoff so a sidecar restart
self-heals (re-subscribing on every (re)connect). Wire format mirrors ``src/bridge.ts``.
"""
from __future__ import annotations

import json
import os
import socket
import sys
import threading
import time
import uuid
from typing import Any, Callable, Optional

from .control_exchange import ClientExchange, ExchangeRefused, bridge_token, control_key, socket_dir_problem
from .native import managed_inventory_available
from .mcp_control import available as mcp_writes_available
from .transport import PipeStream, dial

_BACKOFF_S = 2.0

# How long ``reopen`` waits for a closed reader to finish unwinding. Bounded on purpose: a reader
# wedged in a blocking recv must not hang a reconnect, and leaving it installed is the safe
# outcome, since ``start`` then declines to run a second reader on the same socket.
_REOPEN_JOIN_SECONDS = 2.0


class BridgeClient:
    def __init__(self, socket_path: str) -> None:
        self._path = socket_path
        # Resolved once, the same key `hooks.relay` reads: standalone mode exports COTAL_CONTROL_KEY
        # and COTAL_CONTROL_VERSION directly; a managed launch carries both in the launch material only.
        key = control_key()
        if not key:
            raise RuntimeError(
                "no control key could be resolved (neither COTAL_CONTROL_KEY nor COTAL_LAUNCH_MATERIAL "
                "carries one) — the bridge socket cannot be authenticated"
            )
        self._token = bridge_token(key)
        self._sock: Optional[socket.socket | PipeStream] = None
        self._lock = threading.Lock()
        self._pending: dict[str, tuple[threading.Event, dict]] = {}
        self._on_incoming: Optional[Callable[[dict], None]] = None
        self._on_turn: Optional[Callable[[dict], None]] = None
        self._on_request: Optional[Callable[[dict], None]] = None
        self._on_approval: Optional[Callable[[dict], None]] = None
        self._on_clarify: Optional[Callable[[dict], None]] = None
        # How many Cotal messages and turns the gateway has in progress, as last reported, and
        # reported again on every (re)subscribe.
        self._busy = 0
        self._on_refused: Optional[Callable[[str], None]] = None
        # Why this bridge refuses to dial, once its socket's directory has been found present and not
        # private to this user. That is a configuration fault no retry repairs, so it is permanent.
        self._refused: Optional[str] = None
        self._stop = threading.Event()
        self._reader: Optional[threading.Thread] = None
        # Generation of the CURRENT reader. Bumped by close() and reopen(); each reader captures
        # its own value at birth. A reader whose generation is stale is retired by definition, so
        # correctness never depends on guessing whether a dying thread has finished dying.
        self._gen = 0

    def start(
        self,
        on_incoming: Callable[[dict], None],
        on_refused: Optional[Callable[[str], None]] = None,
        on_turn: Optional[Callable[[dict], None]] = None,
        on_request: Optional[Callable[[dict], None]] = None,
        on_approval: Optional[Callable[[dict], None]] = None,
        on_clarify: Optional[Callable[[dict], None]] = None,
    ) -> None:
        """Begin the reader thread. ``on_incoming`` is called (off-loop) for each mesh message,
        ``on_turn`` for each turn in the user's own words (``{t:"turn", id, text, images?}``),
        ``on_request`` for each ``interrupt``, ``usage``, ``commands`` or ``model`` request (answered with
        ``answer``), ``on_approval`` for each owner's answer to an approval (``approval_answer``),
        ``on_clarify`` for each owner's answer to a clarify question (``clarify_answer``), and
        ``on_refused`` (off-loop, once) if the reader stops because the socket's directory is not
        private to this user.

        A reader is started only when none is installed for the CURRENT generation. Holding the
        lock across the check and the install closes the window where two concurrent starts could
        each see None and put two readers on one socket.
        """
        self._on_incoming = on_incoming
        self._on_turn = on_turn
        self._on_request = on_request
        self._on_approval = on_approval
        self._on_clarify = on_clarify
        self._on_refused = on_refused
        with self._lock:
            if self._reader is not None:
                return
            gen = self._gen
            reader = threading.Thread(target=self._run, args=(gen,), name="cotal-bridge", daemon=True)
            self._reader = reader
        reader.start()

    # ---- reader thread -------------------------------------------------------

    def _run(self, gen: int = 0) -> None:
        """Reader loop for generation ``gen``.

        It stands down when a newer generation exists, so a reader that was slow to notice a close
        cannot keep consuming the socket behind its replacement's back.
        """
        buf = b""
        while not self._stop.is_set() and gen == self._gen:
            if self._sock is None:
                self._connect(gen)
                # RE-CHECK AFTER THE DIAL, NOT ONLY AT THE TOP OF THE LOOP. `_connect` is fenced,
                # so a reader retired while dialing returns having installed nothing -- but that
                # only means the socket below is not OURS. It does not mean there is no socket:
                # the LIVE generation may have installed its own while we were parked, and the
                # loop condition that would have caught the retirement was evaluated before the
                # dial, not after it. Falling through here reads the live generation's socket and
                # steals its frames, dispatching them into a retired reader's callback. Measured
                # before this re-check: RETIRED_READER_READ_FOREIGN_SOCKET True.
                if self._stop.is_set() or gen != self._gen:
                    return
                if self._refused:
                    return  # the socket's directory is not private: refusal() has reported it
                if self._sock is None:
                    continue
                if os.name != "nt":
                    native_inventory = managed_inventory_available()
                    self._send({"t": "subscribe", "token": self._token, "nativeTasks": native_inventory, "nativeCheckpoints": native_inventory, "nativeMcpWrites": mcp_writes_available()})
                self._send({"t": "busy", "count": self._busy})
                if os.name == "nt":
                    buf = b""
            # Read through a local handle. Re-reading `self._sock` here would race a concurrent
            # reassignment between the guard above and the recv below.
            sock = self._sock
            if sock is None:
                continue
            try:
                data = sock.recv(65536)
            except OSError:
                data = b""
            if not data:
                with self._lock:
                    # CLEAR ONLY WHAT WE OWN. This branch runs on EOF *and* on OSError, which is
                    # how a retired reader is woken: `reopen` shuts the socket down underneath it.
                    # An unguarded `self._sock = None` therefore lets a RETIRED generation erase the
                    # socket the LIVE generation has already installed. Neither existing guard
                    # catches it: the generation check is evaluated at the TOP of the loop, which
                    # this thread has not reached, and the `_connect` fence governs INSTALLING a
                    # socket rather than clearing one. The damage is silent and total: `_send`
                    # returns early when `_sock is None`, so every outbound reply is dropped, and
                    # nothing re-dials on the write path, so the seat stays mute until an inbound
                    # frame happens to wake the reader. Measured before this guard: replies
                    # delivered 0 of 8 with the live socket erased on every rep.
                    if self._sock is sock:
                        self._sock = None
                if isinstance(sock, PipeStream):
                    sock.close()
                continue
            buf += data
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                if line.strip():
                    self._dispatch(line)

    def _connect(self, gen: Optional[int] = None) -> None:
        """Dial the bridge socket for generation ``gen``, retrying until connected or stopped.

        THE ASSIGNMENT IS FENCED BY GENERATION, NOT ONLY BY THE LOCK. The lock makes the write
        atomic, which prevents a torn read but says nothing about WHO is writing. A reader that
        entered here before its generation was retired can finish dialing afterwards and install
        its socket over the live generation's, which reproduces the deaf-bridge symptom the
        generation counter exists to eliminate: the new reader ends up reading a socket nobody
        owns while the old one is closed underneath it. Measured before this fence:
        ``STALE_OVERWROTE_LIVE_SOCKET True``.

        Checking the generation under the same lock that guards the assignment closes it, because
        retirement and assignment can no longer interleave between the check and the write. A
        stale dialer closes the socket it just opened rather than leaking it, and returns.

        ``gen`` defaults to None for callers outside the reader loop, which means "unfenced" and
        is only correct before any reader exists.
        """
        while not self._stop.is_set():
            if gen is not None and gen != self._gen:
                return  # retired while dialing: this socket is not wanted
            if self.refusal():
                return  # permanent: the reader stops and the adapter reports it
            if socket_dir_problem(self._path):
                time.sleep(_BACKOFF_S)  # the directory is not there yet: the sidecar is not up
                continue
            try:
                s = self._dial()
                with self._lock:
                    if gen is not None and gen != self._gen:
                        # Retired between the dial and the assignment. Close rather than install:
                        # installing here is exactly the clobber this fence exists to prevent.
                        try:
                            s.close()
                        except OSError as exc:
                            print(f"[cotal-hermes] failed to close retired socket: {exc}", file=sys.stderr, flush=True)
                        return
                    self._sock = s
                return
            except (OSError, ExchangeRefused):
                time.sleep(_BACKOFF_S)

    def _dial(self) -> socket.socket | PipeStream:
        sock = dial(self._path, 1.0 if os.name == "nt" else None)
        if isinstance(sock, PipeStream):
            try:
                exchange = ClientExchange(sock, self._token)
                native_inventory = managed_inventory_available()
                exchange.open({"t": "subscribe", "nativeTasks": native_inventory, "nativeCheckpoints": native_inventory, "nativeMcpWrites": mcp_writes_available()})
                exchange.reply(1.0)
                exchange.continue_on_pipe()
                sock.settimeout(None)
            except (OSError, ExchangeRefused):
                sock.close()
                raise
        return sock

    def refusal(self) -> Optional[str]:
        """Why this bridge will not dial, or ``None``. Checks the socket's directory now: a directory
        that is absent reads as a sidecar not up yet and is retried, but one that exists and is not
        private to this user is a permanent refusal, reported once on stderr and to ``on_refused``."""
        if self._refused:
            return self._refused
        problem = socket_dir_problem(self._path)
        if not problem or problem[0]:
            return None
        self._refused = f"{problem[1]}, so the bridge socket {self._path} is not dialed"
        print(f"[cotal-hermes] {self._refused}", file=sys.stderr, flush=True)
        cb = self._on_refused
        if cb:
            cb(self._refused)
        return self._refused

    def _dispatch(self, line: bytes) -> None:
        try:
            frame = json.loads(line)
        except ValueError:
            return
        t = frame.get("t")
        if t == "incoming":
            cb = self._on_incoming
            if cb:
                cb(frame.get("msg") or {})
        elif t == "turn":
            cb = self._on_turn
            if cb:
                cb(frame)
        elif t in ("interrupt", "usage", "commands", "model", "model_choices", "native", "native_act",
                   "fork_source", "session_command", "busy_mode", "skills_apply", "skills_list", "sleep_check", "room") or (os.name == "nt" and t == "shutdown"):
            cb = self._on_request
            if cb:
                cb(frame)
            else:
                self.answer(str(frame.get("id") or ""), error="the cotal adapter is not started")
        elif t in ("approval_answer", "clarify_answer"):
            cb = self._on_approval if t == "approval_answer" else self._on_clarify
            if cb:
                cb(frame)
        elif t == "tool_result":
            entry = self._pending.get(frame.get("id"))
            if entry:
                entry[1].update(frame)
                entry[0].set()

    # ---- writes --------------------------------------------------------------

    def _send(self, frame: dict) -> bool:
        data = (json.dumps(frame) + "\n").encode()
        with self._lock:
            if self._sock is None:
                return False
            try:
                self._sock.sendall(data)
            except OSError:
                if isinstance(self._sock, PipeStream):
                    self._sock.close()
                self._sock = None
                return False
        return True

    def delivered(self, recv_key: str) -> None:
        """Ack a message on the stream — call only once it has been surfaced into a turn.

        The bridge matches the per-delivery receive key (``recvKey``), never the wire id: an
        id-less message has wire id "", and a frame keyed any other way is silently ignored,
        which leaves the bridge holding its in-flight slot until the next restart (#2237).
        """
        self._send({"t": "delivered", "recvKey": recv_key})

    def deferred(self, recv_key: str) -> None:
        """Tell the sidecar delivery ``recv_key`` was not taken into a turn: it stays unacked, and
        the sidecar offers it again later while the messages behind it keep flowing."""
        self._send({"t": "deferred", "recvKey": recv_key})

    def turn_taken(self, turn_id: str, error: Optional[str] = None) -> None:
        """Tell the sidecar whether the gateway took turn ``turn_id``."""
        self._send({"t": "turn_taken", "id": turn_id} if error is None else {"t": "turn_refused", "id": turn_id, "error": error})

    def turn_done(self, turn_id: str, outcome: str, session: Optional[str] = None) -> None:
        """Tell the sidecar that the gateway finished turn ``turn_id``, how it says it ended, and the
        Hermes session that turn called the model in, when it called one."""
        self._send({"t": "turn_done", "id": turn_id, "outcome": outcome, **({"session": session} if session else {})})

    def busy(self, count: int, *, checkpoints_changed: bool = False) -> None:
        """Report the busy count and, on completion, a content-free operator transcript hint."""
        self._busy = count
        frame = {"t": "busy", "count": count}
        if checkpoints_changed:
            frame["checkpointsChanged"] = True
        self._send(frame)

    def answer(self, request_id: str, data: Optional[dict] = None, error: Optional[str] = None, code: Optional[str] = None) -> None:
        """Answer the sidecar's request ``request_id`` with its data, or why it failed. ``code`` names a
        refusal that changed nothing (``not-found`` or ``failed-precondition``)."""
        if error is None:
            self._send({"t": "answer", "id": request_id, "ok": True, "data": data or {}})
        else:
            self._send({"t": "answer", "id": request_id, "ok": False, "error": error, **({"code": code} if code else {})})

    def approval(self, frame: dict) -> bool:
        """Ask the sidecar to put one of Hermes's approvals behind the prompt desk (approvals.py).
        False when no connection took the frame."""
        return self._send(frame)

    def approval_end(self, session_key: str, outcome: str) -> None:
        """Report that the oldest approval waiting in ``session_key`` stopped waiting."""
        self._send({"t": "approval_end", "session": session_key, "outcome": outcome})

    def clarify(self, frame: dict) -> bool:
        """Ask the sidecar to put one of Hermes's clarify questions on the prompt desk (clarify.py).
        False when no connection took the frame."""
        return self._send(frame)

    def clarify_end(self, clarify_id: str, resolved: bool) -> None:
        """Report that Hermes stopped waiting on question ``clarify_id``, with the owner's answer
        (``resolved``) or without it."""
        self._send({"t": "clarify_end", "id": clarify_id, "resolved": resolved})

    def delta(self, key: str, text: str) -> None:
        """Text a reply added while the model wrote it, for the event plane's stream ``key``."""
        self._send({"t": "delta", "key": key, "text": text})

    def delta_end(self, key: str) -> None:
        """End stream ``key``, which no saved response will close."""
        self._send({"t": "delta_end", "key": key})

    def reply(
        self, target: dict, text: str, reply_to: Optional[str] = None, context_id: Optional[str] = None
    ) -> None:
        """Route a turn's reply back to its mesh origin (channel broadcast or DM to the sender),
        answering message ``reply_to`` in the asker's conversation ``context_id``."""
        frame = {"t": "reply", "target": target, "text": text}
        if reply_to:
            frame["replyTo"] = reply_to
        if context_id:
            frame["contextId"] = context_id
        self._send(frame)

    def call_tool(
        self,
        name: str,
        args: dict,
        timeout: float = 30.0,
        context_id: Optional[str] = None,
        peer_id: Optional[str] = None,
    ) -> str:
        """Invoke a cotal_* tool on the sidecar and block for its text result (raises on transport
        error/timeout). The sidecar runs the shared spec, so the text is already model-ready; an
        in-tool logical error comes back flagged and is prefixed for the model. ``context_id`` is
        stamped on a question this one call asks; ``peer_id`` is the peer whose session the call
        runs in, so a DM to it answers that peer rather than asking."""
        rid = uuid.uuid4().hex
        ev = threading.Event()
        box: dict = {}
        self._pending[rid] = (ev, box)
        try:
            frame = {"t": "tool", "id": rid, "name": name, "args": args}
            if context_id:
                frame["contextId"] = context_id
            if peer_id:
                frame["peerId"] = peer_id
            self._send(frame)
            if not ev.wait(timeout):
                raise TimeoutError(f"cotal tool '{name}' timed out")
            if not box.get("ok"):
                raise RuntimeError(box.get("error") or "tool failed")
            text = box.get("text") or ""
            return f"⚠ {text}" if box.get("isError") else text
        finally:
            self._pending.pop(rid, None)

    def reopen(self) -> None:
        """Undo a ``close`` so ``start`` can run a new reader thread.

        ``close`` latches ``_stop`` and the reader loop exits on it, but ``_reader`` keeps
        pointing at the finished thread, so a later ``start`` sees a non-None reader and returns
        having started nothing. That yields a platform the gateway believes is connected and which
        receives no mesh traffic at all. The gateway's reconnect watcher builds a fresh adapter but
        ``get_client`` is a process-wide singleton, so the same closed client is what a reconnect
        gets handed. Clearing both here is what makes the restart real.

        WHY A GENERATION COUNTER AND NOT A LIVENESS CHECK. An earlier version joined the closed
        reader and then decided using ``is_alive()``. That is a guess about the future, and a
        reader COMMITTED TO EXIT but descheduled past the timeout answers it wrongly: it reads
        alive, stays installed as the active handle, and then dies, leaving a handle that is dead
        with the platform still marked connected. A timeout cannot distinguish "already gone" from
        "still unwinding", and on the wrong side of that guess there is nothing behind it, because
        the gateway's watcher only ever revisits platforms in ``_failed_platforms`` and never
        re-probes one it believes is connected. Measured: the reader was retained, ``start``
        created no replacement, and the handle was dead moments later.

        The generation counter removes the guess. ``close`` and ``reopen`` both bump ``_gen``, and
        each reader captures its generation at birth. A reader from an older generation is retired
        BY DEFINITION, whatever its current liveness, so it can never be the active handle. The
        bounded join is kept, but only as courtesy: it lets a prompt exit be observed so the common
        case stays tidy. Correctness no longer depends on its outcome.
        """
        with self._lock:
            self._gen += 1
            reader = self._reader
            # Retire the old reader unconditionally: it belongs to a previous generation, so it is
            # not the active handle regardless of whether it has finished unwinding yet.
            self._reader = None
            # AND DROP THE SOCKET, which retiring the generation alone does not do. A retired
            # reader is almost always parked in `recv` on this very socket, and a generation check
            # cannot reach a thread blocked in a syscall: it is only evaluated at the TOP of the
            # loop, which the reader reaches after its recv returns. Leaving the socket installed
            # therefore leaves TWO readers on ONE socket, and the next frame is split between them
            # -- the retired one takes a chunk, sees its generation is stale, and exits carrying
            # those bytes, while the installed reader is left holding a fragment that never
            # completes a line. Small frames hide this because they fit in a single recv and so
            # cannot tear. Measured at 100KB before this close: 6 of 8 frames lost, two readers
            # alive on one socket every rep.
            #
            # Shutting down here makes the retirement reach the syscall. AN EARLIER VERSION OF THIS
            # COMMENT CLAIMED `close()` ALONE DID THAT, AND IT WAS WRONG: `close()` drops this
            # object's reference to the open file description, but a thread already blocked in
            # `recv` holds its own, so the description stays open and that read never returns. The
            # delivery cells could not catch the error because a reader stranded forever on a dead
            # socket stops competing for the new one just as well as a reader that exits, so the
            # frames arrived either way and the only trace was a leaked thread per reconnect.
            # `shutdown` acts on the connection rather than the descriptor, so the parked recv
            # returns at once, the retired reader exits without consuming a partial frame, and the
            # replacement dials a socket of its own.
            sock = self._sock
            self._sock = None
        if sock is not None:
            # SHUTDOWN BEFORE CLOSE, because `close()` alone does NOT wake a thread already blocked
            # in `recv` on this socket. `close()` drops THIS object's reference to the file
            # description; the blocked thread still holds its own, so the description stays open and
            # the read never returns. Measured directly on a socketpair: with `close()` alone the
            # reader was still blocked after 3s, and with `shutdown(SHUT_RDWR)` first it returned
            # 0 bytes in 300ms. `shutdown` acts on the connection rather than the descriptor, so it
            # reaches the parked reader.
            #
            # This was a real leak, not a theoretical one: each retired reader stayed parked forever
            # on a socket nobody would ever write to, so every reconnect stranded one more thread.
            # Measured over 6 reopen cycles: bridge threads 1,2,3,4,5,6,7 without the shutdown and
            # flat at 1 with it. The delivery cell could not see this, because a reader stuck
            # forever on a dead socket stops competing for the new one just as effectively as a
            # reader that exits, so frames arrive either way.
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass  # already disconnected; the close below still frees the descriptor
            try:
                sock.close()
            except OSError as exc:
                print(f"[cotal-hermes] failed to close retired socket: {exc}", file=sys.stderr, flush=True)
        self._stop.clear()
        if reader is not None:
            # Courtesy only: nothing below depends on whether this returns in time.
            reader.join(timeout=_REOPEN_JOIN_SECONDS)

    def reader_is_dead(self) -> bool:
        """True when a reader was installed and has since died, so the bridge is deaf.

        The adapter reports this to the gateway as a RETRYABLE FATAL. Without it a dead reader is
        invisible: ``connect`` returned True, the platform is marked connected, and the watcher
        only revisits platforms already in ``_failed_platforms``, so nothing would ever look again.
        """
        with self._lock:
            reader = self._reader
        return reader is not None and not reader.is_alive()

    def close(self) -> None:
        """Stop the reader and drop the socket. The adapter's ``disconnect`` path.

        SHUTDOWN BEFORE CLOSE, for the same reason ``reopen`` does it, and the omission here was a
        real leak rather than an asymmetry worth tolerating. ``close()`` drops THIS object's
        reference to the open file description; the reader thread parked in ``recv`` still holds
        its own, so the description stays open and that read never returns. Latching ``_stop`` and
        bumping the generation cannot reach it either: both are only read at the TOP of the loop,
        which a thread blocked in a syscall never gets back to.

        ``reopen`` cannot repair it afterwards, because this method has already set ``_sock`` to
        None and the handle is gone. So every adapter disconnect/reconnect cycle stranded one
        reader thread for the life of the process. Measured over six public
        disconnect/connect(is_reconnect=True) cycles, with each reader proven to have reached its
        blocking read before the disconnect: bridge threads 4,5,6,7,8,9,10 without the shutdown
        and flat at 3 with it, 7 connections accepted either way. The absolute figures carry the
        other cells' own threads, so the cell drains to a stable count before taking its baseline
        and then requires every sample to equal it.

        Every delivery cell is blind to this, which is why it survived five heads: a reader
        stranded forever on a dead socket stops competing for the new socket just as effectively
        as a reader that exits, so frames arrive in both worlds and the thread count is the only
        observable.
        """
        self._stop.set()
        with self._lock:
            # Retire this generation: any reader still unwinding is already not the active handle.
            self._gen += 1
            if self._sock is not None:
                try:
                    self._sock.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass  # already disconnected, and the close below still frees the descriptor
                try:
                    self._sock.close()
                except OSError as exc:
                    print(f"[cotal-hermes] failed to close retired socket: {exc}", file=sys.stderr, flush=True)
                self._sock = None


_client: Optional[BridgeClient] = None


def get_client() -> BridgeClient:
    """Process-wide singleton, bound to ``COTAL_BRIDGE_SOCKET`` (set by the launcher/bootstrap)."""
    global _client
    if _client is None:
        path = os.environ.get("COTAL_BRIDGE_SOCKET")
        if not path:
            raise RuntimeError(
                "COTAL_BRIDGE_SOCKET not set — the Cotal launcher or standalone bootstrap must set it"
            )
        _client = BridgeClient(path)
    return _client
