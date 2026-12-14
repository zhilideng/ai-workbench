import base64
import json
import os
import time
from http.cookiejar import CookieJar
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import HTTPCookieProcessor, build_opener, urlopen
from uuid import uuid4

import pytest

from workbench.core.errors import BadRequest, NotFound
from workbench.core.shell import find_bin
from workbench.api.schemas import ReviewCommentIn
from workbench.db.repositories import RunRepo, TaskRepo
from workbench.desktop.review_site import LocalReviewSite
from workbench.services import review, runlog, tasks
from workbench.services.runner import Runner


def _complete(client, summary):
    task = client.post("/api/tasks", json={"project": "alpha", "prompt": "制作商品页"}).json()
    TaskRepo.update(task["id"], session_id="original-session")
    run_id = RunRepo.enqueue(task["id"], "制作商品页", [])
    RunRepo.finish(run_id, "success", 0, 0, summary, task_status="review")
    return task["id"], run_id


def test_review_reads_artifact_from_existing_reply_and_remembers_selection(client):
    reply = "完成商品页。打开 http://localhost:5173/shop。"
    task_id, run_id = _complete(client, reply)
    url = f"/api/tasks/{task_id}/review"
    data = client.get(url).json()
    assert data["artifacts"] == [{"kind": "web", "target": "http://localhost:5173/shop", "label": "localhost:5173"}]
    assert "reply" not in data
    assert [run["id"] for run in RunRepo.of_task(task_id)] == [run_id]
    assert client.put(url + "/target", json={"run_id": run_id, "target": "https://example.com/books"}).status_code == 200
    assert client.get(url).json()["artifacts"][0]["target"] == "https://example.com/books"
    assert client.put(url + "/target", json={"run_id": run_id + 1, "target": "dist/商城.app"}).status_code == 409
    revised = RunRepo.enqueue(task_id, "调整配送说明", [])
    RunRepo.finish(revised, "success", 0, 0, "配送说明已调整", task_status="review")
    current = client.get(url).json()
    assert current["artifacts"][0]["target"] == "https://example.com/books"
    assert current["run_id"] == revised


@pytest.mark.parametrize("status,task_status", [("cancelled", "done"), ("cancelled", "cancelled"), ("error", "failed")])
def test_reopen_previous_result_after_stopped_feedback(client, status, task_status):
    task_id, original = _complete(client, "打开 https://example.org/demo")
    stopped = RunRepo.enqueue(task_id, "调整布局", [])
    RunRepo.finish(stopped, status, 1, 0, "", task_status=task_status)
    url = f"/api/tasks/{task_id}/review"
    data = client.get(url).json()
    assert data["run_id"] == stopped
    assert data["artifacts"][0]["target"] == "https://example.org/demo"
    assert client.post(url + "/feedback", json={"run_id": original, "note": "加宽"}).status_code == 409
    comment = ReviewCommentIn(scope="whole", note="加宽", target="https://example.org/demo")
    assert "加宽" in review.feedback_message(task_id, stopped, [comment.model_dump()])[0]
    RunRepo.enqueue(task_id, "新任务", [])
    assert client.post(url + "/feedback", json={"run_id": stopped, "note": "加宽"}).status_code == 409


def test_review_finds_published_link_and_recent_static_output(client, env):
    source = env.projects_root / "alpha"
    entry = source / "welcome-page" / "dist" / "index.html"
    entry.parent.mkdir(parents=True)
    entry.write_text("<!doctype html><h1>欢迎</h1>")
    stale = source / "old.html"
    stale.touch()
    os.utime(stale, (1, 1))
    reply = "参考[官方文档](https://example.com/docs)。已发布：[打开欢迎页](https://welcome.example.com/shop_(new))"
    task_id, run_id = _complete(client, reply)
    TaskRepo.update(task_id, workdir=str(source))
    now = RunRepo.get(run_id)["started_at"]
    os.utime(entry, (now, now))
    data = client.get(f"/api/tasks/{task_id}/review").json()
    assert data["artifacts"] == [
        {"kind": "web", "target": "https://welcome.example.com/shop_(new)", "label": "打开欢迎页"},
        {"kind": "html", "target": str(entry), "label": "welcome-page/dist/index.html"},
    ]


@pytest.mark.parametrize("reply", ["已生成写实照片。", "生成文件：[picture.png](picture.png)",
                                  "生成文件：[picture.png](sandbox:/mnt/data/picture.png)"])
def test_review_loads_codex_image_from_log(client, tmp_path, monkeypatch, reply):
    monkeypatch.setenv("CODEX_HOME", str(tmp_path))
    thread = str(uuid4())
    image = tmp_path / "generated_images" / thread / "picture.png"
    image.parent.mkdir(parents=True)
    encoded = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3McAAAAASUVORK5CYII="
    data = base64.b64decode(encoded)
    image.write_bytes(data)
    task_id, run_id = _complete(client, reply)
    runlog.append(run_id, {"type": "thread.started", "thread_id": thread})
    raw = {"type": "imageGeneration", "id": "picture", "status": "completed", "savedPath": str(image), "result": encoded}
    runlog.append(run_id, {"type": "item.completed", "item": {"item_type": "imageGeneration", "type": "other", "raw": raw}})
    url = f"/api/tasks/{task_id}/review"
    item = client.get(url).json()["artifacts"][0]
    assert item == {"kind": "image", "label": "生成图片 1", "target": str(image), "image_id": 1, "run_id": run_id}
    assert client.get(url + f"/images/{run_id}/1").content == data
    comment = ReviewCommentIn(scope="part", target=str(image), annotated_frame=True, number=1,
                              image="marked.png", note="背景亮一些").model_dump()
    message, attachments = review.feedback_message(task_id, run_id, [comment])
    assert message == "接着改刚交付的成果，附图标出这次要改的位置。下列为「位置：改法」。\n图1的1号框：背景亮一些"
    assert attachments == ["marked.png"]
    RunRepo.enqueue(task_id, "继续修改", [])
    image.unlink()
    events = client.get(f"/api/runs/{run_id}/events", params={"artifacts": True}).json()
    assert events["outputs"]["artifacts"] == [item]
    response = client.get(url + f"/images/{run_id}/1")
    assert response.status_code == 200 and response.headers["Content-Type"] == "image/png"
    assert response.content == data
    other_task, _ = _complete(client, "另一个任务。")
    assert client.get(f"/api/tasks/{other_task}/review/images/{run_id}/1").status_code == 404


def test_conversation_website_backup_is_kept_separate_from_the_run_artifacts(client, env):
    root = env.projects_root / "alpha"
    page = root / "dist" / "index.html"
    page.parent.mkdir()
    page.write_text("<!doctype html><h1>本地成果</h1>")
    internal = root / ".openai" / "hosting.json"
    internal.parent.mkdir()
    internal.write_text("{}")
    for path in (page, internal):
        os.utime(path, (1, 1))
    site = "https://example.com/preview"
    task_id, prior_id = _complete(client, f"[查看已发布网页]({site})")
    runlog.append(prior_id, {"type": "item.completed", "item": {"type": "file_change", "status": "completed", "changes": [
        {"kind": "add", "path": "dist/index.html"}, {"kind": "add", "path": ".openai/hosting.json"},
    ]}})
    previous = client.get(f"/api/runs/{prior_id}/events", params={"artifacts": True}).json()["outputs"]
    assert [(item["kind"], item["target"]) for item in previous["artifacts"]] == [("web", site), ("html", str(page))]
    next_id = RunRepo.enqueue(task_id, "把按钮放大", [])
    RunRepo.finish(next_id, "success", 0, 0, f"[查看已发布网页]({site})\n[访问另一个网页](https://example.org)", task_status="review")
    current = client.get(f"/api/runs/{next_id}/events", params={"artifacts": True}).json()["outputs"]
    assert all(item["kind"] == "web" for item in current["artifacts"])
    assert current["web_backups"] == {site: [{"kind": "html", "label": "index.html", "target": str(page)}]}
    assert client.get(f"/api/tasks/{task_id}/review").json() == current
    other_id = RunRepo.enqueue(task_id, "新建另一个网站", [])
    RunRepo.finish(other_id, "success", 0, 0, "[打开新网站](https://different.example.com)", task_status="review")
    other = client.get(f"/api/tasks/{task_id}/review").json()
    assert [item["target"] for item in other["artifacts"]] == ["https://different.example.com"]
    assert other["web_backups"] == {}


def test_conversation_pdf_artifact_has_a_readable_first_page(client, env):
    quartz = pytest.importorskip("Quartz")
    from Foundation import NSURL

    page = env.projects_root / "alpha" / "成果报告.pdf"
    bounds = quartz.CGRectMake(0, 0, 400, 560)
    context = quartz.CGPDFContextCreateWithURL(NSURL.fileURLWithPath_(str(page)), bounds, None)
    quartz.CGPDFContextBeginPage(context, None)
    quartz.CGContextFillRect(context, quartz.CGRectMake(20, 20, 120, 50))
    quartz.CGPDFContextEndPage(context)
    quartz.CGPDFContextClose(context)
    task_id, run_id = _complete(client, "[成果报告](成果报告.pdf)")
    outputs = client.get(f"/api/runs/{run_id}/events", params={"artifacts": True}).json()["outputs"]
    assert outputs["artifacts"] == [{"kind": "pdf", "label": "成果报告", "target": str(page)}]
    thumbnail = client.get(f"/api/tasks/{task_id}/review/pdf/1", params={"path": str(page), "size": 240})
    assert thumbnail.headers["Content-Type"] == "image/png" and thumbnail.content.startswith(b"\x89PNG")


def test_legacy_image_events_and_paths_outside_the_recorded_session(client, tmp_path, monkeypatch):
    monkeypatch.setenv("CODEX_HOME", str(tmp_path))
    thread = str(uuid4())
    folder = tmp_path / "generated_images" / thread
    other = tmp_path / "other.png"
    other.write_bytes(b"unrelated")
    folder.mkdir(parents=True)
    alias = folder / "linked.png"
    alias.symlink_to(other)
    image = folder / "valid.png"
    image.write_bytes(b"image")
    task_id, run_id = _complete(client, "完成。")
    runlog.append(run_id, {"type": "thread.started", "thread_id": thread})
    for name, path in (("unsafe", str(alias)), ("valid", "")):
        runlog.append(run_id, {"type": "item.completed", "item": {
            "type": "image_generation", "id": name, "status": "completed", "saved_path": path,
        }})
    url = f"/api/tasks/{task_id}/review"
    assert [item["target"] for item in client.get(url).json()["artifacts"]] == [str(image)]
    assert client.get(url + f"/images/{run_id}/1").status_code == 404
    assert client.get(url + f"/images/{run_id}/2").content == b"image"


@pytest.mark.parametrize("name,kind", [("demo.html", "html"), ("报告.pdf", "pdf"), ("清单.csv", "text"),
                                      ("图.svg", "image"), ("动画.mp4", "video"), ("演示.pptx", "document"),
                                      ("照片.HEIC", "image"), ("样本.TIFF", "image"), ("压缩包.zip", "file")])
def test_tool_reported_artifacts_do_not_depend_on_the_modification_time(client, env, name, kind):
    path = env.projects_root / "alpha" / name
    path.touch()
    os.utime(path, (1, 1))
    task_id, run_id = _complete(client, "已完成。")
    runlog.append(run_id, {"type": "item.completed", "item": {"type": "file_change", "status": "completed",
                                                           "changes": [{"kind": "add", "path": name}]}})
    artifacts = client.get(f"/api/tasks/{task_id}/review").json()["artifacts"]
    assert artifacts == [{"kind": kind, "label": name, "target": str(path)}]


def test_review_lists_all_mixed_outputs_like_conversation(client, env):
    root = env.projects_root / "alpha"
    formats = "doc docx xls xlsx ppt pptx rtf odt".split()
    images = "png jpg jpeg gif webp svg avif bmp ico heic heif tif tiff jp2 jxl icns".split()
    names = [f"交付 {i}.{ext}" for i, ext in enumerate(formats + images)]
    for name in names:
        (root / name).touch()
    task_id, run_id = _complete(client, "\n".join(f"[{name}](<{name}>)" for name in names))
    result = client.get(f"/api/tasks/{task_id}/review").json()
    assert result == review.get_run_artifacts(run_id)
    assert [item["kind"] for item in result["artifacts"]] == ["document"] * len(formats) + ["image"] * len(images)


def test_review_image_preview_converts_without_changing_original(client, env, tmp_path):
    pytest.importorskip("Quartz")
    root = env.projects_root / "alpha"
    path = root / "示例.png"
    png = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3McAAAAASUVORK5CYII=")
    path.write_bytes(png)
    task_id, _ = _complete(client, "已完成。")
    url = f"/api/tasks/{task_id}/review/image"
    result = client.get(url, params={"path": path.name})
    assert result.status_code == 200 and result.content.startswith(b"\x89PNG")
    assert path.read_bytes() == png
    for name in ("损坏.tiff", "不是图片.docx", "矢量.svg"):
        (root / name).write_bytes(b"broken")
        assert client.get(url, params={"path": name}).status_code == 400
    outside = tmp_path / "outside.png"
    outside.write_bytes(png)
    assert client.get(url, params={"path": str(outside)}).status_code == 404


def test_document_bridge_validates_task_and_file(client, env, tmp_path):
    pytest.importorskip("Quartz")
    from unittest.mock import Mock
    from workbench.desktop.bridge import Bridge

    task_id, _ = _complete(client, "已完成。")
    root = env.projects_root / "alpha"
    file = root / "交付.docx"
    bridge = Bridge()
    bridge._review = Mock()
    bridge._review.place_document.return_value = {"ok": True}
    rect = [0, 0, 640, 480]
    for invalid in (tmp_path / "outside.doc", root / "文件.zip", file):
        invalid.write_bytes(b"" if invalid == file else b"sample")
        assert not bridge.place_review_document("doc", task_id, str(invalid), rect)["ok"]
    file.write_bytes(b"sample")
    assert bridge.place_review_document("doc", task_id, file.name, rect)["ok"]
    bridge._review.place_document.assert_called_once_with("doc", file, rect)


def test_review_recognizes_claude_write_and_sandbox_link(client, env):
    path = env.projects_root / "alpha" / "工程 说明.md"
    path.write_text("# 工程说明")
    for reply in ("已完成。", f"[工程文档](<sandbox:{path.as_posix().replace(' ', '%20')}>)"):
        task_id, run_id = _complete(client, reply)
        if reply == "已完成。":
            runlog.append(run_id, {"type": "assistant", "message": {"content": [
                {"type": "tool_use", "name": "Write", "id": "call-1", "input": {"file_path": str(path)}},
            ]}})
            runlog.append(run_id, {"type": "user", "message": {"content": [
                {"type": "tool_result", "tool_use_id": "call-1"},
            ]}})
        artifacts = client.get(f"/api/tasks/{task_id}/review").json()["artifacts"]
        assert [(item["kind"], item["target"]) for item in artifacts] == [("text", str(path))]


def test_review_detects_site_or_dev_server_from_the_tool_result(client):
    task_id, run_id = _complete(client, "已发布。")
    runlog.append(run_id, {"type": "item.completed", "item": {"type": "mcp_tool_call", "status": "completed",
                                                           "tool": "sites.get_deployment_status", "result": {
        "structuredContent": {"url": "https://example.com/deliverable", "expected_url": "https://example.com/ignored"},
    }}})
    runlog.append(run_id, {"type": "item.completed", "item": {"type": "command_execution", "exit_code": 0,
                                                           "aggregated_output": "  ➜  Local: http://localhost:5173/"}})
    artifacts = client.get(f"/api/tasks/{task_id}/review").json()["artifacts"]
    assert [item["target"] for item in artifacts] == ["http://localhost:5173/", "https://example.com/deliverable"]


def test_local_html_preview_loads_assets_and_keeps_files_inside_its_directory(tmp_path):
    dist = tmp_path / "dist"
    dist.mkdir()
    entry = dist / "index.html"
    entry.write_text('<script type="module" src="/main.js"></script>')
    (dist / "main.js").write_text("document.title = 'Welcome';")
    outside = tmp_path / "outside.html"
    outside.touch()
    (dist / "outside.html").symlink_to(outside)
    (dist / ".env").touch()
    site = LocalReviewSite(entry)
    try:
        with pytest.raises(HTTPError) as missing_cookie:
            urlopen(site.origin + "/index.html", timeout=3)
        assert missing_cookie.value.code == 404
        browser = build_opener(HTTPCookieProcessor(CookieJar()))
        with browser.open(site.url, timeout=3) as page:
            assert page.url == site.origin + "/index.html"
            assert b"/main.js" in page.read()
        with browser.open(site.origin + "/main.js", timeout=3) as asset:
            assert asset.headers.get_content_type() == "text/javascript"
        for path in ("/outside.html", "/.env", "/%2e%2e/outside.html"):
            with pytest.raises(HTTPError) as denied:
                browser.open(site.origin + path, timeout=3)
            assert denied.value.code == 404
    finally:
        site.close()


def test_preview_url_validation():
    for value in ["javascript:alert(1)", "file:///etc/hosts", "http://name:pass@localhost:8000",
                  "http://localhost:65536", "http://example.com\\@localhost:4000"]:
        with pytest.raises(BadRequest):
            review.web_url(value)


def test_only_project_app_can_open(client, env, tmp_path):
    project = env.projects_root / "alpha"
    bundle = project / "dist" / "Demo.app"
    (bundle / "Contents").mkdir(parents=True)
    (bundle / "Contents" / "Info.plist").touch()
    task_id, _ = _complete(client, "")
    assert tasks.resolve_file(task_id, "dist/Demo.app", application=True) == bundle
    external = tmp_path / "External.app"
    (external / "Contents").mkdir(parents=True)
    (external / "Contents" / "Info.plist").touch()
    (project / "Outside.app").symlink_to(external)
    with pytest.raises(NotFound):
        tasks.resolve_file(task_id, "Outside.app", application=True)
    with pytest.raises(NotFound):
        tasks.resolve_file(task_id, "dist/Demo.app")


def test_review_discovers_app_web_entry_without_leaving_bundle(client, env):
    project = env.projects_root / "alpha"
    bundles = {}
    for name in ("Interactive", "Native", "Linked"):
        bundle = project / f"{name}.app"
        (bundle / "Contents" / "Resources").mkdir(parents=True)
        (bundle / "Contents" / "Info.plist").touch()
        bundles[name] = bundle
    preview = "Contents/Resources/index.html"
    entry = bundles["Interactive"] / preview
    entry.write_text('<button id="start">开始</button>')
    (bundles["Linked"] / preview).symlink_to(entry)
    task_id, run_id = _complete(client, "\n".join(f"[打开 {name}]({name}.app)" for name in bundles))
    url = f"/api/tasks/{task_id}/review"
    artifacts = client.get(url).json()["artifacts"]
    assert {item["target"]: item.get("app_preview") for item in artifacts} == {
        str(bundle): preview if name == "Interactive" else None for name, bundle in bundles.items()
    }
    assert client.get(f"/api/runs/{run_id}/events", params={"artifacts": True}).json()["outputs"]["artifacts"] == artifacts
    assert [run["id"] for run in RunRepo.of_task(task_id)] == [run_id]


@pytest.mark.parametrize("scope,location", [("whole", ""), ("part", "配送说明 · #delivery-note")])
def test_review_feedback_resumes_original_session(client, tmp_path, monkeypatch, scope, location):
    fake = tmp_path / "claude"
    fake.write_text(
        "#!/bin/sh\n"
        "printf '%s\\n' \"$@\" > \"$(dirname \"$0\")/cli-arguments\"\n"
        """echo '{"type":"result","result":"已修改","is_error":false}'\n"""
    )
    fake.chmod(0o755)
    monkeypatch.setenv("CLAUDE_BIN", str(fake))
    find_bin.cache_clear()
    task_id, run_id = _complete(client, "已完成")
    url = f"/api/tasks/{task_id}/review/feedback"
    body = {"run_id": run_id, "scope": scope, "note": "展示运费", "location": location,
            "page": "http://localhost:3000/shop", "target": "http://localhost:3000/"}
    if scope == "part":
        assert client.post(url, json={**body, "location": ""}).status_code == 400
    assert client.post(url, json={**body, "run_id": run_id + 1}).status_code == 409
    response = client.post(url, json=body)
    assert response.status_code == 200
    sent = response.json()["run_id"]
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline and not RunRepo.get(sent)["ended_at"]:
        time.sleep(.02)
    run = RunRepo.get(sent)
    assert run["status"] == "success"
    args = (tmp_path / "cli-arguments").read_text()
    assert "--resume\noriginal-session" in args
    assert args.startswith("-p\n" + run["prompt"] + "\n--output-format\n")
    assert "--append-system-prompt" not in args
    assert "展示运费" in args and "http://localhost:3000/shop" in args
    if location:
        assert "成果：http://localhost:3000/shop\n「配送说明」：展示运费" in run["prompt"]
    assert client.post(url, json=body).status_code == 409
    find_bin.cache_clear()


def test_batch_feedback_maps_screenshots_and_queues_only_one_round(client, monkeypatch):
    calls = []

    async def start(runner, task_id, message, images, *, include_initial_attachments):
        assert not include_initial_attachments
        calls.append((task_id, message, images, TaskRepo.get(task_id)["session_id"]))
        return RunRepo.enqueue(task_id, message, images)

    monkeypatch.setattr(Runner, "start", start)
    task_id, run_id = _complete(client, "页面已完成")
    url = f"/api/tasks/{task_id}/review/feedback"
    images = [client.post("/api/uploads?name=annotation.png", content=bytes([i])).json()["path"] for i in (1, 2)]
    comments = [
        {"scope": "whole", "note": "统一页面的留白"},
        {"scope": "part", "number": 1, "note": "放大购买按钮", "location": "按钮 · #buy", "image": images[0]},
        {"scope": "part", "number": 3, "note": "运费移到标题旁边", "location": "运费 · #shipping", "image": images[1]},
    ]
    assert client.post(url, json={"run_id": run_id, "comments": [*comments[:2], {**comments[2], "note": ""}]}).status_code == 400
    assert calls == []
    response = client.post(url, json={"run_id": run_id, "comments": comments})
    assert response.status_code == 200
    assert len(calls) == 1
    sent_task, message, attachments, session = calls[0]
    assert (sent_task, attachments, session) == (task_id, images, "original-session")
    assert message == ("接着改刚交付的成果。下列为「位置：改法」。\n整体：统一页面的留白\n"
                       "「按钮」（图1）：放大购买按钮\n「运费」（图2）：运费移到标题旁边")
    assert len(RunRepo.of_task(task_id)) == 2


def test_consecutive_feedback_identifies_file_and_visible_label(client, env):
    task_id, _ = _complete(client, "完成欢迎页。")
    root = env.projects_root / "alpha"
    TaskRepo.update(task_id, workdir=str(root))
    run_id = RunRepo.enqueue(task_id, "改 welcome-page/dist/index.html #start（现状图）\n放大", [])
    RunRepo.finish(run_id, "success", 0, 0, "已调整。", task_status="review")
    for file in ("welcome-page/dist/index.html", "other/index.html"):
        comment = ReviewCommentIn(scope="part", note="改成圆形的按钮", target=str(root / file), page="index.html",
                                  selector="#start", location="开始探索", image="saved.png").model_dump()
        message, images = review.feedback_message(task_id, run_id, [comment])
        assert message == (f"接着改刚交付的成果。下列为「位置：改法」。\n成果：{file}\n"
                           "「开始探索」（图1）：改成圆形的按钮")
        assert images == ["saved.png"]


def test_feedback_decodes_only_page_and_keeps_different_artifacts_distinct(client, env):
    task_id, run_id = _complete(client, "已交付。")
    root = env.projects_root / "alpha"
    TaskRepo.update(task_id, workdir=str(root))
    name = "00 从这里开始.html"
    selector = "main > p:nth-child(4)"
    page = "http://127.0.0.1:57605/" + quote("详情页")
    comments = [
        ReviewCommentIn(scope="part", target=str(root / name), page=quote(name), selector=selector,
                        location="预览和标注 · " + selector, image="title.png", note="加粗").model_dump(),
        ReviewCommentIn(scope="part", target=page, page=page, selector="#add", location="增加一次",
                        image="add.png", note="改为绿色").model_dump(),
        ReviewCommentIn(target=str(root / "进度%20表.docx"), note="保留 100%").model_dump(),
    ]
    message, images = review.feedback_message(task_id, run_id, comments)
    assert message == ("接着改刚交付的成果。下列为「位置：改法」。\n00 从这里开始.html 「预览和标注」（图1）：加粗\n"
                       "http://127.0.0.1:57605/详情页 「增加一次」（图2）：改为绿色\n进度%20表.docx 整体：保留 100%")
    assert images == ["title.png", "add.png"]


def test_batch_feedback_shares_page_and_preserves_each_note(client):
    task_id, run_id = _complete(client, "已发布。")
    page = "https://example.com/shop"
    long_selector = "html > body > main:nth-child(3) > section:nth-child(2) > a:nth-child(4)"
    comments = [
        ReviewCommentIn(scope="part", page=page, target="https://example.com", selector="#buy", note="放大\n2. 保留原色").model_dump(),
        ReviewCommentIn(scope="part", page=page, target="https://example.com", number=2, selector=long_selector,
                        note="移到标题下方", image="attached.png").model_dump(),
    ]
    message, images = review.feedback_message(task_id, run_id, comments)
    assert message == ("接着改刚交付的成果。下列为「位置：改法」。\n成果：https://example.com/shop\n"
                       "#buy：放大\n  2. 保留原色\n第2处标注（图1）：移到标题下方")
    assert images == ["attached.png"]


@pytest.mark.parametrize("session", ["original-session", ""])
def test_frame_feedback_keeps_prompt_and_image_order_through_cli(client, env, monkeypatch, tmp_path, session):
    fake = tmp_path / "codex"
    fake.write_text(
        "#!/bin/sh\n"
        "printf '%s\\0' \"$@\" > \"$(dirname \"$0\")/arguments\"\n"
        """echo '{"type":"thread.started","thread_id":"test-thread"}'\n"""
        """echo '{"type":"turn.completed","usage":{}}'\n"""
    )
    fake.chmod(0o755)
    monkeypatch.setenv("CODEX_BIN", str(fake))
    find_bin.cache_clear()
    root = env.projects_root / "alpha"
    app = root / "原生操作验证.app"
    (app / "Contents").mkdir(parents=True)
    (app / "Contents" / "Info.plist").touch()
    reply = "[打开原生应用](原生操作验证.app)"
    task_id, run_id = _complete(client, reply)
    old, frame = [client.post("/api/uploads?name=screen.png", content=data).json()["path"]
                  for data in (b"original", b"numbered")]
    TaskRepo.update(task_id, workdir=str(root), engine="codex", session_id=session, images=json.dumps([old]))
    comments = [
        {"note": "背景变成紫色", "target": str(app)},
        {"scope": "part", "target": str(app), "annotated_frame": True, "number": 1, "image": frame, "note": "变成点击增加计数"},
        {"scope": "part", "target": str(app), "annotated_frame": True, "number": 2, "image": frame, "note": "方框变成圆的"},
    ]
    response = client.post(f"/api/tasks/{task_id}/review/feedback", json={"run_id": run_id, "comments": comments})
    assert response.status_code == 200
    sent = response.json()["run_id"]
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline and not RunRepo.get(sent)["ended_at"]:
        time.sleep(.02)
    find_bin.cache_clear()
    run = RunRepo.get(sent)
    assert run["status"] == "success"
    args = (tmp_path / "arguments").read_text().rstrip("\0").split("\0")
    assert [args[i+1] for i, opt in enumerate(args) if opt == "-i"] == [frame]
    assert TaskRepo.images(run) == [frame]
    expected = ("接着改刚交付的成果，附图标出这次要改的位置。下列为「位置：改法」。\n"
                "整体：背景变成紫色\n图1的1号框：变成点击增加计数\n图1的2号框：方框变成圆的")
    assert run["prompt"] == expected
    if session:
        assert "resume" in args and session in args and args[-1] == expected
    else:
        assert "resume" not in args and reply in args[-1]
        assert args[-1].endswith("用户的新消息：\n" + expected)


def test_frame_feedback_deduplicates_images_and_keeps_visible_box_numbers(client, env):
    task_id, run_id = _complete(client, "应用已构建。")
    root = env.projects_root / "alpha"
    TaskRepo.update(task_id, workdir=str(root))
    target = str(root / "Demo.app")
    comments = [
        ReviewCommentIn(scope="part", target=target, annotated_frame=True, number=1, image="first.png", note="放大按钮").model_dump(),
        ReviewCommentIn(scope="part", target=target, annotated_frame=True, number=3, image="first.png", note="加深边框").model_dump(),
        ReviewCommentIn(scope="part", target=target, annotated_frame=True, number=4, image="next.png", note="加宽输入框").model_dump(),
    ]
    message, images = review.feedback_message(task_id, run_id, comments)
    assert message == (
        "接着改刚交付的成果，附图标出这次要改的位置。下列为「位置：改法」。\n"
        "图1的1号框：放大按钮\n图1的3号框：加深边框\n图2的4号框：加宽输入框"
    )
    assert images == ["first.png", "next.png"]
    single, images = review.feedback_message(task_id, run_id, [comments[1]])
    assert (single, images) == (
        "接着改刚交付的成果，附图标出这次要改的位置。下列为「位置：改法」。\n图1的3号框：加深边框",
        ["first.png"],
    )
    with pytest.raises(BadRequest, match="局部标注缺少画面或框选编号"):
        review.feedback_message(task_id, run_id, [{**comments[0], "image": ""}])


@pytest.mark.parametrize("target", ["原生操作验证.app", "00 从这里开始.html", "https://example.com/shop"])
def test_frame_feedback_formats_overall_and_numbered_notes_consistently(client, target):
    task_id, run_id = _complete(client, "成果已完成。")
    comments = [
        ReviewCommentIn(target=target, note="背景变成紫色").model_dump(),
        ReviewCommentIn(scope="part", target=target, annotated_frame=True, number=1,
                        image="window.png", note="变成点击增加计数").model_dump(),
        ReviewCommentIn(scope="part", target=target, annotated_frame=True, number=2,
                        image="window.png", note="方框变成圆的").model_dump(),
    ]
    assert review.feedback_message(task_id, run_id, comments) == (
        "接着改刚交付的成果，附图标出这次要改的位置。下列为「位置：改法」。\n"
        "整体：背景变成紫色\n图1的1号框：变成点击增加计数\n图1的2号框：方框变成圆的",
        ["window.png"],
    )
    comments[0]["image"] = "window.png"
    message, images = review.feedback_message(task_id, run_id, comments, ["window.png"])
    assert images == ["window.png"]
    assert "整体：背景变成紫色" in message


@pytest.mark.parametrize("reply,session,omit_target", [
    ("[打开应用](dist/Demo.app)", "original-session", True),
    ("[打开新版](dist/Demo.app) [打开旧版](backup/Demo.app)", "original-session", True),
    ("[打开新版](dist/Demo.app) [打开旧版](backup/Demo.app)", "", False),
    ("[打开旧版](backup/Demo.app)", "", False),
    ("[打开应用](dist/Demo.app)", "", True),
    ("长" * 4000 + "[打开应用](dist/Demo.app)", "", False),
])
def test_frame_feedback_uses_original_context_and_adds_target_when_handoff_needs_it(client, env, reply, session, omit_target):
    root = env.projects_root / "alpha"
    target = root / "dist" / "Demo.app"
    for app in (target, root / "backup" / "Demo.app"):
        (app / "Contents").mkdir(parents=True)
        (app / "Contents" / "Info.plist").touch()
    task_id, run_id = _complete(client, reply)
    TaskRepo.update(task_id, workdir=str(root), session_id=session)
    comments = [
        ReviewCommentIn(target=str(target), note="背景变成紫色").model_dump(),
        ReviewCommentIn(scope="part", target=str(target), annotated_frame=True, number=1,
                        image="before.png", note="变成点击增加计数").model_dump(),
        ReviewCommentIn(scope="part", target=str(target), annotated_frame=True, number=3,
                        image="after.png", note="方框变成圆的").model_dump(),
    ]
    message, images = review.feedback_message(task_id, run_id, comments)
    if omit_target:
        assert message == ("接着改刚交付的成果，附图标出这次要改的位置。下列为「位置：改法」。\n整体：背景变成紫色\n"
                           "图1的1号框：变成点击增加计数\n图2的3号框：方框变成圆的")
    else:
        assert message == ("接着改刚交付的成果，附图标出这次要改的位置。下列为「位置：改法」。\n成果：dist/Demo.app\n"
                           "整体：背景变成紫色\n图1的1号框：变成点击增加计数\n图2的3号框：方框变成圆的")
    assert images == ["before.png", "after.png"]


@pytest.mark.parametrize("prior", [
    "修改原成果 Demo.app\n整体｜改：提高对比度",
    "接着改刚交付的成果，附图标出这次要改的位置。下列为「位置：改法」。\n成果：Demo.app\n图1的1号框：提高对比度",
])
def test_frame_feedback_reuses_an_explicit_target_from_the_previous_request(client, prior):
    task_id, _ = _complete(client, "上一版已完成。")
    TaskRepo.update(task_id, session_id="")
    run_id = RunRepo.enqueue(task_id, prior, [])
    RunRepo.finish(run_id, "success", 0, 0, "已调整。", task_status="review")
    comment = ReviewCommentIn(scope="part", target="Demo.app", annotated_frame=True, number=1,
                              image="marked.png", note="再亮一点").model_dump()
    message, _ = review.feedback_message(task_id, run_id, [comment])
    assert message == "接着改刚交付的成果，附图标出这次要改的位置。下列为「位置：改法」。\n图1的1号框：再亮一点"
