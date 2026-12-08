"""用不抢焦点的 macOS 浮窗提醒后台任务的审批和执行结果。"""
from __future__ import annotations

import re
from dataclasses import dataclass
from functools import cached_property

import AppKit as AK
from Foundation import NSAttributedString, NSMakePoint, NSMakeRect, NSNotificationCenter, NSPointInRect
from PyObjCTools.AppHelper import callAfter
from Quartz import CGColorCreateSRGB

from workbench.core.settings import Settings
from workbench.services import tasks

SCALE = 0.92
BASE_WIDTH, BASE_HEIGHT = 392, 210
WIDTH, HEIGHT = BASE_WIDTH * SCALE, BASE_HEIGHT * SCALE
RESULT_TITLE_LEFT, RESULT_TITLE_TRAILING = 60, 32
RESULT_TITLE_SIZE, RESULT_LINE_HEIGHT = 17, 24
MARGIN, GAP = 16, 10
ACTIONS = ("open", "accept", "decline", "dismiss")
HEADINGS = {"approval": "需要审批", "review": "待验收", "failed": "任务失败"}
RESULT_HEADING_COLORS = {"review": (0x8E500A, 0xFFCF93), "failed": (0xA72949, 0xFFA9B9)}
PREFERENCE_LABELS = {"approval": "待审批", "review": "待验收", "failed": "失败"}
SUMMARY = {"command": "执行命令", "file": "修改文件", "tool": "调用工具"}
SENSITIVE = re.compile(
    r"authorization|\bbearer\b|private key|\bsshpass\b|\badd-(?:generic|internet)-password\b"
    r"|(?:token|api[_-]?key|access[_-]?key|password|passwd|secret)[\w-]*[\s\"']*[:=]"
    r"|--[\w-]*(?:token|key|password|passwd|secret|auth|user)\b"
    r"|\b(?:curl|wget|docker|redis-cli)\b.*\s-[uap]\s*\S"
    r"|\b\w+://[^\s/@]+:[^\s/@]+@"
    r"|\b(?:sk-|gh[pousr]_|github_pat_|xox[abprs]-|AKIA|ASIA|AIza|eyJ)[\w.-]{10,}",
    re.IGNORECASE | re.DOTALL,
)


def _preview(value, fallback: str) -> str:
    if not isinstance(value, str) or SENSITIVE.search(value):
        return fallback
    lines = value.strip().splitlines()
    if not lines:
        return fallback
    return lines[0][:160] + ("…" if len(lines) > 1 or len(lines[0]) > 160 else "")


@dataclass
class TaskNotice:
    task_id: int
    title: str
    kind: str
    preview: str = ""
    panel: TaskNoticePanel | None = None

    @cached_property
    def result_lines(self) -> int:
        text = NSAttributedString.alloc().initWithString_attributes_(self.title, {
            AK.NSFontAttributeName: AK.NSFont.systemFontOfSize_(RESULT_TITLE_SIZE * SCALE),
        })
        max_width = (BASE_WIDTH - RESULT_TITLE_LEFT - RESULT_TITLE_TRAILING) * SCALE
        return 2 if text.size().width > max_width else 1


class TaskNoticeButton(AK.NSButton):
    def acceptsFirstMouse_(self, event):
        return True


class TaskNoticePanel(AK.NSPanel):
    def noticeAction_(self, sender):
        if self.on_action is not None:
            self.on_action(ACTIONS[sender.tag()])


def _rgb(value: int):
    return (value >> 16) / 255, ((value >> 8) & 255) / 255, (value & 255) / 255


def _color(rgb: int):
    return AK.NSColor.colorWithSRGBRed_green_blue_alpha_(*_rgb(rgb), 1)


def _fill(view, color, corner: float, opacity: float = 1) -> None:
    view.setWantsLayer_(True)
    layer = view.layer()
    layer.setBackgroundColor_(CGColorCreateSRGB(*_rgb(color), opacity))
    layer.setCornerRadius_(corner)


def _make_panel(notice: TaskNotice, on_action) -> TaskNoticePanel:
    heading = HEADINGS[notice.kind]
    is_approval = notice.kind == "approval"
    frame = NSMakeRect(0, 0, WIDTH, HEIGHT)
    panel = TaskNoticePanel.alloc().initWithContentRect_styleMask_backing_defer_(
        frame, AK.NSWindowStyleMaskBorderless | AK.NSWindowStyleMaskNonactivatingPanel,
        AK.NSBackingStoreBuffered, False)
    panel.on_action = on_action
    panel.setTitle_(heading)
    panel.setReleasedWhenClosed_(False)
    panel.setFloatingPanel_(True)
    panel.setBecomesKeyOnlyIfNeeded_(True)
    panel.setHidesOnDeactivate_(False)
    panel.setCanHide_(False)
    panel.setLevel_(AK.NSFloatingWindowLevel)
    panel.setCollectionBehavior_(AK.NSWindowCollectionBehaviorCanJoinAllSpaces
                                 | AK.NSWindowCollectionBehaviorFullScreenAuxiliary
                                 | AK.NSWindowCollectionBehaviorIgnoresCycle)
    panel.setOpaque_(False)
    panel.setBackgroundColor_(AK.NSColor.clearColor())
    panel.setHasShadow_(True)

    dark = panel.effectiveAppearance().bestMatchFromAppearancesWithNames_(
        [AK.NSAppearanceNameAqua, AK.NSAppearanceNameDarkAqua]) == AK.NSAppearanceNameDarkAqua
    background, fg, muted, code, border = (
        (0x29243B, 0xF8F5FF, 0xC4BBDC, 0x39324E, 0x776892) if dark else
        (0xEEEAFC, 0x211737, 0x51456C, 0xE2D9F7, 0xB9ABD8))
    view = AK.NSView.alloc().initWithFrame_(frame)
    _fill(view, background, 18 * SCALE)
    panel.setContentView_(view)

    content_left = 72
    content_width = BASE_WIDTH - content_left - 18
    button_gap = 10
    button_width = (content_width - button_gap) / 2

    def rect(x, top, width, row_height):
        return NSMakeRect(x * SCALE, (BASE_HEIGHT - top - row_height) * SCALE, width * SCALE, row_height * SCALE)

    def font(size, weight):
        return AK.NSFont.systemFontOfSize_weight_(size * SCALE, weight)

    def symbol_image(name, size, weight=AK.NSFontWeightMedium):
        image = AK.NSImage.imageWithSystemSymbolName_accessibilityDescription_(name, None)
        return image.imageWithSymbolConfiguration_(
            AK.NSImageSymbolConfiguration.configurationWithPointSize_weight_(size * SCALE, weight))

    def glyph(name, bounds, size, color):
        image_view = AK.NSImageView.alloc().initWithFrame_(bounds)
        image_view.setImage_(symbol_image(name, size))
        image_view.setContentTintColor_(_color(color))
        view.addSubview_(image_view)

    def label(text, bounds, font, color, lines=1):
        field = (AK.NSTextField.wrappingLabelWithString_(text) if lines > 1 else
                 AK.NSTextField.labelWithString_(text))
        field.setFrame_(bounds)
        field.setFont_(font)
        field.setTextColor_(_color(color))
        field.setMaximumNumberOfLines_(lines)
        field.setLineBreakMode_(AK.NSLineBreakByWordWrapping if lines > 1 else AK.NSLineBreakByTruncatingTail)
        view.addSubview_(field)

    def button(title, action, bounds, color):
        control = TaskNoticeButton.alloc().initWithFrame_(bounds)
        control.setBordered_(False)
        control.setAttributedTitle_(NSAttributedString.alloc().initWithString_attributes_(title, {
            AK.NSFontAttributeName: font(13, AK.NSFontWeightSemibold),
            AK.NSForegroundColorAttributeName: _color(color),
        }))
        control.setTag_(ACTIONS.index(action))
        control.setTarget_(panel)
        control.setAction_("noticeAction:")
        view.addSubview_(control)
        return control

    icon = AK.NSImageView.alloc().initWithFrame_(rect(18, 18, 42, 42))
    icon.setImage_(symbol_image("sparkles", 23))
    icon.setContentTintColor_(AK.NSColor.whiteColor())
    _fill(icon, 0x693AF0, 12 * SCALE)
    view.addSubview_(icon)

    if is_approval:
        label("AI 工作台", rect(content_left, 16, content_width - 38, 19), font(14, AK.NSFontWeightSemibold), muted)
        label(heading, rect(content_left, 38, content_width, 25), font(21, AK.NSFontWeightBold), fg)
        label(notice.title, rect(content_left, 66, content_width, 20), font(14, AK.NSFontWeightMedium), fg)
        preview = AK.NSView.alloc().initWithFrame_(rect(content_left, 94, content_width, 36))
        _fill(preview, code, 8 * SCALE)
        view.addSubview_(preview)
        label(notice.preview, rect(content_left + 10, 102, content_width - 20, 20),
              AK.NSFont.monospacedSystemFontOfSize_weight_(13 * SCALE, 0), fg)
    else:
        label("AI 工作台", rect(content_left, 16, content_width - 42, 18), font(13, AK.NSFontWeightMedium), muted)
        light_color, dark_color = RESULT_HEADING_COLORS[notice.kind]
        label(heading, rect(content_left, 36, content_width - 42, 27), font(21, AK.NSFontWeightSemibold),
              dark_color if dark else light_color)
        title_top, title_area_height = 79, 76
        title_area = AK.NSView.alloc().initWithFrame_(rect(18, title_top, BASE_WIDTH - 36, title_area_height))
        _fill(title_area, code, 11 * SCALE, opacity=0.75)
        view.addSubview_(title_area)
        glyph("doc.text", rect(32, 106, 18, 22), 16, muted)
        title_height = notice.result_lines * RESULT_LINE_HEIGHT
        title_y = title_top + (title_area_height - title_height) / 2
        title_width = BASE_WIDTH - RESULT_TITLE_LEFT - RESULT_TITLE_TRAILING
        label(notice.title, rect(RESULT_TITLE_LEFT, title_y, title_width, title_height),
              font(RESULT_TITLE_SIZE, AK.NSFontWeightRegular), fg, lines=notice.result_lines)
        label("点击卡片打开会话", rect(18, 172, BASE_WIDTH - 58, 22),
              font(13, AK.NSFontWeightMedium), muted)
        glyph("arrow.up.right", rect(BASE_WIDTH - 36, 173, 18, 18), 14, muted)

    link = button("", "open", rect(0, 0, BASE_WIDTH, 145 if is_approval else BASE_HEIGHT), fg)
    link.setAccessibilityLabel_("打开会话")
    close = button("", "dismiss", rect(BASE_WIDTH - 54, 14, 36, 36), muted)
    close.setImage_(symbol_image("xmark", 15, AK.NSFontWeightSemibold))
    close.setImagePosition_(AK.NSImageOnly)
    close.setImageScaling_(AK.NSImageScaleNone)
    close.setContentTintColor_(_color(muted))
    _fill(close, code, 11 * SCALE)
    close.setAccessibilityLabel_("关闭提醒")
    if not is_approval:
        return panel
    accept = button("批准", "accept", rect(content_left, 150, button_width, 40), 0xFFFFFF)
    _fill(accept, 0x6334EC, 9 * SCALE)
    decline = button("拒绝", "decline", rect(content_left + button_width + button_gap, 150, button_width, 40), fg)
    _fill(decline, background, 9 * SCALE)
    decline.layer().setBorderColor_(CGColorCreateSRGB(*_rgb(border), 1))
    decline.layer().setBorderWidth_(SCALE)
    return panel


class TaskNotifications:
    def __init__(self, open_task, decide, settings: Settings):
        self.open_task = open_task
        self.decide = decide
        self.settings = settings
        self.pending: dict[tuple[int, str | None], TaskNotice] = {}
        self.center = NSNotificationCenter.defaultCenter()
        self.observers = [self.center.addObserverForName_object_queue_usingBlock_(
            name, None, None, lambda _: callAfter(self.refresh)
        ) for name in (AK.NSApplicationDidBecomeActiveNotification, AK.NSApplicationDidResignActiveNotification,
                       AK.NSWindowDidBecomeMainNotification, AK.NSWindowDidMiniaturizeNotification,
                       AK.NSApplicationDidChangeScreenParametersNotification)]

    @staticmethod
    def in_background():
        app = AK.NSApplication.sharedApplication()
        window = app.mainWindow()
        return not app.isActive() or window is None or window.isMiniaturized() or not window.isVisible()

    def runner_update(self, task_id: int, run_id: int, event: dict) -> None:
        """从运行器接收事件，在 AppKit 主线程更新浮窗。"""
        callAfter(self.update, task_id, run_id, event.copy())

    def update(self, task_id, run_id, event):
        subtype = event["subtype"]
        key = (run_id, event.get("id"))
        disabled = self.settings.disabled_task_notifications
        if subtype == "queued":
            for pending_key, notice in list(self.pending.items()):
                if notice.task_id == task_id and pending_key[1] is None:
                    self.remove(pending_key)
        elif subtype in ("end", "approvals_closed"):
            for pending_key in list(self.pending):
                if pending_key[0] == run_id and pending_key[1] is not None:
                    self.remove(pending_key)
            status = event.get("status")
            if status in ("review", "failed") and status not in disabled and self.in_background():
                title = _preview(event.get("task_title"), f"会话 #{task_id}")
                self.pending.setdefault((run_id, None), TaskNotice(task_id, title, status))
        elif subtype == "approval_done":
            self.remove(key)
        elif subtype == "approval" and "approval" not in disabled and key[1] and key not in self.pending:
            kind = event.get("kind")
            value = event.get("tool") if kind == "tool" else event.get("command")
            title = _preview(event.get("task_title"), f"会话 #{task_id}")
            self.pending[key] = TaskNotice(task_id, title, "approval", _preview(value, SUMMARY.get(kind, "请求权限")))
        self.refresh()

    def set_disabled(self, disabled: set[str]) -> None:
        self.settings.update(disabled_task_notifications=sorted(disabled))
        for key, notice in list(self.pending.items()):
            if notice.kind in disabled:
                self.remove(key)
        self.refresh()

    def preferences(self) -> None:
        # pywebview 在后台线程执行菜单回调。
        callAfter(self._preferences)

    def _preferences(self) -> None:
        alert = AK.NSAlert.alloc().init()
        alert.setMessageText_("任务提醒")
        alert.setInformativeText_("选择工作台在后台时显示的提醒。")
        alert.addButtonWithTitle_("保存")
        alert.addButtonWithTitle_("取消")
        view = AK.NSView.alloc().initWithFrame_(NSMakeRect(0, 0, 220, 86))
        disabled = self.settings.disabled_task_notifications
        checks = {}
        for index, (kind, label) in enumerate(PREFERENCE_LABELS.items()):
            check = AK.NSButton.checkboxWithTitle_target_action_(label, None, None)
            check.setFrame_(NSMakeRect(0, 60 - index * 27, 220, 24))
            check.setState_(AK.NSControlStateValueOff if kind in disabled else AK.NSControlStateValueOn)
            view.addSubview_(check)
            checks[kind] = check
        alert.setAccessoryView_(view)
        if alert.runModal() == AK.NSAlertFirstButtonReturn:
            self.set_disabled({kind for kind, check in checks.items() if check.state() == AK.NSControlStateValueOff})

    @staticmethod
    def is_current(key, notice):
        return notice.kind == "approval" or tasks.task_status(notice.task_id) == (notice.kind, key[0])

    def refresh(self):
        if not self.pending:
            return
        if not self.in_background():
            for notice in self.pending.values():
                if notice.panel is not None:
                    notice.panel.orderOut_(None)
            return

        mouse = AK.NSEvent.mouseLocation()
        screen = next((s for s in AK.NSScreen.screens() if NSPointInRect(mouse, s.frame())), AK.NSScreen.mainScreen())
        if screen is None:
            return
        frame = screen.visibleFrame()
        x = frame.origin.x + frame.size.width - MARGIN - WIDTH
        top = frame.origin.y + frame.size.height - MARGIN
        ordered = sorted(self.pending.items(), key=lambda item: item[1].kind != "approval")
        for key, notice in ordered:
            if not self.is_current(key, notice):
                self.remove(key)
                continue
            y = top - HEIGHT
            if y < frame.origin.y + MARGIN:
                if notice.panel is not None:
                    notice.panel.orderOut_(None)
                continue
            if notice.panel is None:
                notice.panel = _make_panel(notice, lambda action, key=key: self.respond(key, action))
            notice.panel.setFrameOrigin_(NSMakePoint(x, y))
            notice.panel.orderFrontRegardless()
            top = y - GAP

    def respond(self, key, action):
        notice = self.remove(key)
        if notice is None:
            return
        if action == "open" and self.is_current(key, notice):
            self.open_task(notice.task_id)
        elif key[1] is not None and action in ("accept", "decline"):
            self.decide(notice.task_id, key[1], action, key[0])
        self.refresh()

    def remove(self, key):
        notice = self.pending.pop(key, None)
        if notice and notice.panel is not None:
            notice.panel.on_action = None
            notice.panel.close()
        return notice

    def close(self):
        for observer in self.observers:
            self.center.removeObserver_(observer)
        for key in list(self.pending):
            self.remove(key)
