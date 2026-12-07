from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread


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

    def do_GET(self):
        asset = ASSETS.get(self.path)
        if asset is None:
            self.send_error(404)
            return
        file, mime = asset
        body = Path(file).read_bytes()
        self.send_response(200)
        self.send_header('Content-Type', mime + '; charset=utf-8')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)


@contextmanager
def serving():
    with ThreadingHTTPServer(('127.0.0.1', 0), Fixture) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        def stop():
            server.shutdown()
            server.server_close()
        try:
            yield f'http://127.0.0.1:{server.server_port}', stop
        finally:
            stop()
            thread.join()
