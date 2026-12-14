"""暴露给前端的原生能力（window.pywebview.api.*）。只放需要 macOS 原生界面 / 系统调用的功能，
业务数据仍然走 HTTP API。"""
from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
from typing import Optional

import Quartz
import webview

from workbench.core.attachments import file_name
from workbench.core.errors import WorkbenchError
from workbench.core.settings import get_settings
from workbench.desktop.review_preview import ReviewPreview, on_main
from workbench.desktop.review_trial import ReviewTrial
from workbench.services import review, tasks, uploads


class _TrialPanelAPI:
    """试用窗口仅负责展示和编辑，截图原件、标注和提交仍由主窗口持有。"""

    def __init__(self, bridge, key):
        self._bridge = bridge
        self._key = key
        self._ready = Event()

    def panel_ready(self):
        self._ready.set()

    def place_trial_capture(self, key, rect):
        return self._bridge.place_trial_capture(key, rect)

    def compact_review_trial(self, key, compact):
        return self._bridge.compact_review_trial(key, compact)

    def capture_review_screen(self, key="", changes=None):
        if self._bridge._trial.key != self._key or (key and key != self._key):
            return {"ok": False, "error": "试用已结束"}
        if changes is not None and not self._bridge.screen_capture_allowed():
            # 系统可能在授权时立即退出工作台。先等主窗口提交草稿，再让截图工具触发授权。
            done = Event()
            saved = False

            def completed(value):
                nonlocal saved
                saved = value is True
                done.set()

            event = json.dumps({"type": "trialRestart", "key": self._key, "changes": changes})
            self._bridge._window.evaluate_js(f"window.wb.reviewEvent({event})", callback=completed)
            if not done.wait(8) or not saved:
                return {"ok": False, "error": "重启前未能保存修改意见，请返回预览后重试"}
            if self._bridge._trial.key != self._key:
                return {"ok": False, "error": "试用已结束"}
        return self._bridge.capture_review_screen(key)

    def finish_trial(self, changes: dict):
        def notify():
            if self._bridge._trial.key != self._key:
                return
            event = json.dumps({"type": "trialEnd", "key": self._key, "changes": changes})
            self._bridge._window.native.contentView().evaluateJavaScript_completionHandler_(
                f"window.wb?.reviewEvent({event})", None)

        return on_main(notify)


class Bridge:
    def __init__(self):
        self._window: Optional[webview.Window] = None
        self._review: Optional[ReviewPreview] = None
        self._browser: Optional[ReviewPreview] = None
        self._trial: Optional[ReviewTrial] = None

    def _attach(self, window: webview.Window, address: str) -> None:
        self._window = window
        self._review = ReviewPreview(window, address)
        self._browser = ReviewPreview(window, address, browser=True)
        self._address = address
        self._trial = ReviewTrial(None)

    def _close_previews(self) -> None:
        if self._trial:
            self._trial.close()
        if self._review:
            self._review.close()
        if self._browser:
            self._browser.close()

    def place_review_web(self, key: str, url: str, rect: list[float]) -> dict:
        return self._review.place(key, url, rect)

    def place_review_html(self, key: str, task_id: int, path: str, rect: list[float]) -> dict:
        return self._place_html(self._review, key, task_id, path, rect)

    def place_review_document(self, key: str, task_id: int, path: str, rect: list[float]) -> dict:
        try:
            file = tasks.resolve_file(task_id, path)
            if review.artifact(str(file))["kind"] != "document":
                return {"ok": False, "error": "请选择支持预览的文档"}
            if not file.stat().st_size:
                return {"ok": False, "error": "文档内容为空"}
        except WorkbenchError as e:
            return {"ok": False, "error": e.message}
        except OSError:
            return {"ok": False, "error": "无法读取文档，请检查文件是否可用"}
        return self._review.place_document(key, file, rect)

    def place_review_app(self, key: str, task_id: int, path: str, rect: list[float]) -> dict:
        try:
            app = tasks.resolve_file(task_id, path, application=True)
        except WorkbenchError as e:
            return {"ok": False, "error": e.message}
        entry = review.app_web_entry(app)
        if entry is None:
            return {"ok": False, "error": "找不到应用内嵌页面"}
        return self._review.place(key, "", rect, local_path=entry, interactive_app=True)

    def _place_html(self, view: ReviewPreview, key: str, task_id: int, path: str, rect: list[float], *, visible: bool = True) -> dict:
        try:
            file = tasks.resolve_file(task_id, path)
        except WorkbenchError as e:
            return {"ok": False, "error": e.message}
        if file.suffix.lower() not in {".html", ".htm"}:
            return {"ok": False, "error": "请选择 HTML 成果"}
        return view.place(key, "", rect, local_path=file, visible=visible)

    def place_browser(self, key: str, task_id: int, url: str, path: str, rect: list[float], visible: bool) -> dict:
        if path:
            return self._place_html(self._browser, key, task_id, path, rect, visible=visible)
        return self._browser.place(key, url, rect, visible=visible)

    def navigate_browser(self, key: str, action: str) -> dict:
        return self._browser.navigate(key, action)

    def show_browser(self, key: str, visible: bool) -> dict:
        return self._browser.show(key, visible)

    def close_browser(self, key: str) -> dict:
        return self._browser.close(key)

    def review_web_mode(self, key: str, enabled: bool) -> dict:
        return self._review.mode(key, enabled)

    def reload_review_web(self, key: str) -> dict:
        return self._review.reload(key)

    def zoom_preview(self, key: str, scale: float, browser: bool) -> dict:
        return (self._browser if browser else self._review).zoom(key, scale)

    def capture_review_web(self, key: str, page: str = "") -> dict:
        return self._review.capture(key, page)

    def close_review_web(self, key: str) -> dict:
        return self._review.close(key)

    def open_review_app(self, task_id: int, path: str) -> dict:
        try:
            app = tasks.resolve_file(task_id, path, application=True)
        except WorkbenchError as e:
            return {"ok": False, "error": e.message}
        if subprocess.run(["open", str(app)], check=False, capture_output=True).returncode:
            return {"ok": False, "error": "无法打开这个应用"}
        return {"ok": True}

    def start_review_trial(self, key: str, task_id: int, path: str, context: dict) -> dict:
        try:
            app = tasks.resolve_file(task_id, path, application=True)
        except WorkbenchError as e:
            return {"ok": False, "error": e.message}

        if self._trial.window is not None:
            return {"ok": False, "error": "请先返回当前试用的预览"}
        api = _TrialPanelAPI(self, key)
        panel = webview.create_window("修改意见 · " + app.name, self._address + "/?trial-panel",
                                      js_api=api, hidden=True, text_select=True,
                                      width=360, height=560, min_size=(248, 126))
        trial = self._trial = ReviewTrial(panel)

        def closing():
            # 红色关闭键与返回按钮都先取回已输入的意见，不触发主窗口的退出流程。
            if trial.window is panel and trial.key == key:
                panel.native.contentView().evaluateJavaScript_completionHandler_("window.wb?.closePanel()", None)
                return False
            return True

        panel.events.closing += closing
        initialized = False
        try:
            # WebKit 加载完成时，Vue 可能还未挂载面板，等面板自身确认就绪。
            if not api._ready.wait(10) or trial.window is None:
                return {"ok": False, "error": "修改面板加载超时，请重新试用"}
            result = trial.start(key, app)
            if not result["ok"]:
                return result
            state = json.dumps({**context, "trial": key, "compact": result["compact"]})
            if not panel.evaluate_js(f"window.wb.openPanel({state})"):
                return {"ok": False, "error": "修改面板初始化失败，请重新试用"}
            shown = trial.show(key)
            initialized = shown["ok"]
            return {**result, "detached": True} if initialized else shown
        finally:
            if not initialized:
                trial.close()

    def focus_review_trial(self, key: str):
        if self._trial.key == key and self._trial.window:
            self._trial.window.show()

    def close_review_trial(self, key: str) -> dict:
        result = self._trial.close(key)
        if result["ok"] and not self._trial.window:
            self._window.show()
        return result

    def compact_review_trial(self, key: str, compact: bool) -> dict:
        return self._trial.compact(key, compact)

    def place_trial_capture(self, key: str, rect: list[float]) -> dict:
        return self._trial.place_capture(key, rect)

    def screen_capture_allowed(self) -> bool:
        return bool(Quartz.CGPreflightScreenCaptureAccess())

    def capture_review_screen(self, key: str = "") -> dict:
        """试用时只截取目标应用的窗口。手动截取由用户在系统界面选定范围。"""
        options = ["-i"]
        if key:
            window_id = self._trial.window_id(key)
            if not window_id:
                return {"ok": False, "error": "窗口已关闭或最小化，请重新试用或手动截取"}
            options = ["-o", "-l", str(window_id)]
        try:
            with TemporaryDirectory(prefix="workbench-review-") as directory:
                path = Path(directory) / "review.png"
                subprocess.run(["/usr/sbin/screencapture", "-x", *options, str(path)],
                               check=False, capture_output=True, timeout=10 if key else None)
                if not path.is_file():
                    if key:
                        return {"ok": False, "error": "无法截取应用窗口，请检查屏幕录制权限或手动截取"}
                    return {"ok": False, "cancelled": True}
                return {"ok": True, **uploads.save(path.read_bytes(), "验收截图.png", "image/png", draft=True)}
        except WorkbenchError as e:
            return {"ok": False, "error": e.message}
        except (OSError, subprocess.TimeoutExpired):
            return {"ok": False, "error": "无法截取应用，请选择已有的截图"}

    def choose_directory(self, title: str = "选择项目目录") -> Optional[str]:
        """原生「选择文件夹」对话框；取消返回 None。"""
        if not self._window:
            return None
        start = str(get_settings().projects_root or Path.home())
        res = self._window.create_file_dialog(webview.FileDialog.FOLDER, directory=start)
        return res[0] if res else None

    def choose_review_file(self, directory: str) -> str | None:
        res = self._window.create_file_dialog(webview.FileDialog.OPEN, directory=directory or "")
        return res[0] if res else None

    def open_task_file(self, task_id: int, path: str) -> dict:
        """用系统默认应用打开 AI 回复里引用的本地文件（与 /api/tasks/:id/file 相同的访问限制）。"""
        try:
            f = tasks.resolve_file(int(task_id), path)
        except WorkbenchError as e:
            return {"ok": False, "error": e.message}
        subprocess.run(["open", str(f)], check=False)
        return {"ok": True}

    def save_attachment(self, name: str) -> dict:
        """通过系统保存对话框复制工作台已经上传的附件。"""
        if not self._window:
            return {"ok": False, "error": "工作台窗口不可用"}
        try:
            source = uploads.resolve(name)
            target = self._window.create_file_dialog(webview.FileDialog.SAVE,
                                                     save_filename=file_name(source) or source.name)
            if target:
                shutil.copyfile(source, target[0])
        except WorkbenchError as e:
            return {"ok": False, "error": e.message}
        except OSError:
            return {"ok": False, "error": "保存附件失败"}
        return {"ok": True}

    def reveal(self, path: str) -> dict:
        """在访达中显示目录（仅限数据目录和项目目录内）。"""
        p = Path(path).expanduser().resolve()
        roots = [get_settings().paths.data] + ([get_settings().projects_root] if get_settings().projects_root else [])
        if not p.exists() or not any(p == r or p.is_relative_to(r) for r in roots):
            return {"ok": False, "error": "路径不存在或不允许打开"}
        subprocess.run(["open", "-R", str(p)] if p.is_file() else ["open", str(p)], check=False)
        return {"ok": True}
