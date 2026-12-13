"""从已保存的 CLI 事件读取成果，不依赖模型在最终回复里重复给出入口。"""
from __future__ import annotations

import base64
import binascii
import re
from dataclasses import dataclass
from pathlib import Path
from uuid import UUID

from workbench.core.attachments import image_type
from workbench.engines.codex import codex_home
from workbench.services import runlog

_MAX_INLINE_SIZE = 32 * 1024 * 1024
_IMAGE_PREFIXES = {"iVBORw0KGgo": "image/png", "/9j/": "image/jpeg", "R0lGOD": "image/gif", "UklGR": "image/webp"}
_SITE_TOOLS = {"sites.create_site", "sites.save_version_and_deploy_private", "sites.get_deployment_status",
               "sites.publish_site", "sites.get_site"}
_DEV_URL = re.compile(r"(?:\bLocal\s*:\s*|\b(?:running|listening)\s+(?:on|at)\s+)(https?://\S+)", re.I)
_LOCAL_HOST = re.compile(r"https?://(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0):\d+(?:[/?#]|$)", re.I)


def _image_mime(encoded: str) -> str | None:
    return next((mime for prefix, mime in _IMAGE_PREFIXES.items() if encoded.startswith(prefix)), None)


@dataclass(frozen=True)
class RecordedImage:
    number: int
    path: Path | None
    encoded: str

    def inline_bytes(self) -> tuple[bytes, str] | None:
        mime = _image_mime(self.encoded)
        if not mime:
            return None
        try:
            data = base64.b64decode(self.encoded, validate=True)
        except (ValueError, binascii.Error):
            return None
        if mime == "image/webp" and data[8:12] != b"WEBP":
            return None
        return data, mime


def _codex_image_path(session_id: str, raw: dict) -> Path | None:
    try:
        if not isinstance(session_id, str):
            return None
        session = str(UUID(session_id))
        folder = (codex_home() / "generated_images").resolve() / session
        saved = raw.get("savedPath") or raw.get("saved_path")
        item_id = raw.get("id", "")
        if not saved and isinstance(item_id, str) and re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", item_id):
            saved = str(folder / (item_id + ".png"))
        if not isinstance(saved, str) or not saved:
            return None
        path = Path(saved).resolve()
        if path.parent == folder and image_type(path):
            return path
    except (OSError, ValueError, RuntimeError):
        pass
    return None


def _site_links(item: dict):
    result = item.get("result")
    structured = result.get("structuredContent") if isinstance(result, dict) else None
    if not isinstance(structured, dict):
        return
    for key in ("current_live_url", "current_preview_url", "url"):
        if isinstance(value := structured.get(key), str) and value:
            yield ("web", value)


def recorded_outputs(run_id: int):
    """按本轮运行事件顺序返回已有的图片、交付文件和网站地址。"""
    session_id = ""
    writes = {}
    numbered_images = 0
    image_ids = set()
    for event in runlog.events(run_id):
        if not isinstance(event, dict):
            continue
        event_type = event.get("type")
        if event_type == "thread.started":
            session_id = event.get("thread_id") or ""
        elif event_type == "item.completed":
            item = event.get("item") or {}
            kind = item.get("item_type") or item.get("type")
            if kind in {"imageGeneration", "image_generation"}:
                raw = item.get("raw") or item
                item_id = raw.get("id") if isinstance(raw.get("id"), str) else ""
                if raw.get("status") != "completed" or item_id in image_ids:
                    continue
                encoded = raw.get("result")
                if not isinstance(encoded, str) or len(encoded) > _MAX_INLINE_SIZE or not _image_mime(encoded):
                    encoded = ""
                path = _codex_image_path(session_id, raw)
                if item_id:
                    image_ids.add(item_id)
                # 编号与事件绑定，即便后来删除了其中一张原图，其他图片的入口也不变。
                numbered_images += 1
                if (path and path.is_file()) or encoded:
                    yield ("image", RecordedImage(numbered_images, path, encoded))
            elif kind == "file_change" and item.get("status") == "completed":
                for change in item.get("changes") or []:
                    if (change.get("kind") in {"add", "update"}) and isinstance(path := change.get("path"), str):
                        yield ("file", path)
            elif kind == "mcp_tool_call" and item.get("status") == "completed" and not item.get("error"):
                if item.get("tool") in _SITE_TOOLS:
                    yield from _site_links(item)
            elif kind == "command_execution" and item.get("exit_code") in (None, 0):
                for match in _DEV_URL.finditer(item.get("aggregated_output") or ""):
                    if _LOCAL_HOST.match(match[1]):
                        yield ("local_web", match[1])
        elif event_type in {"assistant", "user"}:
            blocks = (event.get("message") or {}).get("content")
            for block in blocks if isinstance(blocks, list) else ():
                if not isinstance(block, dict):
                    continue
                if event_type == "assistant" and block.get("type") == "tool_use" and block.get("name") in {"Write", "Edit", "MultiEdit"}:
                    path = (block.get("input") or {}).get("file_path")
                    if block.get("id") and isinstance(path, str):
                        writes[block["id"]] = path
                if event_type == "user" and block.get("type") == "tool_result":
                    path = writes.pop(block.get("tool_use_id"), None)
                    if path and not block.get("is_error"):
                        yield ("file", path)
