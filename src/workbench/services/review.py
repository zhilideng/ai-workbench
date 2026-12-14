"""从已有回复读取成果入口，并将用户的验收意见交回该任务。"""
from __future__ import annotations

import os
import re
from pathlib import Path
from urllib.parse import unquote, urlsplit

from workbench.core.attachments import image_type
from workbench.core.errors import BadRequest, Conflict, NotFound, WorkbenchError
from workbench.db.repositories import RunRepo, TaskRepo
from workbench.services import review_outputs, tasks
from workbench.services.runner import HANDOFF_TURN_CHARS

_MARKDOWN_LINK = re.compile(r"\[([^\]\n]+)\]\(\s*(?:<([^>\n]+)>|((?:[^\s()]|\([^\s()]*\))+))")
_URL = re.compile(r"""https?://(?:[^\s<>"'`()（）【】]|\([^\s()]*\))+""", re.I)
_LOCAL_PATH = re.compile(r"`([^`\n]+)`|(?:file://)?[\w~./-]+\.[a-zA-Z0-9]{2,8}\b")
_DELIVERY = re.compile(r"打开|预览|访问|已发布|已部署|演示|成品|成果|上线|\b(?:live|preview|demo|launch|open|deployed)\b", re.I)
_REFERENCE = re.compile(r"参考|官方文档|教程|素材|依赖|\b(?:reference|tutorial|source|license)\b", re.I)
_PUNCTUATION = "，。！？；：、）】》〉，.,;!?]"
_KINDS = {
    **dict.fromkeys((".html", ".htm"), "html"),
    **dict.fromkeys((".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".avif", ".bmp", ".ico",
                     ".heic", ".heif", ".tif", ".tiff", ".jp2", ".jxl", ".icns"), "image"),
    **dict.fromkeys((".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".rtf", ".odt"), "document"),
    **dict.fromkeys((".txt", ".md", ".csv", ".tsv", ".json"), "text"),
    **dict.fromkeys((".mp4", ".webm", ".mov"), "video"),
    **dict.fromkeys((".mp3", ".wav", ".m4a", ".ogg"), "audio"),
    ".app": "app", ".pdf": "pdf", ".zip": "file",
}
_OUTPUT_DIRS = {"dist", "build", "out", "output", "public", "release", "exports", "artifacts", "deliverables"}
_SKIP_DIRS = {"node_modules", "vendor", "venv", "__pycache__", "coverage", "target", "assets", "tests", "fixtures"}
_FINDABLE = {"html", "app", "image", "pdf", "audio", "video", "document", "file"}
_REPORTS = {".md", ".txt", ".csv", ".tsv"}
_FRAME_HEADER = "接着改刚交付的成果，附图标出这次要改的位置。下列为「位置：改法」。"


def web_url(value: str) -> str:
    if not value or len(value) > 2048 or any(c.isspace() or ord(c) < 32 for c in value) or "\\" in value:
        raise BadRequest("请输入有效的网页地址")
    try:
        url = urlsplit(value)
        port = url.port
    except ValueError:
        raise BadRequest("请输入有效的网页地址") from None
    if (url.scheme not in ("http", "https") or not url.hostname or url.username is not None
            or url.password is not None or port == 0):
        raise BadRequest("请输入 HTTP 或 HTTPS 网页地址")
    return value


def artifact(value: str, label: str = "") -> dict:
    value = value.strip()
    if "://" in value and not value.startswith("file://"):
        target = web_url(value)
        return {"kind": "web", "target": target, "label": label or urlsplit(target).netloc}
    path = unquote(value.removeprefix("file://").removeprefix("sandbox:")) if value.startswith(("file://", "sandbox:/")) else value
    if not path or len(path) > 2048 or any(ord(c) < 32 for c in path) or path.startswith("//"):
        raise BadRequest("请输入任务目录内的文件或应用路径")
    suffix = Path(path).suffix.lower()
    if not suffix:
        raise BadRequest("请输入网页地址、文件路径或 .app 路径")
    kind = _KINDS.get(suffix, "image" if image_type(path) else "file")
    return {"kind": kind, "target": path, "label": label or Path(path).name}


def app_web_entry(app: Path) -> Path | None:
    """识别应用包自带的独立网页入口，资源范围限定在应用包内。"""
    try:
        resources = (app / "Contents" / "Resources").resolve()
        if not resources.is_relative_to(app) or resources == app:
            return None
        for name in ("index.html", "index.htm"):
            entry = resources / name
            if not entry.is_symlink() and entry.is_file():
                return entry
    except (OSError, RuntimeError):
        return None
    return None


def _candidate(task_id: int, target: str, label: str = "") -> dict | None:
    try:
        item = artifact(target, label.strip()[:120])
        if item["kind"] != "web":
            path = tasks.resolve_file(task_id, item["target"], application=item["kind"] == "app")
            item["target"] = str(path)
            if item["kind"] == "app" and (entry := app_web_entry(path)):
                item["app_preview"] = entry.relative_to(path).as_posix()
        return item
    except (WorkbenchError, OSError, ValueError, RuntimeError):
        return None


def _links(text: str):
    for line in text.splitlines():
        for match in _MARKDOWN_LINK.finditer(line):
            label, angled, value = match.groups()
            context = label or line
            if not _REFERENCE.search(context) or _DELIVERY.search(context):
                yield (10 if _DELIVERY.search(context) else 30, angled or value, label)
        # Markdown 链接已保留了标签和标点，剩下的文字才按裸地址或路径处理。
        remaining = _MARKDOWN_LINK.sub("", line)
        if _REFERENCE.search(remaining) and not _DELIVERY.search(remaining):
            continue
        score = 12 if _DELIVERY.search(remaining) else 31
        for match in _URL.finditer(remaining):
            yield (score, match[0].rstrip(_PUNCTUATION), "")
        for match in _LOCAL_PATH.finditer(_URL.sub("", remaining)):
            path = match[1] or match[0]
            if Path(unquote(path)).suffix.lower() in _KINDS:
                yield (score + 1, path, "")


def _workspace_outputs(task: dict, run: dict):
    # 扫描限定在这轮的工作目录和执行时间，排除依赖、测试与隐藏目录。
    root = Path(task["workdir"]) if task["workdir"] and not task["ssh_id"] else None
    if not root or not root.is_dir() or not run["started_at"] or not run["ended_at"]:
        return
    visited = 0
    for folder, dirs, files in os.walk(root):
        relative = Path(folder).relative_to(root)
        in_output = any(part.lower() in _OUTPUT_DIRS for part in relative.parts)
        visited += len(files) + len(dirs)
        if visited > 5000:
            break
        names = files + [name for name in dirs if name.lower().endswith(".app")]
        dirs[:] = sorted((name for name in dirs if len(relative.parts) < 5 and not name.startswith(".")
                          and name.lower() not in _SKIP_DIRS and not name.lower().endswith(".app")),
                         key=lambda name: (name.lower() not in _OUTPUT_DIRS, name))
        for name in names:
            suffix = Path(name).suffix.lower()
            kind = _KINDS.get(suffix)
            if name.startswith(".") or (kind not in _FINDABLE and suffix not in _REPORTS
                                         and not (in_output and kind == "text")):
                continue
            path = Path(folder) / name
            try:
                if not run["started_at"] - 1 <= path.stat().st_mtime <= run["ended_at"] + 1:
                    continue
            except OSError:
                continue
            score = 36
            if kind == "html" and name.lower() in {"index.html", "index.htm"}:
                score = 20
            elif kind in {"app", "html"}:
                score = 24
            yield (score + (0 if in_output else 3), str(path), str(path.relative_to(root)))


def _recorded_image_target(run_id: int, image: review_outputs.RecordedImage) -> str:
    return str(image.path) if image.path else f"生成图片 {image.number}（执行 #{run_id}）"


def _artifacts(task: dict, run: dict) -> list[dict]:
    ranked = []
    if run["review_target"]:
        ranked.append((0, run["review_target"], ""))
    ranked.extend(_links(run["result"] or ""))
    ranked.extend(_workspace_outputs(task, run))
    images = {}
    for kind, value in review_outputs.recorded_outputs(run["id"]):
        if kind == "image":
            label = f"生成图片 {value.number}"
            target = _recorded_image_target(run["id"], value)
            images[target] = {"kind": "image", "label": label, "target": target,
                              "image_id": value.number, "run_id": run["id"]}
            ranked.append((14, target, label))
        elif kind == "web":
            ranked.append((26, value.rstrip(_PUNCTUATION), ""))
        elif kind == "local_web" and not task["ssh_id"]:
            ranked.append((16, value.rstrip(_PUNCTUATION), ""))
        elif kind == "file":
            path = Path(value)
            suffix = path.suffix.lower()
            if suffix in _KINDS and not any(part.startswith(".") and part != ".." for part in path.parts):
                ranked.append((18 if suffix not in {".json", ".md", ".txt"} else 35, value, ""))
    items = {}
    for _, target, label in sorted(ranked, key=lambda entry: entry[0]):
        item = images.get(target) or _candidate(task["id"], target, label)
        if item:
            items.setdefault(item["target"], item)
    return list(items.values())


def _current(task_id: int) -> tuple[dict, dict | None]:
    task = TaskRepo.get(task_id)
    if not task:
        raise NotFound("任务不存在")
    run = RunRepo.latest(task_id)
    # 修改中断时仍可回到之前交付的成果，提交时继续用最新轮次校验并发。
    retry = (task["status"] in ("failed", "cancelled") and run
             and run["status"] in ("error", "cancelled", "interrupted")
             and RunRepo.recent_successes_before(task_id, run["id"]))
    if task["agent_id"] or (task["status"] not in ("review", "done") and not retry):
        raise Conflict("请在主任务进入待验收后打开成果")
    return task, run


def get_review(task_id: int) -> dict:
    task, run = _current(task_id)
    if not run:
        return {"run_id": None, "artifacts": [], "web_backups": {}}
    source_id = run["id"]
    artifacts = _artifacts(task, run) if run["status"] == "success" else []
    if not artifacts:
        # 简短的完成回复可能没有再次附上成果，沿用最近一次交付。
        for prior in RunRepo.recent_successes_before(task_id, run["id"]):
            artifacts = _artifacts(task, prior)
            if artifacts:
                source_id = prior["id"]
                break
    return {"run_id": run["id"], "artifacts": artifacts, "web_backups": _web_backups(task, source_id, artifacts)}


def get_run_artifacts(run_id: int) -> dict:
    """会话中按轮次展示成果，备用网页单独返回，避免混在本轮成果里。"""
    run = RunRepo.get(run_id)
    task = TaskRepo.get(run["task_id"]) if run else None
    if not task:
        raise NotFound("运行记录不存在")
    artifacts = _artifacts(task, run) if run["status"] == "success" else []
    return {"run_id": run_id, "artifacts": artifacts, "web_backups": _web_backups(task, run_id, artifacts)}


def _web_backups(task: dict, run_id: int, artifacts: list[dict]) -> dict:
    backups = {}
    targets = {item["target"] for item in artifacts if item["kind"] == "web"}
    if targets and not any(item["kind"] == "html" for item in artifacts):
        for prior in RunRepo.recent_successes_before(task["id"], run_id):
            previous = _artifacts(task, prior)
            # 只有此前的同一发布链接才可以借用其本地网页。
            local = [item for item in previous if item["kind"] == "html"]
            for item in previous if local else ():
                if item["kind"] == "web" and item["target"] in targets:
                    backups.setdefault(item["target"], local)
            if targets <= backups.keys():
                break
    return backups


def get_recorded_image(task_id: int, run_id: int, image_id: int) -> review_outputs.RecordedImage:
    run = RunRepo.get(run_id)
    if run and run["task_id"] == task_id and run["status"] == "success":
        for kind, output in review_outputs.recorded_outputs(run_id):
            if kind == "image" and output.number == image_id:
                return output
    raise NotFound("没有找到这张成果图片")


def set_target(task_id: int, run_id: int, target: str) -> dict:
    _, run = _current(task_id)
    if not run or run["id"] != run_id:
        raise Conflict("任务已进入新一轮，请重新打开验收")
    if target.strip():
        item = _candidate(task_id, target)
        if not item:
            raise BadRequest("请选择可访问的网页或任务目录内的文件")
        target = item["target"]
    else:
        target = ""
    if not RunRepo.set_review_target(task_id, run_id, target):
        raise Conflict("任务已进入新一轮，请重新打开验收")
    return get_review(task_id)


def _feedback_target(task: dict, target: str, page: str) -> str:
    # 只在生成反馈时解码一次。原始 URL 仍用于网页导航、标注匹配和截图。
    def readable(value: str) -> str:
        try:
            decoded = unquote(value, errors="strict")
        except UnicodeDecodeError:
            return value
        return decoded if decoded.isprintable() else value

    if page.startswith(("http://", "https://")) or (not page and target.startswith(("http://", "https://"))):
        return readable(page or target)
    if page and page != Path(target).name:
        page = readable(page)
    if Path(target).is_absolute() and task["workdir"]:
        try:
            target = str(Path(target).relative_to(task["workdir"]))
        except ValueError:
            pass
    if page and page not in (target, Path(target).name):
        return f"{target} → {page}" if target else page
    return target


def _feedback_location(location: str, selector: str, number: int | None) -> str:
    # 旧版把网页文字和 CSS 路径拼在一起。优先使用用户实际看到的文字。
    if selector:
        location = location.removesuffix(" · " + selector)
    label = " ".join(location.split())
    if label and label != selector:
        return f"「{label}」" if selector else label
    if re.fullmatch(r"#[\w-]+", selector):
        return selector
    return f"第{number}处标注" if number else "选中区域"


def _handoff_identifies_artifact(task: dict, run: dict | None, subject: str) -> bool:
    """交接给新会话的文字能唯一定位成果时，省略路径。"""
    if not subject or not run or run["status"] != "success":
        return False
    reply = run["result"] or ""
    if len(reply.strip()) > HANDOFF_TURN_CHARS:
        return False
    generated = {_recorded_image_target(run["id"], output)
                 for kind, output in review_outputs.recorded_outputs(run["id"]) if kind == "image"}
    # 新会话只带上历史文字，不会收到上一轮生成图片的工具记录。
    reported = set()
    for _, target, label in _links(reply):
        item = _candidate(task["id"], target, label)
        if item:
            path = item["target"]
        else:
            # 生成图可能保存在项目目录外，回复里的文件名仍能唯一指向本轮图片。
            try:
                link = Path(artifact(target)["target"]).expanduser()
            except (WorkbenchError, ValueError, RuntimeError):
                return False
            filename_only = link.name == str(link) or link.is_relative_to("/mnt/data")
            matches = [path for path in generated
                       if link == Path(path) or (filename_only and link.name == Path(path).name)]
            if len(matches) != 1:
                return False
            path = matches[0]
        reported.add(_feedback_target(task, path, ""))
    if reported:
        return reported == {subject}
    # 上一轮已明确要求修改同一成果时，简短的完成回复也可以接着用。
    prior = (run["prompt"] or "").splitlines()
    return prior[:2] == [_FRAME_HEADER, f"成果：{subject}"] or prior[:1] == [f"修改原成果 {subject}"]


def feedback_message(task_id: int, run_id: int | None, comments: list[dict], legacy_images: list[str] | None = None) -> tuple[str, list[str]]:
    task, run = _current(task_id)
    if (run["id"] if run else None) != run_id:
        raise Conflict("任务已进入新一轮，请重新打开验收")
    entries, images, picture_numbers = [], [], {}
    for item in comments:
        partial = item["scope"] == "part"
        annotated = item.get("annotated_frame", False)
        number = item.get("number")
        note = item["note"].strip()
        location = item["location"].strip()
        selector = item.get("selector", "").strip()
        path = item["image"].strip()
        if annotated and not (partial and path and number):
            raise BadRequest("局部标注缺少画面或框选编号")
        if not note or (partial and not (selector or location or annotated)):
            raise BadRequest("请为每处标注填写修改意见" if partial else "请填写修改意见")
        if not selector and re.fullmatch(r"#[\w-]+", location.rpartition(" · ")[2]):
            selector = location.rpartition(" · ")[2]
        target, page = item["target"].strip(), item["page"].strip()
        subject = _feedback_target(task, target, page)
        point = _feedback_location(location, selector, number) if partial and not annotated else ""
        image = ""
        if path:
            if path not in picture_numbers:
                images.append(path)
                picture_numbers[path] = len(images)
            image = f"图{picture_numbers[path]}"
        entries.append((subject, point, image, note, number if annotated else None))
    for path in legacy_images or []:
        if path not in images:
            images.append(path)
    has_numbered_frames = any(number is not None for _, _, _, _, number in entries)
    shared = entries[0][0] if all(entry[0] == entries[0][0] for entry in entries) else ""
    lines = [_FRAME_HEADER if has_numbered_frames else "接着改刚交付的成果。下列为「位置：改法」。"]
    # 单个成果的编号标注可以直接沿用原会话上下文。
    if shared and (not has_numbered_frames
                   or (not task["session_id"] and not _handoff_identifies_artifact(task, run, shared))):
        lines.append(f"成果：{shared}")
    for subject, location, image, note, number in entries:
        if number is not None:
            reference = f"{image}的{number}号框"
        else:
            reference = location or "整体"
            if image and (location or len(images) > 1):
                reference += f"（{image}）"
        point = " ".join(filter(None, ("" if shared else subject, reference)))
        opinion = note.replace("\n", "\n  ")
        lines.append(f"{point}：{opinion}")
    message = "\n".join(lines)
    if len(message.encode()) > 64000:
        raise BadRequest("修改意见合计过长，请精简后发送")
    return message, images
