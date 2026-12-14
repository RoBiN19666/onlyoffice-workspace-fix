#!/usr/bin/env python3
"""
XSLT transform service for the ONLYOFFICE Workspace browser polyfill.

Chrome removed XSLTProcessor (Nov 2026), which broke the Files module.
The portal transforms XML with templates from Products/Files/Templates/*
in the browser. This service does the same transform server-side with
libxslt (the reference implementation), so the browser no longer needs
any XSLT support at all.

POST /transform   body: XML document, response: HTML fragment
GET  /health      liveness probe
"""
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from lxml import etree

XSL_PATH = "/opt/xslt-service/collection.xsl"
LOCALIZED_PATH = "/var/lib/xslt-service/localized.xsl"
MAX_BODY = 64 * 1024 * 1024  # folder listings can be big

_state = {"tr": None}
_lock = threading.Lock()


def _load(path):
    tree = etree.parse(path)
    # <register .../> is an ONLYOFFICE server-side directive; libxslt rejects it
    for reg in tree.getroot().findall("register"):
        tree.getroot().remove(reg)
    return etree.XSLT(tree)


def _rebuild():
    path = LOCALIZED_PATH if os.path.exists(LOCALIZED_PATH) else XSL_PATH
    _state["tr"] = _load(path)
    return path


_rebuild()


def transform(payload: bytes) -> str:
    doc = etree.fromstring(payload)
    with _lock:  # lxml's XSLT object is shared, keep it serialized
        return str(_state["tr"](doc))


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "xslt-transform/1.0"

    def _send(self, code: int, body: bytes, ctype: str) -> None:
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            self._send(200, b"ok", "text/plain; charset=utf-8")
        else:
            self._send(404, b"not found", "text/plain; charset=utf-8")

    def do_POST(self):
        if self.path == "/save-xsl":
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0 or length > MAX_BODY:
                self._send(400, b"bad content length", "text/plain; charset=utf-8")
                return
            body = self.rfile.read(length)
            try:
                with open(LOCALIZED_PATH, "wb") as fh:
                    fh.write(body)
                used = _rebuild()
            except Exception as exc:  # noqa: BLE001
                self._send(400, ("stylesheet rejected: %s" % exc).encode(), "text/plain; charset=utf-8")
                return
            self._send(200, ("ok, using %s" % used).encode(), "text/plain; charset=utf-8")
            return
        if self.path != "/transform":
            self._send(404, b"not found", "text/plain; charset=utf-8")
            return
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > MAX_BODY:
            self._send(400, b"bad content length", "text/plain; charset=utf-8")
            return
        payload = self.rfile.read(length)
        try:
            out = transform(payload).encode("utf-8")
        except Exception as exc:  # noqa: BLE001 - report anything to the client
            msg = ("transform error: %s" % exc).encode("utf-8", "replace")
            self._send(500, msg, "text/plain; charset=utf-8")
            return
        try:  # keep the last exchange for diagnosis
            if length < 8_000_000:
                with open("/tmp/xslt-last.xml", "wb") as fh:
                    fh.write(payload)
                with open("/tmp/xslt-last.html", "wb") as fh:
                    fh.write(out)
        except Exception:
            pass
        self._send(200, out, "text/html; charset=utf-8")

    def log_message(self, fmt, *args):  # keep journald quiet
        pass


def main() -> None:
    host = "127.0.0.1"
    port = 5099
    if len(sys.argv) > 1:
        port = int(sys.argv[1])
    server = ThreadingHTTPServer((host, port), Handler)
    server.serve_forever()


if __name__ == "__main__":
    main()

