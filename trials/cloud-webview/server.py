from contextlib import contextmanager
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from socketserver import TCPServer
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
    '/surface': ('surface.html', 'text/html'),
    '/surface.js': ('surface.js', 'text/javascript'),
    '/store.js': ('store.js', 'text/javascript'),
    '/ua-worker.js': ('ua-worker.js', 'text/javascript'),
    '/menu': ('menu.html', 'text/html'),
    '/menu.js': ('menu.js', 'text/javascript'),
    '/private': ('private.html', 'text/html'),
    '/private-pair': ('private.html', 'text/html'),
    '/private-native': ('private.html', 'text/html'),
    '/private-marker': ('private.html', 'text/html'),
    '/close-only': ('site.html', 'text/html'),
    '/private.js': ('private.js', 'text/javascript'),
}


class LoopbackServer(ThreadingHTTPServer):
    def server_bind(self):
        # The fixture does not need HTTPServer's reverse lookup of its bind address.
        TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address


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
            headers = {'Set_Cookie': 'fixture_private=one; Path=/; Max-Age=86400'} if self.path == '/private?write=1' else {}
            if path in ('/private-native', '/private-marker') or self.path == '/private-pair?write=1':
                value = self.server.fixture_marker if path == '/private-marker' else '1'
                headers['Set_Cookie'] = f'__Host-fixture-view={value}; Secure; Path=/; SameSite=Lax; Max-Age=86400'
                if path == '/private-native':
                    headers['Set_Cookie'] += '; HttpOnly'
                    if '__Host-fixture-view=1' in self.headers.get('Cookie', '').split('; '):
                        self.server.cookie_echoes.append({'epochMs': time_ns() / 1e6, 'present': True})
            self.reply(Path(file).read_bytes(), mime, **headers)
        elif path == '/redirect-a':
            self.reply(b'', status=302, Location='/redirect-b')
        elif path == '/redirect-b':
            self.reply(b'', status=307, Location='/landing')
        elif path == '/status-500':
            self.reply(b'<title>HTTP 500</title>HTTP 500', status=500)
        elif path in ('/store-set', '/store-read', '/secure-set', '/user-agent'):
            cookie = {'/store-set': 'fixture_persist=one; Path=/; Max-Age=86400',
                      '/secure-set': '__Host-fixture=one; Secure; Path=/; SameSite=Lax; Max-Age=34560000'}.get(path)
            headers = {'Set_Cookie': cookie} if cookie else {}
            self.reply(b'<title>Data fixture</title><p>Data fixture</p><script src="/probe.js"></script><script src="/store.js"></script>', **headers)
        elif path in ('/ua-subresource', '/ua-fetch', '/ua-worker-fetch'):
            self.reply(b'Fixture', 'text/plain')
        elif path == '/challenge':
            self.reply(b'<title>Fixture HTTP 401</title><p id="status">Fixture HTTP 401</p><script src="/probe.js"></script>',
                       status=401, WWW_Authenticate='Basic realm="Fixture"')
        elif path == '/document.pdf':
            self.reply(fixture_pdf(), 'application/pdf')
        elif path == '/menu-image':
            self.reply(b'<svg xmlns="http://www.w3.org/2000/svg" width="150" height="50"><rect width="150" height="50" fill="teal"/></svg>', 'image/svg+xml')
        elif path in ('/asset', '/attachment'):
            headers = {'Content_Disposition': 'attachment; filename="fixture.txt"'} if path == '/attachment' else {}
            self.reply(b'Fixture download', 'text/plain', **headers)
        else:
            self.reply(b'<title>Fixture response</title>Fixture response')

    do_HEAD = do_GET

    def do_POST(self):
        length = int(self.headers.get('Content-Length', 0))
        if self.path == '/page-report':
            try:
                value = json.loads(self.rfile.read(min(length, 4096)))
                if isinstance(value, dict):
                    self.server.page_reports.append({'epochMs': time_ns() / 1e6, 'data': value})
            except ValueError:
                pass
            self.reply(b'', status=204)
            return
        self.rfile.read(length)
        self.reply(b'<title>POST response</title>POST response')


def fixture_pdf():
    stream = b'BT /F1 24 Tf 30 80 Td (Fixture PDF) Tj ET'
    objects = [b'<< /Type /Catalog /Pages 2 0 R >>', b'<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
        b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 150] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
        b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        f'<< /Length {len(stream)} >>\nstream\n'.encode() + stream + b'\nendstream']
    body = b'%PDF-1.4\n'
    offsets = []
    for index, obj in enumerate(objects, 1):
        offsets.append(len(body))
        body += f'{index} 0 obj\n'.encode() + obj + b'\nendobj\n'
    xref = len(body)
    body += b'xref\n0 6\n0000000000 65535 f \n'
    body += b''.join(f'{offset:010d} 00000 n \n'.encode() for offset in offsets)
    return body + f'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n'.encode()


@contextmanager
def serving(requests=None, tls=None, page_reports=None, fixture_marker=None, cookie_echoes=None):
    with LoopbackServer(('127.0.0.1', 0), Fixture) as server:
        server.requests = [] if requests is None else requests
        server.page_reports = [] if page_reports is None else page_reports
        server.fixture_marker = fixture_marker
        server.cookie_echoes = [] if cookie_echoes is None else cookie_echoes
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
