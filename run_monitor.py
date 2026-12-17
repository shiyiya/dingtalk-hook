#!/usr/bin/env python3
"""一键启动钉钉消息/会话只读监听。

做法：复制本机 /Applications/PingDing.app 到临时副本，在副本包内嵌入
dt_monitor.dylib 并 ad-hoc 重签，然后启动副本。原客户端应用本身不修改。

用法：
  python3 run_monitor.py                 # 使用当前用户登录态；需先退出正在运行的原客户端
  python3 run_monitor.py --isolated-home # 使用全新 HOME，在副本里登录测试账号
  python3 run_monitor.py --seconds 10    # 运行指定秒数后退出
"""
import argparse
import json
import os
import re
import shutil
import signal
import struct
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
DEFAULT_APP = "/Applications/PingDing.app"
COPY_APP = "/tmp/PingDingMonitor.app"
DYLIB_NAME = "dt_monitor.dylib"


def _raise_keyboard_interrupt(signum, frame):
    raise KeyboardInterrupt


def run(cmd, check=True):
    print("[run]", " ".join(str(x) for x in cmd), flush=True)
    return subprocess.run(cmd, check=check)


def build_dylib():
    src = HERE / "dt_monitor.m"
    out = HERE / DYLIB_NAME
    if not src.exists():
        raise SystemExit(f"缺少源码: {src}")
    if (not out.exists()) or src.stat().st_mtime > out.stat().st_mtime:
        run(["/usr/bin/clang", "-dynamiclib", "-fobjc-arc", "-framework", "Foundation",
             "-arch", "arm64", "-o", str(out), str(src)])
        run(["/usr/bin/codesign", "--force", "--sign", "-", str(out)])
    return out


def align8(n):
    return (n + 7) & ~7


def patch_arm64_load_dylib(exe_path, dylib_name):
    data = bytearray(Path(exe_path).read_bytes())
    magic_be = struct.unpack_from(">I", data, 0)[0]
    slice_off = 0
    if magic_be == 0xCAFEBABE:
        nfat = struct.unpack_from(">I", data, 4)[0]
        slice_off = None
        for i in range(nfat):
            cputype, _, offset, size, _ = struct.unpack_from(">IIIII", data, 8 + i * 20)
            if cputype == 0x0100000C:
                slice_off = offset
                break
        if slice_off is None:
            raise SystemExit("二进制中没有 arm64 slice")
    magic = struct.unpack_from("<I", data, slice_off)[0]
    if magic != 0xFEEDFACF:
        raise SystemExit(f"未知 Mach-O 魔数: {hex(magic)}")
    ncmds = struct.unpack_from("<I", data, slice_off + 16)[0]
    sizeofcmds = struct.unpack_from("<I", data, slice_off + 20)[0]

    p = slice_off + 32
    min_section_off = None
    for _ in range(ncmds):
        cmd, cmdsize = struct.unpack_from("<II", data, p)
        if cmd == 0x19:  # LC_SEGMENT_64
            nsects = struct.unpack_from("<I", data, p + 64)[0]
            sp = p + 72
            for _ in range(nsects):
                foff = struct.unpack_from("<I", data, sp + 48)[0]
                if foff > 0 and (min_section_off is None or foff < min_section_off):
                    min_section_off = foff
                sp += 80
        p += cmdsize

    if min_section_off is None:
        raise SystemExit("未找到 Mach-O section 起始偏移")
    cmd_end = 32 + sizeofcmds
    name = f"@executable_path/{dylib_name}".encode() + b"\0"
    cmdsize = align8(24 + len(name))
    if cmd_end + cmdsize > min_section_off:
        raise SystemExit(f"Mach-O header 空间不足: end={hex(cmd_end)} need={hex(cmdsize)} limit={hex(min_section_off)}")

    off = slice_off + cmd_end
    payload = struct.pack("<IIIIII", 0xC, cmdsize, 24, 0, 0, 0) + name + b"\0" * (cmdsize - 24 - len(name))
    data[off:off + cmdsize] = payload
    struct.pack_into("<I", data, slice_off + 16, ncmds + 1)
    struct.pack_into("<I", data, slice_off + 20, sizeofcmds + cmdsize)
    Path(exe_path).write_bytes(data)
    print(f"[*] 已写入包内加载命令 {name[:-1].decode()} (cmdsize={cmdsize})", flush=True)


def stop_previous_run(assume_yes=False):
    """停止上一次独立运行的监控进程与副本，避免重复启动占用同一副本路径。

    仅匹配真正的 Python/DingTalk 进程并排除自身与祖先进程，避免误杀 shell。
    """
    marker = str(Path(COPY_APP) / "Contents/MacOS/DingTalk")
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
    pids = []
    for pid, cmd in rows:
        if pid in excluded:
            continue
        parts = cmd.split()
        if len(parts) < 2:
            continue
        exe = os.path.basename(parts[0])
        script = os.path.basename(parts[1]) if not parts[1].startswith("-") else ""
        if exe in {"sh", "bash", "zsh", "fish", "dash", "ksh", "tcsh", "csh"}:
            continue
        is_monitor = (exe.startswith("python") or exe == "Python") and script == "run_monitor.py"
        is_copy = exe == "DingTalk" and marker in cmd
        if is_monitor or is_copy:
            pids.append(pid)
            print(f"[*] 上一次运行: pid={pid}: {cmd}", flush=True)
    if pids and not assume_yes:
        try:
            answer = input("按 y 结束上一次运行并继续启动，其他输入取消: ")
        except (EOFError, KeyboardInterrupt):
            answer = ""
            print(flush=True)
        if answer.strip().lower() not in ("y", "yes"):
            print("[*] 未按 y，保留上一次运行，已取消启动。", flush=True)
            return False
    roots = []
    for pid in pids:
        cur = ppids.get(pid, 0)
        has_target_ancestor = False
        seen = set()
        while cur and cur not in seen:
            seen.add(cur)
            if cur in set(pids):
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
    deadline = time.time() + 8.0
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
    if pids:
        shutil.rmtree(COPY_APP, ignore_errors=True)
    return True


def original_pids(app_path):
    target = str(Path(app_path) / "Contents/MacOS/DingTalk")
    out = subprocess.run(["ps", "-axo", "pid=,command="], capture_output=True, text=True).stdout
    pids = []
    for line in out.splitlines():
        line = line.strip()
        if not line:
            continue
        pid_s, _, cmd = line.partition(" ")
        if cmd.strip() == target:
            pids.append(pid_s)
    return pids


def prepare_copy(app_path):
    if Path(COPY_APP).exists():
        shutil.rmtree(COPY_APP)
    run(["/bin/cp", "-cR", str(app_path), COPY_APP])


def latest_crash_report(since):
    report_dir = Path.home() / "Library/Logs/DiagnosticReports"
    if not report_dir.exists():
        return None
    best = None
    for p in report_dir.glob("DingTalk-*.ips"):
        try:
            mt = p.stat().st_mtime
        except OSError:
            continue
        if mt >= since and (best is None or mt > best[0]):
            best = (mt, p)
    return best[1] if best else None


def load_jsonc(path):
    text = path.read_text(encoding="utf-8")
    cleaned = re.sub(
        r'"(?:\\.|[^"\\])*"|//[^\r\n]*|/\*[\s\S]*?\*/',
        lambda m: m.group(0) if m.group(0).startswith('"') else " ",
        text,
    )
    cleaned = re.sub(
        r'"(?:\\.|[^"\\])*"|,(\s*[}\]])',
        lambda m: m.group(1) if m.group(1) is not None else m.group(0),
        cleaned,
    )
    return json.loads(cleaned)


def target_specs_from_config(path):
    if not path.exists():
        return None
    try:
        config = load_jsonc(path)
    except Exception as exc:
        print(f"[!] 读取目标日志配置失败，目标日志未启用: {exc}", flush=True)
        return None
    if not isinstance(config, dict):
        return None
    if config.get("listenAllGroups") is True:
        return {"all": True, "cids": set(), "names": set()}
    targets = config.get("replyTargets")
    if not isinstance(targets, list):
        return None
    cids = set()
    names = set()
    for target in targets:
        if not isinstance(target, dict):
            continue
        cid = target.get("cid")
        if not isinstance(cid, str) or not cid.strip():
            continue
        cid = cid.strip()
        if re.fullmatch(r"[0-9:]+", cid):
            cids.add(cid)
        else:
            names.add(cid)
    if not cids and not names:
        return None
    return {"all": False, "cids": cids, "names": names}


def update_event_titles(events_path, state):
    if not events_path or not events_path.exists():
        return
    try:
        size = events_path.stat().st_size
    except OSError:
        return
    if size < state["offset"]:
        state["offset"] = 0
        state["partial"] = ""
    if size <= state["offset"]:
        return
    try:
        with open(events_path, "r", encoding="utf-8", errors="replace") as f:
            f.seek(state["offset"])
            chunk = f.read()
            state["offset"] = f.tell()
    except OSError:
        return
    lines = (state["partial"] + chunk).split("\n")
    state["partial"] = lines.pop()
    for line in lines:
        try:
            event = json.loads(line)
        except Exception:
            continue
        if not isinstance(event, dict):
            continue
        cid = event.get("cid")
        title = event.get("conversationTitle")
        conv = event.get("conversation")
        if isinstance(conv, dict):
            cid = cid or conv.get("conversationId") or conv.get("cid")
            title = title or conv.get("title") or conv.get("displayTitle")
        if cid and title:
            state["titles"][str(cid)] = str(title).strip()


def event_line_matches_target(line, specs, titles):
    if not specs or not line.startswith("[event]"):
        return False
    if specs.get("all"):
        return True
    title_match = re.search(r'\btitle="([^"]*)"', line)
    if title_match and title_match.group(1).strip() in specs["names"]:
        return True
    match = re.search(r'\bcid="?([^\s"]+)', line)
    cid = match.group(1).rstrip('"') if match else ""
    if cid in specs["cids"]:
        return True
    title = titles.get(cid)
    return bool(title and title in specs["names"])


def tail_log(log_path, proc, seconds, child_log=None, started_at=0.0,
             target_log_path=None, target_specs=None, events_path=None):
    print(f"[*] 实时日志: {log_path}", flush=True)
    print("[*] 等待事件；收到消息时会打印 [event] 行。按 Ctrl-C 结束监控。", flush=True)
    pos = 0
    start = time.time()
    title_state = {"offset": 0, "partial": "", "titles": {}}
    target_log = None
    if target_log_path and target_specs:
        target_log_path.parent.mkdir(parents=True, exist_ok=True)
        target_log = open(target_log_path, "a", encoding="utf-8")
    try:
        while True:
            if proc.poll() is not None:
                rc = proc.returncode
                if rc < 0:
                    print(f"[!] 监控副本已崩溃，exit={rc} (signal {-rc})", flush=True)
                    crash = latest_crash_report(started_at)
                    if crash:
                        print(f"[!] 崩溃报告: {crash}", flush=True)
                else:
                    print(f"[!] 监控副本已退出，exit={rc}", flush=True)
                if child_log and child_log.exists() and child_log.stat().st_size > 0:
                    try:
                        lines = child_log.read_text(encoding="utf-8", errors="replace").splitlines()
                        print("[*] 客户端输出(最后 15 行):", flush=True)
                        for line in lines[-15:]:
                            print("    " + line, flush=True)
                    except OSError:
                        pass
                break
            if events_path:
                update_event_titles(events_path, title_state)
            if os.path.exists(log_path):
                with open(log_path, "r", encoding="utf-8", errors="replace") as f:
                    f.seek(pos)
                    chunk = f.read()
                    pos = f.tell()
                if chunk:
                    if target_log and target_specs:
                        if events_path:
                            update_event_titles(events_path, title_state)
                        target_lines = [
                            line for line in chunk.splitlines(keepends=True)
                            if event_line_matches_target(line, target_specs, title_state["titles"])
                        ]
                        if target_lines:
                            target_log.write("".join(target_lines))
                            target_log.flush()
                if chunk:
                    print(chunk, end="" if chunk.endswith("\n") else "\n", flush=True)
            if seconds > 0 and time.time() - start >= seconds:
                break
            time.sleep(0.2)
    finally:
        if target_log is not None:
            target_log.close()
    return


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--app", default=DEFAULT_APP)
    parser.add_argument("--seconds", type=float, default=0, help="0 表示一直运行")
    parser.add_argument("--isolated-home", action="store_true", help="使用 /tmp/dt_monitor_home 作为 HOME")
    log_dir = HERE / "log"
    parser.add_argument("--log", default=str(log_dir / "dt_monitor.log"))
    parser.add_argument("--events", default=str(log_dir / "dt_monitor.events.jsonl"), help="结构化事件 JSONL 输出路径")
    parser.add_argument("--names", default=str(log_dir / "dt_monitor.names.jsonl"), help="发送者昵称解析结果 JSONL 输出路径")
    parser.add_argument("--images", default=str(log_dir / "dt_monitor.images.jsonl"), help="主动下载图片结果 JSONL 输出路径")
    parser.add_argument("--target-log", default=str(log_dir / "dingtalk_reply_targets.log"), help="仅监听目标群日志输出路径")
    parser.add_argument("--config", default=str(HERE / "config.jsonc"), help="读取 replyTargets 的配置文件")
    parser.add_argument("--keep-copy", action="store_true", help="退出后保留临时副本")
    parser.add_argument("-y", "--yes", action="store_true", help="检测到上一次运行时直接结束，不再询问")
    args = parser.parse_args()
    config_path = Path(args.config)
    target_specs = target_specs_from_config(config_path)
    target_log_path = Path(args.target_log)

    app_path = Path(args.app)
    if not (app_path / "Contents/MacOS/DingTalk").exists():
        raise SystemExit(f"未找到客户端: {app_path}")

    if not args.isolated_home:
        pids = original_pids(app_path)
        if pids:
            print(f"[!] 检测到原客户端正在运行 (pid={','.join(pids)})。", flush=True)
            if sys.stdin.isatty():
                input("请先完全退出原客户端（菜单栏退出/⌘Q），然后按回车继续，或 Ctrl-C 取消...")
                pids = original_pids(app_path)
            if pids:
                raise SystemExit("原客户端仍在运行，已停止。可加 --isolated-home 用独立登录态测试。")

    dylib = build_dylib()
    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        try:
            signal.signal(sig, _raise_keyboard_interrupt)
        except (ValueError, OSError):
            pass
    if not stop_previous_run(assume_yes=args.yes):
        return 0
    proc = None
    try:
        prepare_copy(app_path)
        copy_app = Path(COPY_APP)
        copy_exe = copy_app / "Contents/MacOS/DingTalk"
        inner_dylib = copy_app / "Contents/MacOS" / DYLIB_NAME
        shutil.copy2(dylib, inner_dylib)
        run(["/usr/bin/codesign", "--force", "--sign", "-", str(inner_dylib)])
        patch_arm64_load_dylib(copy_exe, DYLIB_NAME)
        run(["/usr/bin/codesign", "--force", "--sign", "-", str(copy_exe)])

        env = os.environ.copy()
        if args.isolated_home:
            home = Path("/tmp/dt_monitor_home")
            home.mkdir(parents=True, exist_ok=True)
            env["HOME"] = str(home)
            env["CFFIXED_USER_HOME"] = str(home)
        env["DT_MONITOR_LOG"] = args.log
        env["DT_MONITOR_EVENTS"] = args.events
        env["DT_MONITOR_NAMES"] = args.names
        env["DT_MONITOR_IMAGES"] = args.images

        log_path = Path(args.log)
        log_path.parent.mkdir(parents=True, exist_ok=True)
        if log_path.exists():
            log_path.unlink()
        events_path = Path(args.events)
        if events_path.exists():
            events_path.unlink()
        names_path = Path(args.names)
        if names_path.exists():
            names_path.unlink()
        images_path = Path(args.images)
        if images_path.exists():
            images_path.unlink()
        target_log_path.parent.mkdir(parents=True, exist_ok=True)
        if target_log_path.exists():
            target_log_path.unlink()
        child_log = log_path.with_name(log_path.stem + ".child.log")
        if child_log.exists():
            child_log.unlink()

        started_at = time.time()
        with open(child_log, "wb") as child_out:
            proc = subprocess.Popen(
                [str(copy_exe)],
                env=env,
                stdout=subprocess.DEVNULL,
                stderr=child_out,
            )
            print(f"[*] 已启动监控副本 pid={proc.pid}", flush=True)
            if target_specs:
                targets_desc = "所有群" if target_specs.get("all") else ", ".join(
                    sorted(target_specs["cids"]) + sorted(target_specs["names"])
                )
                print(f"[*] 目标日志: {target_log_path}（仅记录监听目标：{targets_desc}）", flush=True)
            try:
                tail_log(str(log_path), proc, args.seconds, child_log=child_log, started_at=started_at,
                         target_log_path=target_log_path, target_specs=target_specs, events_path=events_path)
            except KeyboardInterrupt:
                print("\n[*] 收到中断，结束监控", flush=True)
        return 0
    finally:
        if proc is not None and proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                proc.kill()
                try:
                    proc.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    pass
        if not args.keep_copy and Path(COPY_APP).exists():
            shutil.rmtree(COPY_APP, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
