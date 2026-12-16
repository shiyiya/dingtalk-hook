#!/usr/bin/env python3
"""可回滚地注入原客户端（默认 /Applications/PingDing.app）。

原理：退出原客户端 -> 备份原始可执行文件 -> 在包内嵌入 dt_monitor.dylib ->
向 arm64 主程序写入 @executable_path/dt_monitor.dylib 加载命令 -> ad-hoc 重签主程序。
这样直接启动 /Applications/PingDing.app 也会加载监听库。--restore 可恢复原始签名。

用法：
  python3 hook_original.py --status
  python3 hook_original.py --apply --follow      # 应用后实时滚动日志（需先退出原客户端）
  python3 hook_original.py --restore            # 恢复原始可执行文件与签名
"""
import argparse
import hashlib
import json
import os
import shutil
import struct
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from run_monitor import build_dylib, patch_arm64_load_dylib, DYLIB_NAME  # noqa: E402

DEFAULT_APP = "/Applications/PingDing.app"
DYN_NAME = "@executable_path/" + DYLIB_NAME


def exe_path(app: Path) -> Path:
    return app / "Contents/MacOS/DingTalk"


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def app_pids(app: Path):
    target = str(exe_path(app))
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


def has_injected_cmd(exe: Path) -> bool:
    """只读检查 arm64 slice load commands 是否已带 @executable_path/dt_monitor.dylib。"""
    with open(exe, "rb") as f:
        head = f.read(4096)
        magic_be = struct.unpack_from(">I", head, 0)[0]
        slice_off = 0
        if magic_be == 0xCAFEBABE:
            nfat = struct.unpack_from(">I", head, 4)[0]
            slice_off = None
            for i in range(nfat):
                cputype, _, offset, size, _ = struct.unpack_from(">IIIII", head, 8 + i * 20)
                if cputype == 0x0100000C:
                    slice_off = offset
                    break
            if slice_off is None:
                return False
        f.seek(slice_off)
        hdr = f.read(32)
        if struct.unpack_from("<I", hdr, 0)[0] != 0xFEEDFACF:
            return False
        ncmds, sizeofcmds = struct.unpack_from("<II", hdr, 16)
        cmds = f.read(sizeofcmds)
    p = 0
    for _ in range(ncmds):
        if p + 8 > len(cmds):
            break
        cmd, cmdsize = struct.unpack_from("<II", cmds, p)
        if cmdsize < 8:
            break
        if cmd == 0xC:  # LC_LOAD_DYLIB
            name_off = struct.unpack_from("<I", cmds, p + 8)[0]
            raw = cmds[p + name_off:p + cmdsize].split(b"\0", 1)[0]
            if raw == DYN_NAME.encode():
                return True
        p += cmdsize
    return False


def team_identifier(exe: Path) -> str:
    r = subprocess.run(["codesign", "-dv", "--verbose=2", str(exe)], capture_output=True, text=True)
    for line in (r.stdout + r.stderr).splitlines():
        if line.startswith("TeamIdentifier="):
            return line.split("=", 1)[1].strip()
    return "?"


def backup_paths(backup_dir: Path):
    return backup_dir / "DingTalk.orig", backup_dir / "meta.json"


def code_res_path(app: Path) -> Path:
    return app / "Contents/_CodeSignature/CodeResources"


def backup_res_path(backup: Path) -> Path:
    suffix = backup.name[len("DingTalk.orig"):]
    return backup.with_name("CodeResources.orig" + suffix)


def ensure_backup(app: Path, exe: Path, backup_dir: Path):
    """确保有当前原始 executable 的备份；已注入时不会覆盖已有原始备份。"""
    backup_dir.mkdir(parents=True, exist_ok=True)
    backup, meta_file = backup_paths(backup_dir)
    meta = {}
    if meta_file.exists():
        try:
            meta = json.loads(meta_file.read_text())
        except Exception:
            meta = {}
    injected = has_injected_cmd(exe)
    if backup.exists() and meta.get("source_app") == str(app):
        if injected:
            print(f"[*] 已存在原始备份: {backup} ({meta.get('sha256', '?')[:12]}...)")
            return backup, meta
        cur_sha = sha256(exe)
        orig_sha = sha256(backup)
        if cur_sha == orig_sha:
            print(f"[*] 备份有效: {backup}")
            return backup, meta
        # 原客户端文件发生变化且当前未注入：另存新备份
        ts = time.strftime("%Y%m%d-%H%M%S")
        backup = backup_dir / f"DingTalk.orig.{ts}"
    elif backup.exists() and not injected:
        # 目标 app 不同（例如测试副本），单独备份
        ts = time.strftime("%Y%m%d-%H%M%S")
        backup = backup_dir / f"DingTalk.orig.{ts}"
    if not backup.exists():
        r = subprocess.run(["/bin/cp", "-c", str(exe), str(backup)], capture_output=True, text=True)
        if r.returncode != 0:
            shutil.copy2(exe, backup)
    res_src = code_res_path(app)
    res_bak = backup_res_path(backup)
    if res_src.exists() and not res_bak.exists():
        r = subprocess.run(["/bin/cp", "-c", str(res_src), str(res_bak)], capture_output=True, text=True)
        if r.returncode != 0:
            shutil.copy2(res_src, res_bak)
    meta_new = {
        "source_app": str(app),
        "source_exe": str(exe),
        "backup_file": str(backup),
        "code_resources_backup": str(res_bak) if res_bak.exists() else "",
        "sha256": sha256(backup),
        "team_identifier": team_identifier(backup),
        "backup_time": time.strftime("%Y-%m-%d %H:%M:%S"),
    }
    meta_file.write_text(json.dumps(meta_new, ensure_ascii=False, indent=2))
    print(f"[*] 已备份原始可执行文件: {backup}")
    return backup, meta_new


def cmd_status(app: Path, backup_dir: Path):
    exe = exe_path(app)
    pids = app_pids(app)
    injected = has_injected_cmd(exe) if exe.exists() else False
    print(f"App: {app}")
    print(f"Executable: {exe} ({'exists' if exe.exists() else 'missing'})")
    print(f"Running pids: {','.join(pids) if pids else 'none'}")
    print(f"Injected: {'YES' if injected else 'NO'}")
    if exe.exists():
        print(f"TeamIdentifier: {team_identifier(exe)}")
        print(f"dylib in bundle: {'YES' if (app / 'Contents/MacOS' / DYLIB_NAME).exists() else 'NO'}")
    backup, meta_file = backup_paths(backup_dir)
    if meta_file.exists():
        meta = json.loads(meta_file.read_text())
        print(f"Backup: {meta.get('backup_file')} (team={meta.get('team_identifier')}, sha256={meta.get('sha256','')[:12]}...)")
    else:
        print("Backup: none")


def cmd_apply(app: Path, backup_dir: Path, yes: bool, follow: bool, log_path: str):
    exe = exe_path(app)
    if not exe.exists():
        raise SystemExit(f"未找到可执行文件: {exe}")
    pids = app_pids(app)
    if pids:
        raise SystemExit(f"检测到客户端正在运行 (pid={','.join(pids)})，请先完全退出后再执行 --apply。")
    if not yes:
        if not sys.stdin.isatty():
            raise SystemExit("非交互终端需要加 --yes 才会修改客户端。")
        print("即将修改原客户端包：备份原始可执行文件、嵌入 dt_monitor.dylib 并 ad-hoc 重签。")
        print("之后可用 --restore 恢复原始签名。")
        if input("输入 YES 继续: ").strip() != "YES":
            raise SystemExit("已取消。")

    backup, meta = ensure_backup(app, exe, backup_dir)
    dylib = build_dylib()
    inner_dylib = app / "Contents/MacOS" / DYLIB_NAME
    shutil.copy2(dylib, inner_dylib)
    subprocess.run(["/usr/bin/codesign", "--force", "--sign", "-", str(inner_dylib)], check=True)
    if not has_injected_cmd(exe):
        patch_arm64_load_dylib(exe, DYLIB_NAME)
    else:
        print("[*] 主程序已包含 dt_monitor.dylib 加载命令")
    subprocess.run(["/usr/bin/codesign", "--force", "--sign", "-", str(exe)], check=True)
    print("[+] 原客户端已注入完成；现在可直接启动原客户端，日志写入 " + log_path)
    print("    恢复原签名: python3 hook_original.py --restore")
    if follow:
        follow_log(log_path)


def follow_log(log_path: str):
    print(f"[*] 实时跟踪日志: {log_path}（Ctrl-C 结束，不会退出客户端）", flush=True)
    pos = 0
    try:
        while True:
            if os.path.exists(log_path):
                with open(log_path, "r", encoding="utf-8", errors="replace") as f:
                    f.seek(pos)
                    chunk = f.read()
                    pos = f.tell()
                if chunk:
                    print(chunk, end="" if chunk.endswith("\n") else "\n", flush=True)
            time.sleep(0.2)
    except KeyboardInterrupt:
        print("\n[*] 停止跟踪日志")


def cmd_restore(app: Path, backup_dir: Path, yes: bool):
    exe = exe_path(app)
    pids = app_pids(app)
    if pids:
        raise SystemExit(f"检测到客户端正在运行 (pid={','.join(pids)})，请先完全退出后再执行 --restore。")
    backup, meta_file = backup_paths(backup_dir)
    if meta_file.exists():
        try:
            meta = json.loads(meta_file.read_text())
            if meta.get("backup_file"):
                backup = Path(meta["backup_file"])
        except Exception:
            pass
    if not backup.exists() or not meta_file.exists():
        raise SystemExit(f"未找到备份: {backup}")
    if not yes:
        if not sys.stdin.isatty():
            raise SystemExit("非交互终端需要加 --yes 才会恢复客户端。")
        if input("输入 YES 恢复原始可执行文件: ").strip() != "YES":
            raise SystemExit("已取消。")
    meta = json.loads(meta_file.read_text())
    shutil.copyfile(backup, exe)
    os.chmod(exe, 0o755)
    res_bak = Path(meta.get("code_resources_backup") or str(backup_res_path(backup)))
    if res_bak.exists():
        res_dst = code_res_path(app)
        res_dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(res_bak, res_dst)
    inner_dylib = app / "Contents/MacOS" / DYLIB_NAME
    if inner_dylib.exists():
        inner_dylib.unlink()
    print(f"[+] 已恢复: {exe}")
    print(f"    TeamIdentifier={team_identifier(exe)}")
    r = subprocess.run(["/usr/bin/codesign", "--verify", "--verbose=2", str(app)], capture_output=True, text=True)
    print(f"    codesign verify app rc={r.returncode}")
    if r.returncode != 0:
        print((r.stdout + r.stderr).strip()[:500])


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--app", default=DEFAULT_APP)
    parser.add_argument("--backup-dir", default=str(HERE / "orig_backup"))
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--restore", action="store_true")
    parser.add_argument("--status", action="store_true")
    parser.add_argument("--follow", action="store_true")
    parser.add_argument("--yes", action="store_true")
    parser.add_argument("--log", default="/tmp/dt_monitor.log")
    args = parser.parse_args()
    app = Path(args.app)
    backup_dir = Path(args.backup_dir)
    if args.apply:
        cmd_apply(app, backup_dir, args.yes, args.follow, args.log)
    elif args.restore:
        cmd_restore(app, backup_dir, args.yes)
    else:
        cmd_status(app, backup_dir)


if __name__ == "__main__":
    raise SystemExit(main())
