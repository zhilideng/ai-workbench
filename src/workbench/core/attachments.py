"""附件类型和 CLI 提示词。历史图片和普通文件共用上传目录。"""
from __future__ import annotations

import re
from pathlib import Path

IMAGE_TYPES = {"png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "gif": "image/gif", "webp": "image/webp"}
_FILE_NAME = re.compile(r"(?:draft-)?file-[0-9a-f]{32}-(.+)")


def file_name(path: str | Path) -> str | None:
    match = _FILE_NAME.fullmatch(Path(path).name)
    return match[1] if match else None


def image_type(path: str | Path) -> str | None:
    return None if file_name(path) is not None else IMAGE_TYPES.get(Path(path).suffix.lower().lstrip("."))


def with_files(prompt: str, attachments: list[str]) -> str:
    files = [path for path in attachments if not image_type(path)]
    if not files:
        return prompt
    return ((prompt or "请查看附带的文件。") + "\n\n附带文件（请读取以下路径的文件）：\n"
            + "\n".join(f"- {path}" for path in files))
