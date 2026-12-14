"""原生应用直接接收系统输入，工作台只在用户标注时截取目标窗口。"""
from __future__ import annotations

import json
import os
from pathlib import Path
from threading import Event
from time import monotonic, sleep

import AppKit as AK
import Quartz
from Foundation import NSURL

from workbench.desktop.review_preview import on_main

_PANEL_MIN_WIDTH, _PANEL_MIN_HEIGHT = 264, 408
_TOOLBAR_WIDTH, _TOOLBAR_HEIGHT = 248, 126


def _front_window(pid: int):
    """按前后顺序取应用自己的窗口，跳过阴影、工具提示和标题栏小浮层。"""
    windows = Quartz.CGWindowListCopyWindowInfo(
        Quartz.kCGWindowListOptionOnScreenOnly | Quartz.kCGWindowListExcludeDesktopElements, 0)
    for window in windows or ():
        if window["kCGWindowOwnerPID"] != pid or window["kCGWindowLayer"] != 0:
            continue
        bounds = window["kCGWindowBounds"]
        if bounds["Width"] >= 90 and bounds["Height"] >= 48 and window.get("kCGWindowAlpha", 1) > 0:
            return window
    return None


def _panel_frame(screen, target):
    """优先贴在右边，也可用左侧空位。大窗口旁的面板可拖动。"""
    left, bottom = screen.origin
    right, top = left + screen.size.width, bottom + screen.size.height
    gap = 12
    space_left = target.origin.x - left
    space_right = right - AK.NSMaxX(target)
    on_right = space_right >= 360 + gap * 2 or space_right >= space_left
    available = (space_right if on_right else space_left) - gap * 2
    width = min(360, max(_PANEL_MIN_WIDTH, available))
    height = min(screen.size.height - 2 * gap, 560, max(_PANEL_MIN_HEIGHT, target.size.height))

    # 优先并排。横向放不下时先尝试窗口下方或上方，避免挡住应用的操作区。
    def fit(w, h):
        x = AK.NSMaxX(target) + gap if on_right else target.origin.x - w - gap
        x = max(left + gap, min(x, right - gap - w))
        y = max(bottom + gap, min(AK.NSMaxY(target), top - gap) - h)
        if available < w:
            if target.origin.y - bottom >= h + 2 * gap:
                y = target.origin.y - gap - h
            elif top - AK.NSMaxY(target) >= h + 2 * gap:
                y = AK.NSMaxY(target) + gap
        return AK.NSMakeRect(x, y, w, h)

    panel = fit(width, height)
    toolbar = fit(_TOOLBAR_WIDTH, _TOOLBAR_HEIGHT) if AK.NSIntersectsRect(panel, target) else None
    return panel, toolbar


def _placement(bounds):
    # Quartz 以主屏左上角为原点，AppKit 以主屏左下角为原点。
    screens = AK.NSScreen.screens()
    target = AK.NSMakeRect(bounds["X"], screens[0].frame().size.height - bounds["Y"] - bounds["Height"],
                           bounds["Width"], bounds["Height"])

    def overlap(screen):
        size = AK.NSIntersectionRect(screen.frame(), target).size
        return size.width * size.height

    screen = max(screens, key=overlap)
    return _panel_frame(screen.visibleFrame(), target)


class _TrialCapturePanel(AK.NSPanel):
    """只覆盖网页里的框选按钮。普通窗口收到鼠标按下时，游戏就可能已经暂停。"""

    def canBecomeKeyWindow(self):
        return False

    def capture_(self, sender):
        host = self.parentWindow()
        if host is not None:
            event = json.dumps({"type": "trialCapture", "key": self.trial_key})
            host.contentView().evaluateJavaScript_completionHandler_(f"window.wb?.reviewEvent({event})", None)


def _capture_panel(key, frame):
    panel = _TrialCapturePanel.alloc().initWithContentRect_styleMask_backing_defer_(
        frame, AK.NSWindowStyleMaskBorderless | AK.NSWindowStyleMaskNonactivatingPanel,
        AK.NSBackingStoreBuffered, False)
    panel.trial_key = key
    panel.setReleasedWhenClosed_(False)
    panel.setHidesOnDeactivate_(False)
    panel.setBecomesKeyOnlyIfNeeded_(True)
    panel.setHasShadow_(False)
    panel.setOpaque_(False)
    # 完全透明的像素会穿透点击，保留极低的不透明度，外观仍由网页绘制。
    panel.setBackgroundColor_(AK.NSColor.colorWithWhite_alpha_(0, 0.01))
    button = AK.NSButton.buttonWithTitle_target_action_("", panel, "capture:")
    # 在鼠标按下时就请求截取游戏窗口，避免等待抬起时画面已改变。
    button.sendActionOn_(AK.NSEventMaskLeftMouseDown)
    button.setTransparent_(True)
    button.setAccessibilityElement_(False)
    panel.setContentView_(button)
    return panel


class ReviewTrial:
    def __init__(self, window):
        self.window = window
        self.key = None
        self.app = None
        self.normal_level = None
        self.observer = None
        self.expanded = None
        self.capture_panel = None

    def start(self, key: str, path: Path) -> dict:
        """在桥接线程等待应用启动，AppKit 主线程始终可响应输入。"""
        ready = Event()
        opened = []

        def launched(app, error):
            if app is not None and error is None:
                opened.append(app)
            ready.set()

        def launch():
            if self.normal_level is not None:
                return {"ok": False, "error": "已在试用应用"}
            self.key = key
            workspace = AK.NSWorkspace.sharedWorkspace()
            url = NSURL.fileURLWithPath_(str(path))
            # 继续试用时复用已有窗口，避免再次打开文稿或创建空白窗口。
            for app in workspace.runningApplications():
                if app.bundleURL() == url and _front_window(app.processIdentifier()):
                    launched(app, None)
                    return
            config = AK.NSWorkspaceOpenConfiguration.configuration()
            workspace.openApplicationAtURL_configuration_completionHandler_(url, config, launched)

        result = on_main(launch)
        if not result["ok"]:
            return result
        if not ready.wait(15) or not opened:
            return {"ok": False, "error": "应用未能启动，请检查系统的打开提示"}
        app = opened[0]
        if not app.bundleURL() or Path(app.bundleURL().path()).resolve() != path or app.processIdentifier() == os.getpid():
            return {"ok": False, "error": "无法确认试用应用，请手动选取窗口"}
        deadline = monotonic() + 5
        while self.key == key and not app.isTerminated():
            window = _front_window(app.processIdentifier())
            if window:
                return on_main(lambda: self._dock(key, app, window["kCGWindowBounds"]))
            if monotonic() >= deadline:
                break
            sleep(0.1)
        return {"ok": False, "error": "未找到应用窗口，可打开所需页面后手动截取"}

    def _dock(self, key, app, bounds):
        if self.key != key or app.isTerminated():
            return {"ok": False, "error": "试用已结束"}
        host = self.window.native
        # 系统偏好可能把工作台的新窗口并入标签页，必须在第一次显示前禁用。
        host.setTabbingMode_(AK.NSWindowTabbingModeDisallowed)
        panel, toolbar = _placement(bounds)
        center = AK.NSWorkspace.sharedWorkspace().notificationCenter()
        self.observer = center.addObserverForName_object_queue_usingBlock_(
            AK.NSWorkspaceDidActivateApplicationNotification, None, None, self._activation_changed)
        self.normal_level = host.level()
        self.app = app
        self._resize(panel, toolbar)
        return {"ok": True, "compact": toolbar is not None}

    def show(self, key: str) -> dict:
        def present():
            if self.key != key or not self.app or self.app.isTerminated():
                return {"ok": False, "error": "试用已结束"}
            self.window.native.orderFrontRegardless()
            self.app.activateWithOptions_(AK.NSApplicationActivateIgnoringOtherApps)
            self._activation_changed(None)

        return on_main(present)

    def _resize(self, frame, toolbar=None):
        host = self.window.native
        if toolbar is not None:
            self.expanded = frame.size, frame.origin.x - toolbar.origin.x
            frame = toolbar
            host.setMinSize_(toolbar.size)
        else:
            self.expanded = None
            host.setMinSize_(AK.NSMakeSize(_PANEL_MIN_WIDTH, _PANEL_MIN_HEIGHT))
        host.setFrame_display_(frame, True)

    def compact(self, key: str, compact: bool) -> dict:
        def resize():
            if self.key != key or self.normal_level is None:
                return {"ok": False, "error": "试用已结束"}
            if compact == (self.expanded is not None):
                return
            host = self.window.native
            frame = host.frame()
            if compact:
                toolbar = AK.NSMakeRect(frame.origin.x, AK.NSMaxY(frame) - _TOOLBAR_HEIGHT,
                                        _TOOLBAR_WIDTH, _TOOLBAR_HEIGHT)
                self._resize(frame, toolbar)
            else:
                screen = host.screen().visibleFrame()
                (width, height), dx = self.expanded
                x = max(screen.origin.x, min(frame.origin.x + dx, AK.NSMaxX(screen) - width))
                y = max(screen.origin.y, AK.NSMaxY(frame) - height)
                self._resize(AK.NSMakeRect(x, y, width, height))

        return on_main(resize)

    def _activation_changed(self, notification):
        if self.normal_level is None:
            return
        # 只在目标应用活跃时保持意见入口可见，切到其他应用立即退回普通层级。
        # 通知到达时 isActive() 可能仍是切换前的值。
        active = (notification.userInfo()[AK.NSWorkspaceApplicationKey] == self.app
                  if notification is not None else self.app.isActive())
        host = self.window.native
        host.setLevel_(AK.NSFloatingWindowLevel if active else self.normal_level)
        if self.capture_panel:
            self.capture_panel.setIgnoresMouseEvents_(not active)

    def place_capture(self, key: str, rect: list[float]) -> dict:
        def place():
            if self.normal_level is None or key != self.key:
                return
            host = self.window.native
            view = host.contentView()
            frame = AK.NSZeroRect
            if rect:
                left, top, width, height = rect
                y = top if view.isFlipped() else view.bounds().size.height - top - height
                frame = AK.NSIntersectionRect(view.bounds(), AK.NSMakeRect(left, y, width, height))
            if AK.NSIsEmptyRect(frame):
                self._remove_capture()
                return
            frame = host.convertRectToScreen_(view.convertRect_toView_(frame, None))
            if self.capture_panel is None:
                self.capture_panel = _capture_panel(key, frame)
                host.addChildWindow_ordered_(self.capture_panel, AK.NSWindowAbove)
                self._activation_changed(None)
            else:
                self.capture_panel.setFrame_display_(frame, True)

        return on_main(place)

    def _remove_capture(self):
        if self.capture_panel is not None:
            self.window.native.removeChildWindow_(self.capture_panel)
            self.capture_panel.close()
            self.capture_panel = None

    def window_id(self, key: str) -> int | None:
        app = self.app
        if not app or self.key != key or app.isTerminated():
            return None
        window = _front_window(app.processIdentifier())
        return int(window["kCGWindowNumber"]) if window else None

    def close(self, key: str | None = None) -> dict:
        def restore():
            if key is not None and self.key != key:
                return
            self.key = None
            if self.observer is not None:
                AK.NSWorkspace.sharedWorkspace().notificationCenter().removeObserver_(self.observer)
            self._remove_capture()
            self.normal_level = self.observer = self.expanded = self.app = None
            panel, self.window = self.window, None
            if panel is not None:
                panel.destroy()

        return on_main(restore)
