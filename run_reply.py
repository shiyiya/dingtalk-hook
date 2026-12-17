#!/usr/bin/env python3
"""一键启动钉钉监控副本 + 群内 @ 自动回复。

默认同时启动 run_monitor.py 和 listen_at_hook.mjs --send；按 Ctrl-C 一起停止并清理副本。
用法：
  python3 run_reply.py           # 启动监控并自动回复
  python3 run_reply.py --draft   # 只生成草稿，不发送
"""
import argparse
import os
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
LOG_PATH = HERE / "log" / "dt_monitor.log"
COPY_APP = Path("/tmp/PingDingMonitor.app")
COPY_MARKER = "/tmp/PingDingMonitor.app/Contents/MacOS/DingTalk"
LOCK_PATH = HERE / ".at_listener.lock"
READY_MARK = "[ready] all 15 hooks installed"


def _raise_keyboard_interrupt(signum, frame):
    raise KeyboardInterrupt


def find_existing_processes():
    """避免和已经运行的监控副本/回复监听冲突（会覆盖 /tmp/PingDingMonitor.app）。

    只匹配真正由 Python/Node/DingTalk 执行的进程，并排除自身及祖先进程，
    避免把命令行里恰好包含脚本名的 shell 误杀。
    """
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
    found = []
    for pid, cmd in rows:
        if pid in excluded:
            continue
        parts = cmd.split()
        if len(parts) < 2:
            continue
        exe = os.path.basename(parts[0])
        script = os.path.basename(parts[1]) if not parts[1].startswith("-") else ""
        is_shell = exe in {"sh", "bash", "zsh", "fish", "dash", "ksh", "tcsh", "csh"}
        if is_shell:
            continue
        is_python = exe.startswith("python") or exe == "Python"
        is_monitor = is_python and script == "run_monitor.py"
        is_launcher = is_python and script == "run_reply.py"
        is_listener = exe == "node" and any(os.path.basename(p) == "listen_at_hook.mjs" for p in parts[1:])
        is_copy = exe == "DingTalk" and COPY_MARKER in cmd
        if is_monitor or is_listener or is_launcher or is_copy:
            found.append((pid, cmd))
    return found


def _ancestor_map():
    out = subprocess.run(["ps", "-axo", "pid=,ppid="], capture_output=True, text=True).stdout
    ppids = {}
    for line in out.splitlines():
        pid_s, _, ppid_s = line.strip().partition(" ")
        if pid_s.isdigit() and ppid_s.isdigit():
            ppids[int(pid_s)] = int(ppid_s)
    return ppids


def stop_existing_processes(entries, timeout=8.0):
    """先优雅停止上一次运行的顶层进程，由它清理子进程；超时后强杀残留。"""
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
    if alive:
        end = time.time() + 2.0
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


def stop_process(proc, timeout=5.0, sig=signal.SIGTERM):
    """先发 SIGTERM 让子进程自己清理，超时后再 terminate/kill。"""
    if proc is None or proc.poll() is not None:
        return
    try:
        proc.send_signal(sig)
    except ProcessLookupError:
        return
    try:
        proc.wait(timeout=timeout)
        return
    except subprocess.TimeoutExpired:
        pass
    try:
        proc.terminate()
        proc.wait(timeout=2.0)
    except subprocess.TimeoutExpired:
        proc.kill()
        try:
            proc.wait(timeout=2.0)
        except subprocess.TimeoutExpired:
            pass
    except ProcessLookupError:
        pass


def copy_process_pids():
    out = subprocess.run(["ps", "-axo", "pid=,command="], capture_output=True, text=True).stdout
    pids = []
    for line in out.splitlines():
        line = line.strip()
        if not line or COPY_MARKER not in line:
            continue
        pid_s, _, _ = line.partition(" ")
        if pid_s.isdigit() and int(pid_s) != os.getpid():
            pids.append(int(pid_s))
    return pids


def cleanup_artifacts():
    """清理监控副本进程、临时副本目录和监听锁，避免异常退出后残留。"""
    pids = copy_process_pids()
    for pid in pids:
        try:
            os.kill(pid, signal.SIGTERM)
        except (ProcessLookupError, PermissionError):
            pass
    deadline = time.time() + 2.0
    while pids and time.time() < deadline:
        alive = []
        for pid in pids:
            try:
                os.kill(pid, 0)
                alive.append(pid)
            except ProcessLookupError:
                pass
            except PermissionError:
                alive.append(pid)
        pids = alive
        if pids:
            time.sleep(0.1)
    for pid in pids:
        try:
            os.kill(pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
    shutil.rmtree(COPY_APP, ignore_errors=True)
    try:
        LOCK_PATH.unlink()
    except OSError:
        pass


def wait_after_interrupt(procs, timeout=8.0):
    """终端 Ctrl-C 已发给整个进程组，先等子进程自行优雅退出。"""
    deadline = time.time() + timeout
    while time.time() < deadline:
        if all(p is None or p.poll() is not None for p in procs):
            return
        time.sleep(0.1)


def main():
    parser = argparse.ArgumentParser(description="启动钉钉监控副本和群内 @ 自动回复")
    parser.add_argument("--draft", action="store_true", help="只生成草稿，不自动发送（默认自动发送）")
    parser.add_argument("-y", "--yes", action="store_true", help="检测到上一次运行时直接结束，不再询问")
    args = parser.parse_args()
    LOG_PATH.parent.mkdir(parents=True, exist_ok=True)

    signal_state = {"terminated": False}

    def handle_terminate(signum, frame):
        signal_state["terminated"] = True
        _raise_keyboard_interrupt(signum, frame)

    for sig in (signal.SIGTERM, signal.SIGHUP):
        try:
            signal.signal(sig, handle_terminate)
        except (ValueError, OSError):
            pass

    node = shutil.which("node")
    if not node:
        raise SystemExit("未找到 node，请先安装 Node.js 并确保在 PATH 中")

    existing = find_existing_processes()
    if existing:
        print("[*] 检测到上一次运行仍在进行：", flush=True)
        for pid, cmd in existing:
            print(f"    pid={pid}: {cmd}", flush=True)
        if not args.yes:
            try:
                answer = input("按 y 结束上一次运行并继续启动，其他输入取消: ")
            except (EOFError, KeyboardInterrupt):
                answer = ""
                print(flush=True)
            if answer.strip().lower() not in ("y", "yes"):
                print("[*] 未按 y，保留上一次运行，已取消启动。", flush=True)
                return 0
        print("[*] 正在自动停止上一次运行 ...", flush=True)
        stop_existing_processes(existing)
        cleanup_artifacts()
        print("[*] 上一次运行已停止，继续启动。", flush=True)

    monitor = None
    listener = None
    try:
        started_at = time.time()
        print("[*] 启动监控副本 run_monitor.py ...", flush=True)
        monitor = subprocess.Popen(
            [sys.executable, str(HERE / "run_monitor.py")],
            cwd=str(HERE),
        )

        print("[*] 等待监控副本就绪（首次可能需要 10-35 秒；若原客户端在运行会提示先退出）...", flush=True)
        deadline = time.time() + 180
        last_notice = time.time()
        while True:
            rc = monitor.poll()
            if rc is not None:
                print(f"[!] 监控副本在就绪前退出，exit={rc}", flush=True)
                return rc if rc != 0 else 1
            ready = False
            try:
                st = LOG_PATH.stat()
                if st.st_mtime >= started_at:
                    text = LOG_PATH.read_text(encoding="utf-8", errors="replace")
                    ready = READY_MARK in text
            except OSError:
                ready = False
            if ready:
                break
            if time.time() > deadline:
                print("[!] 等待监控副本就绪超时（未看到 [ready]）", flush=True)
                stop_process(monitor, timeout=8.0)
                return 1
            if time.time() - last_notice >= 15:
                print("[*] 仍在等待监控副本加载 Hook ...", flush=True)
                last_notice = time.time()
            time.sleep(0.2)

        cmd = [node, str(HERE / "listen_at_hook.mjs")]
        if not args.draft:
            cmd.append("--send")
        print(f"[*] 监控已就绪，启动回复监听（{'自动回复' if not args.draft else '仅草稿'}）...", flush=True)
        listener = subprocess.Popen(cmd, cwd=str(HERE))
        print("[*] 已启动监控 + 回复监听；按 Ctrl-C 一起停止。", flush=True)

        while True:
            mrc = monitor.poll()
            if mrc is not None:
                print(f"[!] 监控副本已退出，exit={mrc}，正在停止回复监听", flush=True)
                stop_process(listener)
                return mrc if mrc != 0 else 1
            lrc = listener.poll()
            if lrc is not None:
                print(f"[!] 回复监听已退出，exit={lrc}，正在停止监控副本", flush=True)
                stop_process(monitor, timeout=8.0)
                return lrc if lrc != 0 else 1
            time.sleep(0.3)
    except KeyboardInterrupt:
        if signal_state["terminated"]:
            print("\n[*] 收到终止信号，正在停止监控和回复监听 ...", flush=True)
        else:
            print("\n[*] 收到 Ctrl-C，正在停止监控和回复监听 ...", flush=True)
            wait_after_interrupt([listener, monitor])
        stop_process(listener)
        stop_process(monitor, timeout=8.0)
        cleanup_artifacts()
        print("[*] 已结束。", flush=True)
        return 0
    finally:
        # 防止异常路径留下占用 /tmp/PingDingMonitor.app 或发送锁的子进程。
        for proc in (listener, monitor):
            if proc is not None and proc.poll() is None:
                stop_process(proc, timeout=8.0)
        cleanup_artifacts()


if __name__ == "__main__":
    raise SystemExit(main())
