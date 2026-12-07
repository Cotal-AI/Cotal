from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from time import time_ns
from urllib.parse import urlsplit


ASSETS = {
    '/': ('site.html', 'text/html'),
    '/paint': ('site.html', 'text/html'),
    '/probe.js': ('assets/probe.js', 'text/javascript'),
    '/site.js': ('site.js', 'text/javascript'),
    '/worker.js': ('worker.js', 'text/javascript'),
}


class Fixture(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def parse_request(self):
        parsed = super().parse_request()
        if parsed:
            self.server.requests.append({'method': self.command, 'target': self.path,
                'epochMs': time_ns() / 1e6, 'port': self.server.server_port,
                'destination': self.headers.get('Sec-Fetch-Dest'), 'userAgent': self.headers.get('User-Agent')})
        return parsed

    def reply(self, body, mime='text/html', status=200, **headers):
        self.send_response(status)
        self.send_header('Content-Type', mime + '; charset=utf-8')
        self.send_header('Cache-Control', 'no-store')
        for key, value in headers.items():
            self.send_header(key.replace('_', '-'), value)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(body)

    def do_GET(self):
        path = urlsplit(self.path).path
        if path in ASSETS:
            file, mime = ASSETS[path]
            self.reply(Path(file).read_bytes(), mime)
        elif path == '/redirect-a':
            self.reply(b'', status=302, Location='/redirect-b')
        elif path == '/redirect-b':
            self.reply(b'', status=307, Location='/landing')
        elif path == '/status-500':
            self.reply(b'<title>HTTP 500</title>HTTP 500', status=500)
        elif path in ('/asset', '/attachment'):
            headers = {'Content_Disposition': 'attachment; filename="fixture.txt"'} if path == '/attachment' else {}
            self.reply(b'Fixture download', 'text/plain', **headers)
        else:
            self.reply(b'<title>Fixture response</title>Fixture response')

    do_HEAD = do_GET

    def do_POST(self):
        self.rfile.read(int(self.headers.get('Content-Length', 0)))
        self.reply(b'<title>POST response</title>POST response')


@contextmanager
def serving(requests=None, tls=None):
    with ThreadingHTTPServer(('127.0.0.1', 0), Fixture) as server:
        server.requests = [] if requests is None else requests
        if tls:
            server.socket = tls.wrap_socket(server.socket, server_side=True)
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        def stop():
            server.shutdown()
            server.server_close()
        try:
            yield f'{"https" if tls else "http"}://127.0.0.1:{server.server_port}', stop
        finally:
            stop()
            thread.join()
