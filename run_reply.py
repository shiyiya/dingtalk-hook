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

import proc_utils

HERE = Path(__file__).resolve().parent
LOG_PATH = HERE / "log" / "dt_monitor.log"
COPY_APP = Path("/tmp/PingDingMonitor.app")
COPY_MARKER = proc_utils.copy_marker_for(COPY_APP)
LOCK_PATH = HERE / ".at_listener.lock"
READY_MARK = "[ready] all 15 hooks installed"


def _raise_keyboard_interrupt(signum, frame):
    raise KeyboardInterrupt


def find_existing_processes():
    return proc_utils.find_hook_processes(COPY_MARKER, include_launcher=True, include_listener=True)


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


def cleanup_artifacts():
    """清理监控副本进程、临时副本目录和监听锁，避免异常退出后残留。"""
    pids = proc_utils.copy_process_pids(COPY_MARKER)
    proc_utils.stop_process_entries([(pid, "") for pid in pids], timeout=2.0, kill_wait=2.0)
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
        proc_utils.stop_process_entries(existing)
        cleanup_artifacts()
        print("[*] 上一次运行已停止，继续启动。", flush=True)

    monitor = None
    listener = None
    try:
        try:
            log_offset = LOG_PATH.stat().st_size
        except OSError:
            log_offset = 0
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
                if st.st_mtime >= started_at and st.st_size >= log_offset:
                    with LOG_PATH.open("r", encoding="utf-8", errors="replace") as f:
                        f.seek(log_offset)
                        ready = READY_MARK in f.read()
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
