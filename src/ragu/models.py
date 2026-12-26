"""The oMLX embedding model, shared by pages and questions so they compare."""
import base64
import http.client
import json
import os
import socket
import urllib.error
import urllib.request
from pathlib import Path

BASE_URL = os.environ.get("OPENAI_BASE_URL", "http://127.0.0.1:60000/v1").rstrip("/")
EMBEDDER = os.environ.get("RAGU_EMBEDDER", "Qwen3-VL-Embedding-8B-8bit-mlx")
KEY_FILE = Path(os.environ.get("RAGU_HOME", ".")) / "omlx-key"  # an oMLX sub-key: inference only, revocable on its own


def api_key():
    key = os.environ.get("OMLX_API_KEY") or os.environ.get("OPENAI_API_KEY")
    if not key and KEY_FILE.exists():
        key = KEY_FILE.read_text().strip()
    return key or ""


class UnixConnection(http.client.HTTPConnection):
    def __init__(self, socket_path, **kwargs):
        super().__init__("localhost", **kwargs)
        self.socket_path = socket_path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.socket_path)


class UnixHandler(urllib.request.HTTPHandler):
    def __init__(self, socket_path):
        super().__init__()
        self.socket_path = socket_path

    def http_open(self, req):
        return self.do_open(
            lambda _host, **kwargs: UnixConnection(self.socket_path, **kwargs), req)


def endpoint():
    """The opener and URL prefix for BASE_URL: http(s)://…/v1, or unix:///socket
    for a server, or a relay in front of one, listening on a Unix socket."""
    if not BASE_URL.startswith("unix://"):
        return urllib.request.build_opener(), BASE_URL
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}),
                                         UnixHandler(BASE_URL.removeprefix("unix://")))
    return opener, "http://localhost/v1"


def request(path, payload=None):
    key = api_key()
    opener, base = endpoint()
    req = urllib.request.Request(
        base + path, data=payload and json.dumps(payload).encode(),
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {key}"})
    try:
        with opener.open(req, timeout=900) as response:
            return json.load(response)
    except urllib.error.HTTPError as exc:
        if exc.code == 401:
            raise SystemExit(f"oMLX refused the request: put an oMLX key in {KEY_FILE.resolve()}") from exc
        raise RuntimeError(f"oMLX {path}: {exc.code} {exc.read().decode()[:500]}") from exc
    except urllib.error.URLError as exc:
        raise SystemExit(f"oMLX is not reachable at {BASE_URL}: {exc.reason}") from exc


def require(model):
    available = [entry["id"] for entry in request("/models")["data"]]
    if model not in available:
        raise SystemExit(f"oMLX has no model {model!r}; available: {', '.join(available)}")


def embed(item):
    body = request("/embeddings", {"model": EMBEDDER, "items": [item]})
    return body["data"][0]["embedding"]


def embed_page(png):
    return embed({"image": "data:image/png;base64," + base64.b64encode(png).decode()})


def embed_question(question):
    return embed({"text": question})


def embed_text(text):
    return embed({"text": text})
