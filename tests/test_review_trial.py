"""原生试用只对当前应用的窗口进行按需截取。"""
from types import SimpleNamespace

import pytest

AK = pytest.importorskip("AppKit")
from workbench.desktop import review_trial
from workbench.desktop.bridge import Bridge, _TrialPanelAPI


@pytest.mark.parametrize("allowed,saved,expected", [
    (True, False, ["capture"]),
    (False, True, ["save", "capture"]),
    (False, False, ["save"]),
])
def test_trial_preserves_draft_before_first_capture(allowed, saved, expected):
    calls = []

    def evaluate(script, callback):
        assert '"type": "trialRestart"' in script
        assert '"note": "preserve this"' in script
        calls.append("save")
        callback(saved)

    def capture(key):
        calls.append("capture")
        return {"ok": key == "trial"}

    bridge = SimpleNamespace(_trial=SimpleNamespace(key="trial"),
                             _window=SimpleNamespace(evaluate_js=evaluate),
                             screen_capture_allowed=lambda: allowed,
                             capture_review_screen=capture)
    panel = _TrialPanelAPI(bridge, "trial")
    changes = {"note": "preserve this", "marks": []}
    assert not panel.capture_review_screen("other", changes)["ok"]
    assert panel.capture_review_screen("trial", changes)["ok"] is ("capture" in expected)
    assert calls == expected


@pytest.mark.parametrize("x,width,side", [(80, 660, "right"), (680, 660, "left"),
                                          (50, 1100, "right"), (290, 1100, "left")])
def test_trial_panel_uses_free_space_on_target_display(monkeypatch, x, width, side):
    def screen(left):
        return SimpleNamespace(frame=lambda: AK.NSMakeRect(left, 0, 1440, 900),
                               visibleFrame=lambda: AK.NSMakeRect(left, 42, 1440, 830))

    monkeypatch.setattr(AK, "NSScreen", SimpleNamespace(screens=lambda: [screen(0), screen(-1440)]))
    left = x - 1440
    panel, toolbar = review_trial._placement({"X": left, "Y": 88, "Width": width, "Height": 480})
    assert AK.NSContainsRect(screen(-1440).visibleFrame(), panel)
    assert toolbar is None
    target = AK.NSMakeRect(left, 332, width, 480)
    assert not AK.NSIntersectsRect(panel, target)
    assert AK.NSMaxY(panel) == AK.NSMaxY(target)
    if side == "right":
        assert panel.origin.x >= left + width
    else:
        assert AK.NSMaxX(panel) <= left


def test_trial_first_fits_feedback_panel_then_falls_back_to_toolbar():
    screen = AK.NSMakeRect(0, 0, 1440, 900)
    wide = AK.NSMakeRect(0, 500, 1440, 340)
    panel, toolbar = review_trial._panel_frame(screen, wide)
    assert toolbar is None
    assert AK.NSMaxY(panel) < wide.origin.y
    for target in (AK.NSMakeRect(0, 180, 1440, 700), AK.NSMakeRect(0, 0, 1168, 900),
                   AK.NSMakeRect(0, 0, 1440, 710), screen):
        panel, toolbar = review_trial._panel_frame(screen, target)
        assert AK.NSIntersectsRect(panel, target)
        assert toolbar is not None and AK.NSContainsRect(screen, toolbar)
        assert AK.NSIntersectsRect(toolbar, target) == (target == screen)


def test_trial_follows_only_its_own_visible_windows(monkeypatch):
    def window(pid, number, layer=0, alpha=1):
        return {"kCGWindowOwnerPID": pid, "kCGWindowNumber": number, "kCGWindowLayer": layer,
                "kCGWindowAlpha": alpha, "kCGWindowBounds": {"Width": 640, "Height": 480}}

    windows = [window(20, 1), window(42, 2, layer=3), window(42, 3, alpha=0), window(42, 4)]
    monkeypatch.setattr(review_trial.Quartz, "CGWindowListCopyWindowInfo", lambda *_: windows)
    trial = review_trial.ReviewTrial(None)
    trial.key = "active"
    trial.app = SimpleNamespace(isTerminated=lambda: False, processIdentifier=lambda: 42)
    assert trial.window_id("previous") is None
    assert trial.window_id("active") == 4
    windows.insert(0, window(42, 5))
    assert trial.window_id("active") == 5
    windows[:] = [window(20, 1)]
    bridge = Bridge()
    bridge._trial = trial
    monkeypatch.setattr("workbench.desktop.bridge.subprocess.run", lambda *_a, **_kw: pytest.fail("不应截取其他窗口"))
    assert not bridge.capture_review_screen("active")["ok"]


def test_trial_close_destroys_only_current_panel():
    calls = []
    bridge = Bridge()
    bridge._window = SimpleNamespace(show=lambda: calls.append("main-visible"))
    bridge._trial = review_trial.ReviewTrial(SimpleNamespace(destroy=lambda: calls.append("panel-closed")))
    bridge._trial.key = "current"
    bridge.close_review_trial("previous")
    assert calls == []
    assert bridge.close_review_trial("current")["ok"]
    bridge._trial.close()
    assert calls == ["panel-closed", "main-visible"]


def test_trial_cancel_during_launch_ignores_late_open():
    trial = review_trial.ReviewTrial(None)
    trial.key = "pending"
    trial.close()
    assert not trial._dock("pending", None, {})["ok"]


def test_capture_button_accepts_first_click_without_becoming_key():
    AK.NSApplication.sharedApplication()
    host = AK.NSWindow.alloc().initWithContentRect_styleMask_backing_defer_(
        AK.NSMakeRect(100, 100, 360, 500), AK.NSWindowStyleMaskTitled, AK.NSBackingStoreBuffered, False)
    host.setReleasedWhenClosed_(False)
    trial = review_trial.ReviewTrial(SimpleNamespace(native=host))
    trial.key = "trial"
    trial.app = SimpleNamespace(isActive=lambda: True)
    trial.normal_level = host.level()
    try:
        trial.place_capture("old", [20, 79, 320, 40])
        assert trial.capture_panel is None
        assert trial.place_capture("trial", [20, 79, 320, 40])["ok"]
        panel = trial.capture_panel
        assert panel.parentWindow() == host
        assert panel.styleMask() & AK.NSWindowStyleMaskNonactivatingPanel
        assert not panel.canBecomeKeyWindow() and not panel.ignoresMouseEvents()
        assert panel.contentView().acceptsFirstMouse_(None)
        assert not panel.contentView().needsPanelToBecomeKey()
        # sendActionOn_ 返回变更前的掩码。只响应按下，松开时不能再截一张。
        assert panel.contentView().sendActionOn_(AK.NSEventMaskLeftMouseDown) == AK.NSEventMaskLeftMouseDown
        assert panel.frame() == host.convertRectToScreen_(AK.NSMakeRect(20, 500 - 79 - 40, 320, 40))

        # 收起后复用同一个按钮，切换到别的应用时不再拦截点击。
        assert trial.place_capture("trial", [14, 46, 124, 35])["ok"]
        assert panel.frame() == host.convertRectToScreen_(AK.NSMakeRect(14, 500 - 46 - 35, 124, 35))
        trial._activation_changed(SimpleNamespace(userInfo=lambda: {AK.NSWorkspaceApplicationKey: object()}))
        assert panel.ignoresMouseEvents()
        trial._activation_changed(SimpleNamespace(userInfo=lambda: {AK.NSWorkspaceApplicationKey: trial.app}))
        assert not panel.ignoresMouseEvents()
        trial.place_capture("trial", [])
        assert trial.capture_panel is None and panel.parentWindow() is None
    finally:
        trial._remove_capture()
        host.close()
