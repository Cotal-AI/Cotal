#!/usr/bin/env python3
"""A loopback stand-in for the R2 bucket and its public origin, for the repository publication lab only.

PUT /<key> stores an object with its Content-Type and Cache-Control; GET and HEAD serve it as the origin would.
A query string is ignored, as a cache-busting fetch would be. Every request is logged to the access log, so the
lab can check the upload order. Usage: linux-repository-lab-store.py <port> <store-dir> <access-log>
"""
import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlsplit

port, store, access = int(sys.argv[1]), sys.argv[2], sys.argv[3]
lock = threading.Lock()


def object_path(raw):
    key = unquote(urlsplit(raw).path).lstrip("/")
    if not key or ".." in key.split("/"):
        return None, None
    return key, os.path.join(store, "objects", key)


class Store(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def record(self, code, key):
        with lock, open(access, "a") as log:
            log.write(f"{self.command} {code} {key}\n")

    def do_PUT(self):
        key, path = object_path(self.path)
        if key is None:
            return self.reply(400, key)
        body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path + ".part", "wb") as out:
            out.write(body)
        with open(path + ".meta.part", "w") as out:
            json.dump({"type": self.headers.get("Content-Type", "application/octet-stream"),
                       "cache": self.headers.get("Cache-Control", "")}, out)
        os.replace(path + ".meta.part", path + ".meta")
        os.replace(path + ".part", path)
        self.reply(200, key)

    def serve(self, body):
        key, path = object_path(self.path)
        if key is None or not os.path.isfile(path):
            return self.reply(404, key)
        with open(path, "rb") as data, open(path + ".meta") as meta:
            content, info = data.read(), json.load(meta)
        self.send_response(200)
        self.send_header("Content-Type", info["type"])
        if info["cache"]:
            self.send_header("Cache-Control", info["cache"])
        self.send_header("Content-Length", str(len(content)))
        self.end_headers()
        if body:
            self.wfile.write(content)
        self.record(200, key)

    def do_GET(self):
        self.serve(True)

    def do_HEAD(self):
        self.serve(False)

    def reply(self, code, key):
        self.send_response(code)
        self.send_header("Content-Length", "0")
        self.end_headers()
        self.record(code, key)


ThreadingHTTPServer(("127.0.0.1", port), Store).serve_forever()
