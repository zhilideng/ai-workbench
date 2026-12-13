"""给静态成果前端提供独立的、只读的本机预览站点。"""
from __future__ import annotations

import hmac
import secrets
from http.cookies import CookieError, SimpleCookie
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import quote, unquote, urlsplit

_COOKIE = "wb_preview"
_STATIC = set(".html .htm .css .js .mjs .cjs .json .map .wasm .webmanifest .xml .txt .svg .png .jpeg .jpg "
              ".gif .webp .avif .ico .bmp .woff .woff2 .ttf .otf .mp4 .mov .webm .mp3 .wav .m4a .ogg .pdf".split())


class LocalReviewSite:
    def __init__(self, index: Path):
        root = index.parent
        token = secrets.token_urlsafe(32)
        entry = "/" + quote(index.name)

        class Handler(SimpleHTTPRequestHandler):
            extensions_map = {**SimpleHTTPRequestHandler.extensions_map, ".js": "text/javascript", ".mjs": "text/javascript"}

            def log_message(self, *_args):
                pass

            def tenant_cookie(self) -> str:
                try:
                    cookie = SimpleCookie(self.headers.get("Cookie", "")).get(_COOKIE)
                except CookieError:
                    return ""
                return cookie.value if cookie else ""

            def end_headers(self):
                self.send_header("Cache-Control", "no-store")
                self.send_header("Referrer-Policy", "no-referrer")
                self.send_header("X-Content-Type-Options", "nosniff")
                super().end_headers()

            def send_head(self):
                path = urlsplit(self.path).path
                if self.headers.get("Host") != host:
                    return self.send_error(404)
                if path == "/" + token:
                    self.send_response(303)
                    self.send_header("Location", entry)
                    self.send_header("Set-Cookie", f"{_COOKIE}={token}; HttpOnly; SameSite=Strict; Path=/")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return None
                if not hmac.compare_digest(self.tenant_cookie().encode(), token.encode()):
                    return self.send_error(404)
                relative = Path(unquote(path).lstrip("/")) if path != "/" else Path(index.name)
                if any(part.startswith(".") for part in relative.parts) or "\0" in str(relative):
                    return self.send_error(404)
                target = (root / relative).resolve()
                if target.is_dir():
                    target = (target / "index.html").resolve()
                if (not target.is_relative_to(root) or any(part.startswith(".") for part in target.relative_to(root).parts)
                        or target.suffix.lower() not in _STATIC or not target.is_file()):
                    return self.send_error(404)
                try:
                    file = target.open("rb")
                except OSError:
                    return self.send_error(404)
                self.send_response(200)
                self.send_header("Content-Type", self.guess_type(str(target)))
                self.send_header("Content-Length", str(target.stat().st_size))
                self.end_headers()
                return file

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        host = f"127.0.0.1:{self.server.server_port}"
        self.origin = "http://" + host
        self.url = self.origin + "/" + token
        Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()
