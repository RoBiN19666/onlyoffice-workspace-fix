#!/usr/bin/env python3
"""
Companion service for the ONLYOFFICE Workspace 12.9.0 browser shims.

1. POST /transform
   XSLT rendering for the Files module. Chromium removed XSLTProcessor, so the
   browser cannot transform folder listings anymore; libxslt (the reference
   implementation) does it here instead.

2. GET /short-link?url=...
   Look up the already-created short code for one share link, using the
   portal's own `short_links` table. The browser shim uses it to show and copy
   the short variant again after the share dialog is reopened.
"""
import base64
import hashlib
import json
import os
import re
import subprocess
import sys
import threading
import time
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

from lxml import etree

XSL_PATH = "/opt/xslt-service/collection.xsl"
DB_CONFIG = "/opt/xslt-service/db.json"
MAX_BODY = 16 * 1024 * 1024  # a folder page is ~100 KB; post it with the stylesheet
MAX_OUTPUT = 8 * 1024 * 1024  # bound one transform response
MYSQL_TIMEOUT = 15

_state = {"tr": None}
_lock = threading.Lock()
_xsl_cache = OrderedDict()  # sha1(stylesheet) -> compiled XSLT
_xsl_cache_lock = threading.Lock()
XSL_CACHE_MAX = 8

# XSLT is fed stylesheets from the network, so no external resources, no entity
# expansion and no huge-tree parsing: document()/include and DTD bombs are out.
_XSLT_ACCESS = etree.XSLTAccessControl(
    read_file=False, write_file=False, create_dir=False,
    read_network=False, write_network=False,
)


def _parser():
    return etree.XMLParser(resolve_entities=False, no_network=True, huge_tree=False)


# ---------------------------------------------------------------- stylesheet


def _strip_register(root):
    """<register .../> is an ONLYOFFICE server-side directive; libxslt rejects it."""
    for reg in list(root.iter()):
        if isinstance(reg.tag, str) and reg.tag == "register":
            reg.getparent().remove(reg)


def _compile(data: bytes):
    root = etree.fromstring(data, parser=_parser())
    _strip_register(root)
    return etree.XSLT(etree.ElementTree(root), access_control=_XSLT_ACCESS)


def _load(path):
    # The on-disk collection.xsl pulls its siblings in via xsl:include, so it
    # needs a real base URI and read access to that directory. These are our own
    # trusted files, unlike the stylesheet that arrives over the network.
    tree = etree.parse(path, parser=_parser())
    root = tree.getroot()
    _strip_register(root)
    return etree.XSLT(etree.ElementTree(root))


def _rebuild():
    _state["tr"] = _load(XSL_PATH)
    return XSL_PATH


def stylesheet_for(xsl_text: str):
    """Compiled XSLT for a stylesheet sent by the browser, cached by content."""
    key = hashlib.sha1(xsl_text.encode("utf-8")).hexdigest()
    with _xsl_cache_lock:
        found = _xsl_cache.get(key)
        if found is not None:
            _xsl_cache.move_to_end(key)
            return found
    compiled = _compile(xsl_text.encode("utf-8"))
    with _xsl_cache_lock:
        _xsl_cache[key] = compiled
        while len(_xsl_cache) > XSL_CACHE_MAX:
            _xsl_cache.popitem(last=False)
    return compiled


def _bounded_output(out: str) -> str:
    if len(out) > MAX_OUTPUT:
        raise ValueError("transform output exceeds %d bytes" % MAX_OUTPUT)
    return out


def transform(payload: bytes) -> str:
    # New-style request: {"xsl": "<stylesheet>", "xml": "<document>"}.
    # The browser fetches the stylesheet from the portal (already localized to
    # the user's language) and sends it along, so the server needs no copy of
    # its own and the install has no manual step.
    if payload.lstrip()[:1] == b"{":
        try:
            req = json.loads(payload)
            xsl_text, xml_text = req.get("xsl"), req.get("xml")
        except Exception:
            xsl_text = xml_text = None
        if xsl_text and xml_text:
            compiled = stylesheet_for(xsl_text)
            doc = etree.fromstring(xml_text.encode("utf-8"), parser=_parser())
            with _lock:  # lxml's XSLT object is shared, keep it serialized
                return _bounded_output(str(compiled(doc)))
    # Legacy body: raw XML, transformed with the stylesheet on disk.
    doc = etree.fromstring(payload, parser=_parser())
    with _lock:
        return _bounded_output(str(_state["tr"](doc)))


# ------------------------------------------------------------- short links

_index = {"map": {}, "ts": 0.0, "last_attempt": 0.0}
_index_lock = threading.Lock()
INDEX_TTL = 60  # seconds


def _b64_to_text(chunk: str):
    """Decode one base64 chunk, tolerating the URL-safe alphabet and padding."""
    s = chunk.replace("-", "+").replace("_", "/")
    s += "=" * (-len(s) % 4)
    try:
        return base64.b64decode(s, validate=False).decode("utf-8", "ignore")
    except Exception:
        return None


def _decode_doc(doc: str):
    """doc holds base64 payload; some old links carry one stray trailing char."""
    for candidate in (doc, doc[:-1] if len(doc) > 1 else ""):
        if not candidate:
            continue
        txt = _b64_to_text(candidate)
        if txt:
            return txt
    return None


def key_from_url(url: str):
    """Extract the link identity from a file or folder share URL.

    Two shapes exist: a normal share link carries {"entry","link"} (entry id +
    link id), a "quick external link" carries just the entry id as a string.
    Both are normalized to one key: "<entry>|<link>" or "quick|<entry>".

    A file share uses the ``doc`` query parameter; a folder share uses
    ``share`` and appends the folder id as a fragment (``#<folderId>``).
    """
    m = re.search(r"[?&](?:doc|share)=([^&#]+)", url or "")
    if not m:
        return None
    txt = _decode_doc(m.group(1))
    if not txt:
        return None
    start, end = txt.find("{"), txt.rfind("}")
    if 0 <= start < end:
        try:
            payload = json.loads(txt[start:end + 1].replace('\\"', '"'))
        except Exception:
            payload = None
        if isinstance(payload, dict) and payload.get("entry") and payload.get("link"):
            return "%s|%s" % (payload["entry"], payload["link"])
    quoted = re.search(r'"([^"]+)"', txt)
    if quoted:
        return "quick|" + quoted.group(1)
    return None


def _db_config():
    with open(DB_CONFIG, "r", encoding="utf-8") as fh:
        return json.load(fh)


def _load_short_links():
    cfg = _db_config()
    env = dict(os.environ, MYSQL_PWD=cfg["password"])
    cmd = [
        "/usr/bin/mysql",
        "-u" + cfg["user"],
        "-h" + cfg["host"],
        "-N", "-B", cfg["database"],
        "-e", "select short, link from short_links",
    ]
    out = subprocess.run(cmd, env=env, capture_output=True, timeout=MYSQL_TIMEOUT, check=True).stdout
    result = {}
    for line in out.decode("utf-8", "ignore").splitlines():
        parts = line.split("\t")
        if len(parts) != 2:
            continue
        short, link = parts[0].strip(), parts[1].strip()
        if not short or not link:
            continue
        key = key_from_url(link)
        if not key:
            continue
        parsed = urlparse(link)
        base = "%s://%s" % (parsed.scheme, parsed.netloc) if parsed.scheme else ""
        result[key] = base + "/sh/" + short
    return result


def short_index(force=False):
    with _index_lock:
        now = time.time()
        if not force and _index["map"] and now - _index["ts"] < INDEX_TTL:
            return _index["map"]
        # Never start more than one DB refresh per second, even when the map is
        # empty because MySQL is unavailable: the browser calls this endpoint
        # synchronously from an XHR response handler.
        if now - _index["last_attempt"] < 1:
            return _index["map"]
        _index["last_attempt"] = now
        try:
            _index["map"] = _load_short_links()
            _index["ts"] = time.time()
        except Exception as exc:  # keep serving the stale map rather than fail
            print("short_links refresh failed: %s" % exc, flush=True)
        return _index["map"]


# -------------------------------------------------------------------- http


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "workspace-shims/1.0"

    def _send(self, code: int, body: bytes, ctype: str) -> None:
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _json(self, obj, code=200):
        self._send(code, json.dumps(obj, ensure_ascii=False).encode("utf-8"),
                   "application/json; charset=utf-8")

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == "/health":
            self._send(200, b"ok", "text/plain; charset=utf-8")
            return
        if parsed.path == "/short-link":
            url = (parse_qs(parsed.query).get("url") or [""])[0]
            key = key_from_url(url)
            found = short_index().get(key) if key else None
            if key and not found:
                # The cached table can be up to INDEX_TTL old. A link shortened a
                # moment ago is not in it yet, so refresh once and retry.
                found = short_index(force=True).get(key)
            if found:
                self._send(200, found.encode("utf-8"), "text/plain; charset=utf-8")
            else:
                self._send(204, b"", "text/plain; charset=utf-8")
            return
        self._send(404, b"not found", "text/plain; charset=utf-8")

    def do_POST(self):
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
        self._send(200, out, "text/html; charset=utf-8")

    def log_message(self, fmt, *args):  # keep journald quiet
        pass


def main() -> None:
    host = "127.0.0.1"
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 5099
    _rebuild()
    try:
        short_index(force=True)  # warm the cache before the first request
    except Exception:
        pass
    ThreadingHTTPServer((host, port), Handler).serve_forever()


if __name__ == "__main__":
    main()
