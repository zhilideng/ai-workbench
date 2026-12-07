"""SSH 命令拼接与表单校验。"""
import os
import signal
import subprocess
import time
from uuid import uuid4

import pytest

from workbench.core.errors import BadRequest
from workbench.services.connections import validate
from workbench.ssh import commands as cmds

BASE = {"name": "n", "host": "h", "port": 0, "user": "", "identity_file": "", "proxy_jump": "", "socks_proxy": "",
        "remote_dir": "", "note": "", "share_with_ai": True, "remote_claude": "", "remote_codex": "",
        "allow_root_bypass": False, "auth": "key", "password": None}


def test_args_and_command(env):
    c = {**BASE, "id": 1, "user": "u", "port": 22, "socks_proxy": "127.0.0.1:1080", "remote_dir": "~/w"}
    a = cmds.args(c)
    assert a[-1] == "u@h" and "-p" in a and "ProxyCommand=nc -X 5 -x 127.0.0.1:1080 %h %p" in a
    assert cmds.interactive_command(c).endswith("'cd ~/w && exec $SHELL -l'")
    pw = {**c, "auth": "password"}
    assert cmds.interactive_command(pw).startswith("env SSH_ASKPASS=")
    assert cmds.remote_dir_expr("") == "~" and cmds.remote_dir_expr("/a b") == "'/a b'"


def test_validate():
    d, pw = validate({**BASE, "socks_proxy": "socks5://10.0.0.1:1080"})
    assert d["socks_proxy"] == "10.0.0.1:1080" and pw is None
    for bad in ({"host": "-x"}, {"name": ""}, {"port": 70000}, {"socks_proxy": "h:1", "proxy_jump": "j"},
                {"auth": "token"}):
        with pytest.raises(BadRequest):
            validate({**BASE, **bad})


def test_remote_stop_isolates_runs_and_checks_process_identity(tmp_path, monkeypatch):
    monkeypatch.setattr(cmds, "remote_shell", lambda inner: inner)
    env = {**os.environ, "WB_TEST_REMOTE_ROOT": str(tmp_path)}
    remote = {**BASE, "remote_dir": str(tmp_path)}
    run_dir = tmp_path / cmds.REMOTE_RUNS
    run_a, run_b, stopped_before_start = (uuid4().hex for _ in range(3))

    def shell(command):
        return ["/bin/sh", "-c", command.replace("$HOME/", "$WB_TEST_REMOTE_ROOT/")]

    def stop(run_id):
        subprocess.run(shell(cmds.remote_kill_cmd(run_id)), env=env, check=True, timeout=5)

    marker = tmp_path / "started-too-late"
    stop(stopped_before_start)
    delayed = cmds.remote_run_cmd(remote, ["touch", str(marker)], stopped_before_start)
    assert subprocess.run(shell(delayed), env=env, timeout=5).returncode == 143
    assert not marker.exists()

    processes = []
    try:
        for run_id in (run_a, run_b):
            workload = cmds.remote_run_cmd(remote, ["sleep", "30"], run_id)
            processes.append(subprocess.Popen(shell(workload), env=env, start_new_session=True))
        records = [run_dir / f"{run_id}.pid" for run_id in (run_a, run_b)]
        deadline = time.monotonic() + 5
        while not all(path.exists() and path.read_text().count("\n") == 2 for path in records):
            assert time.monotonic() < deadline
            time.sleep(0.01)

        original = records[0].read_text()
        pid = original.splitlines()[0]
        records[0].write_text(f"{pid}\n不同的启动时间\n")
        stop(run_a)
        assert processes[0].poll() is None
        records[0].write_text(original)

        stop(run_a)
        assert processes[0].wait(timeout=5) == 143
        assert processes[1].poll() is None and records[1].exists()
        assert not records[0].exists()
        stop(run_b)
        assert processes[1].wait(timeout=5) == 143
        assert not records[1].exists()
    finally:
        for proc in processes:
            if proc.poll() is None:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.wait(timeout=5)
