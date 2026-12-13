"""原生试用只对当前应用的窗口进行按需截取。"""
from types import SimpleNamespace

import pytest

AK = pytest.importorskip("AppKit")
from workbench.desktop import review_trial
from workbench.desktop.bridge import Bridge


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


def test_trial_cancel_during_launch_ignores_late_open():
    trial = review_trial.ReviewTrial(None)
    trial.key = "pending"
    trial.close()
    assert not trial._dock("pending", None, {})["ok"]
