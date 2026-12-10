"""附件保存在数据目录的 uploads/ 下，随消息以绝对路径提交。"""
from __future__ import annotations

import time
import uuid
from pathlib import Path
from urllib.parse import quote

from workbench.core.attachments import IMAGE_TYPES, file_name, image_type
from workbench.core.errors import BadRequest, NotFound, PayloadTooLarge
from workbench.core.settings import get_settings
from workbench.db.repositories import TaskRepo

MAX_UPLOAD = 20 * 1024 * 1024
DRAFT_MAX_AGE = 3 * 24 * 60 * 60


def uploads_dir() -> Path:
    return get_settings().paths.uploads


def url_of(path: str | Path) -> str:
    return "/api/uploads/" + quote(Path(path).name, safe="")


def describe(paths: list[str]) -> dict:
    images, files = [], []
    for path in paths:
        url = url_of(path)
        if image_type(path):
            images.append(url)
        else:
            files.append({"url": url, "name": file_name(path) or Path(path).name})
    return {"images": images, "files": files}


def validate(paths: list[str]) -> list[str]:
    """只接受 uploads/ 下已存在的文件。"""
    root = uploads_dir().resolve()
    out = []
    for p in paths:
        f = Path(p).resolve()
        if f.parent != root or not f.is_file():
            raise BadRequest(f"附件不存在：{p}")
        out.append(str(f))
    return out


def save(data: bytes | bytearray, name: str, content_type: str, *, draft: bool = False) -> dict:
    if not data:
        raise BadRequest("文件为空")
    if len(data) > MAX_UPLOAD:
        raise PayloadTooLarge("附件不能超过 20MB")
    name = Path(name.replace("\\", "/")).name
    name = "".join(c if c.isprintable() else "_" for c in name).strip()
    if name in ("", ".", ".."):
        name = "附件"
    # 限制 UTF-8 文件名长度，给上传前缀和扩展名留空间。
    if len(name.encode()) > 180:
        suffix = Path(name).suffix.encode()[:20].decode(errors="ignore")
        name = Path(name).stem.encode()[:160].decode(errors="ignore") + suffix
    ext = Path(name).suffix.lower().lstrip(".")
    if ext not in IMAGE_TYPES:
        ext = next((key for key, mime in IMAGE_TYPES.items() if mime == content_type), "")
    prefix = "draft-" if draft else ""
    uid = uuid.uuid4().hex
    stored = f"{uid}.{ext}" if ext else f"file-{uid}-{name}"
    f = uploads_dir() / (prefix + stored)
    f.write_bytes(data)
    return {"path": str(f), "url": url_of(f), "name": name, "size": len(data)}


def resolve(name: str) -> Path:
    root = uploads_dir().resolve()
    f = (root / name).resolve()
    if f.parent != root or not f.is_file() or not (image_type(f) or file_name(f)):
        raise NotFound("附件不存在")
    return f


def remove(paths: set[str]) -> None:
    root = uploads_dir().resolve()
    for i in paths:
        if Path(i).resolve().parent == root:
            Path(i).unlink(missing_ok=True)


def purge_draft_uploads() -> None:
    """清理草稿产生的过期上传文件，保留任务和运行记录引用的附件。"""
    cutoff = time.time() - DRAFT_MAX_AGE
    expired = set()
    for path in uploads_dir().glob("draft-*"):
        try:
            if (image_type(path) or file_name(path)) and not path.is_symlink() and path.is_file():
                if path.stat().st_mtime <= cutoff:
                    expired.add(str(path.resolve()))
        except FileNotFoundError:
            continue
    remove(TaskRepo.unreferenced_images(expired))
