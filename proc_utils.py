"""监控与回复启动器共用的进程识别与停止工具。"""
import os
import signal
import subprocess
import time
from pathlib import Path

SHELLS = {"sh", "bash", "zsh", "fish", "dash", "ksh", "tcsh", "csh"}


def _snapshot():
    out = subprocess.run(["ps", "-axo", "pid=,ppid=,command="], capture_output=True, text=True).stdout
    rows = []
    ppids = {}
    for line in out.splitlines():
        line = line.strip()
        if not line:
            continue
        pid_s, _, rest = line.partition(" ")
        ppid_s, _, cmd = rest.strip().partition(" ")
        if not pid_s.isdigit():
            continue
        pid = int(pid_s)
        ppid = int(ppid_s) if ppid_s.isdigit() else 0
        rows.append((pid, cmd.strip()))
        ppids[pid] = ppid
    excluded = set()
    cur = os.getpid()
    while cur:
        excluded.add(cur)
        cur = ppids.get(cur, 0)
    return rows, ppids, excluded


def _ancestor_map():
    out = subprocess.run(["ps", "-axo", "pid=,ppid="], capture_output=True, text=True).stdout
    ppids = {}
    for line in out.splitlines():
        pid_s, _, ppid_s = line.strip().partition(" ")
        if pid_s.isdigit() and ppid_s.isdigit():
            ppids[int(pid_s)] = int(ppid_s)
    return ppids


def find_hook_processes(copy_marker, include_launcher=False, include_listener=False):
    rows, _, excluded = _snapshot()
    found = []
    for pid, cmd in rows:
        if pid in excluded:
            continue
        parts = cmd.split()
        if len(parts) < 2:
            continue
        exe = os.path.basename(parts[0])
        if exe in SHELLS:
            continue
        script = os.path.basename(parts[1]) if not parts[1].startswith("-") else ""
        is_python = exe.startswith("python") or exe == "Python"
        is_monitor = is_python and script == "run_monitor.py"
        is_launcher = include_launcher and is_python and script == "run_reply.py"
        is_listener = include_listener and exe == "node" and any(
            os.path.basename(p) == "listen_at_hook.mjs" for p in parts[1:]
        )
        is_copy = exe == "DingTalk" and copy_marker in cmd
        if is_monitor or is_launcher or is_listener or is_copy:
            found.append((pid, cmd))
    return found


def stop_process_entries(entries, timeout=8.0, kill_wait=2.0):
    pids = [pid for pid, _ in entries]
    ppids = _ancestor_map()
    targeted = set(pids)
    roots = []
    for pid in pids:
        cur = ppids.get(pid, 0)
        has_target_ancestor = False
        seen = set()
        while cur and cur not in seen:
            seen.add(cur)
            if cur in targeted:
                has_target_ancestor = True
                break
            cur = ppids.get(cur, 0)
        if not has_target_ancestor:
            roots.append(pid)
    for pid in roots:
        try:
            os.kill(pid, signal.SIGTERM)
        except (ProcessLookupError, PermissionError):
            pass
    deadline = time.time() + timeout
    alive = pids
    while alive and time.time() < deadline:
        alive = []
        for pid in pids:
            try:
                os.kill(pid, 0)
                alive.append(pid)
            except ProcessLookupError:
                pass
            except PermissionError:
                alive.append(pid)
        if alive:
            time.sleep(0.1)
    for pid in alive:
        try:
            os.kill(pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
    if alive and kill_wait > 0:
        end = time.time() + kill_wait
        while time.time() < end:
            remaining = []
            for pid in alive:
                try:
                    os.kill(pid, 0)
                    remaining.append(pid)
                except ProcessLookupError:
                    pass
                except PermissionError:
                    pass
            if not remaining:
                break
            time.sleep(0.1)


def copy_process_pids(copy_marker):
    out = subprocess.run(["ps", "-axo", "pid=,command="], capture_output=True, text=True).stdout
    pids = []
    for line in out.splitlines():
        line = line.strip()
        if not line or copy_marker not in line:
            continue
        pid_s, _, _ = line.partition(" ")
        if pid_s.isdigit() and int(pid_s) != os.getpid():
            pids.append(int(pid_s))
    return pids


def copy_marker_for(copy_app):
    return str(Path(copy_app) / "Contents/MacOS/DingTalk")
