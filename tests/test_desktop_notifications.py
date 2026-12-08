import sys
from unittest.mock import Mock

import pytest

pytestmark = pytest.mark.skipif(sys.platform != "darwin", reason="任务浮窗使用 AppKit")


def test_approval_popup_actions_are_bound_to_the_current_run(env, monkeypatch):
    from workbench.desktop import notifications as native

    make_panel = Mock(side_effect=lambda approval, action: Mock(on_action=action))
    monkeypatch.setattr(native, "_make_panel", make_panel)
    monkeypatch.setattr(native, "callAfter", lambda fn, *args: fn(*args))
    open_task, decide = Mock(), Mock()
    notifications = native.TaskNotifications(open_task, decide, env)
    background = Mock(return_value=False)
    monkeypatch.setattr(notifications, "in_background", background)
    event = {"subtype": "approval", "id": "c9", "kind": "command", "task_title": "运行 Python 测试",
             "command": "python -m pytest -q"}
    try:
        notifications.runner_update(4, 17, event)
        make_panel.assert_not_called()
        background.return_value = True
        notifications.refresh()
        if native.AK.NSScreen.mainScreen() is None:
            pytest.skip("浮窗布局需要 macOS 图形会话")
        notifications.runner_update(4, 17, event)
        make_panel.assert_called_once()
        approval, action = make_panel.call_args.args
        assert (approval.title, approval.preview) == ("运行 Python 测试", "python -m pytest -q")

        action("open")
        open_task.assert_called_once_with(4)
        decide.assert_not_called()
        notifications.runner_update(4, 18, event)
        new_approval, new_action = make_panel.call_args.args
        action("decline")
        decide.assert_not_called()
        new_action("accept")
        decide.assert_called_once_with(4, "c9", "accept", 18)
        assert new_approval.panel.on_action is None
        new_approval.panel.close.assert_called_once()

        notifications.runner_update(4, 19, event)
        notifications.runner_update(7, 20, event)
        notifications.runner_update(4, 19, {"subtype": "end"})
        assert set(notifications.pending) == {(20, "c9")}
        notifications.runner_update(7, 20, {"subtype": "approval_done", "id": "c9"})
        assert not notifications.pending
    finally:
        notifications.close()


def test_result_notices_open_the_right_task_and_respect_saved_preferences(env, monkeypatch):
    from workbench.core.settings import Settings
    from workbench.desktop import notifications as native

    monkeypatch.setattr(native, "callAfter", lambda fn, *args: fn(*args))
    make_panel = Mock(side_effect=lambda notice, action: Mock(on_action=action))
    monkeypatch.setattr(native, "_make_panel", make_panel)
    statuses = {1: ("review", 11), 2: ("failed", 22), 3: ("failed", 33)}
    monkeypatch.setattr(native.tasks, "task_status", statuses.get)
    if native.AK.NSScreen.mainScreen() is None:
        pytest.skip("浮窗布局需要 macOS 图形会话")
    open_task, decide = Mock(), Mock()
    notifications = native.TaskNotifications(open_task, decide, env)
    background = Mock(return_value=False)
    monkeypatch.setattr(notifications, "in_background", background)

    def finish(task_id, run_id, status):
        notifications.runner_update(task_id, run_id, {"subtype": "end", "status": status, "task_title": f"会话 {task_id}"})

    try:
        finish(1, 11, "review")
        assert not notifications.pending
        background.return_value = True
        finish(1, 11, "review")
        finish(2, 22, "failed")
        finish(3, 33, "cancelled")
        assert {item.kind for item in notifications.pending.values()} == {"review", "failed"}
        notifications.set_disabled({"failed"})
        finish(3, 33, "failed")
        assert set(notifications.pending) == {(11, None)}
        assert Settings(env.paths.data).disabled_task_notifications == {"failed"}

        review = notifications.pending[(11, None)]
        review.panel.on_action("open")
        open_task.assert_called_once_with(1)
        decide.assert_not_called()

        notifications.set_disabled(set())
        finish(2, 22, "failed")
        notifications.runner_update(2, 23, {"subtype": "queued"})
        assert not notifications.pending

        finish(3, 33, "failed")
        failed_action = notifications.pending[(33, None)].panel.on_action
        statuses.pop(3)
        failed_action("open")
        open_task.assert_called_once()
    finally:
        notifications.close()


def test_popup_preview_hides_credentials_and_clips_multiline_text():
    from workbench.desktop.notifications import _preview

    assert _preview("python -m pytest -q\npython tool.py", "执行命令") == "python -m pytest -q…"
    assert _preview("curl -H 'Authorization: Bearer example' https://example.test", "执行命令") == "执行命令"
    assert _preview("curl -u demo:example https://example.test", "执行命令") == "执行命令"
