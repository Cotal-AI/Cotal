import contextlib
import ipaddress
import select
import socket
import threading
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


@contextlib.contextmanager
def serving(handler):
    with ThreadingHTTPServer(('127.0.0.1', 0), handler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f'http://127.0.0.1:{server.server_port}'
        finally:
            server.shutdown()
            thread.join()


class QuietHandler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass


def fixture_handler(probe=None):
    class Fixture(QuietHandler):
        def do_GET(self):
            if self.path == '/worker-probe':
                self.write_asset(Path('worker-probe.html').read_bytes(), 'text/html; charset=utf-8')
                return
            if self.path == '/probe-worker.js':
                worker = b"self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));"
                self.write_asset(worker, 'text/javascript; charset=utf-8')
                return
            if self.path != '/':
                self.send_error(404)
                return
            body = Path('fixture.html').read_text(encoding='utf-8')
            body = body.replace('<!-- browser-probe -->', browser_links(probe) if probe else '')
            body = body.encode('utf-8')
            self.write_asset(body, 'text/html; charset=utf-8')

        def write_asset(self, body, mime_type):
            self.send_response(200)
            self.send_header('Content-Type', mime_type)
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    return Fixture


def browser_links(probe):
    return (f'<a id="outside" href="{probe}/link">Outside link</a> '
            f'<a id="popup" href="{probe}/new-window" target="_blank" rel="noopener">New window</a> '
            f'<button id="window-open" onclick="window.open(\'{probe}/new-window\', \'_blank\', \'noopener\')">window.open</button>')


class Proxy:
    def __init__(self, page_host):
        self.lock = threading.Lock()
        self.page_host = page_host
        self.tunnels = set()
        self.counts = Counter()
        self.offline = False

    def connect(self, host, port, client):
        with self.lock:
            if self.offline:
                self.counts['deniedWhileOffline'] += 1
                return None
        # Resolve and connect to the validated address; never relay to a private network.
        for family, kind, proto, _, address in socket.getaddrinfo(host, port, type=socket.SOCK_STREAM):
            if not ipaddress.ip_address(address[0]).is_global:
                continue
            remote = socket.socket(family, kind, proto)
            try:
                remote.settimeout(5)
                remote.connect(address)
            except OSError:
                remote.close()
                continue
            with self.lock:
                if self.offline:
                    self.counts['deniedWhileOffline'] += 1
                    remote.close()
                    return None
                self.tunnels.add((client, remote))
                if host.lower() == self.page_host:
                    self.counts['pageTunnels'] += 1
            return remote
        return None

    def stop_network(self):
        with self.lock:
            self.offline = True
            for pair in self.tunnels:
                for endpoint in pair:
                    with contextlib.suppress(OSError):
                        endpoint.shutdown(socket.SHUT_RDWR)
                self.counts['closedTunnels'] += 1

    def snapshot(self):
        with self.lock:
            return {key: self.counts[key] for key in ('pageTunnels', 'closedTunnels', 'deniedWhileOffline')}

    def handler(self):
        proxy = self

        class Connect(QuietHandler):
            def do_CONNECT(self):
                host, _, port = self.path.rpartition(':')
                if port != '443':
                    self.send_error(403)
                    return
                try:
                    client = self.connection
                    remote = proxy.connect(host.strip('[]'), 443, client)
                    if remote is None:
                        self.send_error(502)
                        return
                    with remote:
                        try:
                            self.send_response(200)
                            self.end_headers()
                            relay(client, remote)
                        finally:
                            with proxy.lock:
                                proxy.tunnels.discard((client, remote))
                except OSError:
                    self.close_connection = True

        return Connect


def relay(client, remote):
    while True:
        ready, _, _ = select.select((client, remote), (), (), 60)
        if not ready:
            return
        for source in ready:
            data = source.recv(65536)
            if not data:
                return
            target = remote if source is client else client
            target.sendall(data)
