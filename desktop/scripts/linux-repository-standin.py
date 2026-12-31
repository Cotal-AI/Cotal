"""Stands in for the static host and for GitHub's release downloads in check-linux-repository-site.sh.

    linux-repository-standin.py <site-directory> <releases-directory> <port-file> <log-file>

Answers as the host documents it: the rules in _redirects come first, then the files, then 404.html with status 404. A site without
a 404.html answers a missing file with status 200, as the host does for a one-page app. /releases/download/ serves the releases.
Each answer is one line in the log: the status and the path."""
import http.server
import os
import re
import sys
import urllib.parse

SITE, RELEASES, PORT_FILE, LOG = sys.argv[1:5]
DOWNLOADS = '/releases/download/'
PLACEHOLDER = re.compile(r':([A-Za-z]\w*)')


def redirect(path):
    try:
        lines = open(os.path.join(SITE, '_redirects'), encoding='utf-8').read().splitlines()
    except FileNotFoundError:
        return None
    for line in lines:
        source, target, status = line.split()
        match = re.fullmatch(PLACEHOLDER.sub(r'(?P<\1>[^/]+)', source), path)
        if match:
            return int(status), PLACEHOLDER.sub(lambda name: match.group(name.group(1)), target)
    return None


def read(directory, path):
    file = os.path.realpath(os.path.join(directory, path))
    if not file.startswith(os.path.realpath(directory) + os.sep) or not os.path.isfile(file):
        return None
    with open(file, 'rb') as handle:
        return handle.read()


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        path = urllib.parse.unquote(urllib.parse.urlsplit(self.path).path)
        if path.startswith(DOWNLOADS):
            body = read(RELEASES, path[len(DOWNLOADS):])
            return self.answer(200 if body is not None else 404, body or b'Not Found')
        rule = redirect(path)
        if rule:
            return self.answer(rule[0], b'', rule[1])
        body = None if path == '/_redirects' else read(SITE, path.lstrip('/'))
        if body is not None:
            return self.answer(200, body)
        missing = read(SITE, '404.html')
        return self.answer(404, missing) if missing is not None else self.answer(200, b'<!doctype html>')

    def answer(self, status, body, location=None):
        with open(LOG, 'a', encoding='utf-8') as log:
            log.write(f'{status} {self.path}\n')
        self.send_response(status)
        if location:
            self.send_header('Location', location)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_):
        pass


server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
with open(PORT_FILE + '.new', 'w', encoding='utf-8') as handle:
    handle.write(str(server.server_address[1]))
os.replace(PORT_FILE + '.new', PORT_FILE)
server.serve_forever()
