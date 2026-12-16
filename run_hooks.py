"""只读 Hook 启动器：附加到 PingDing/DingTalk 并输出消息/会话回调事件。

用法：
  .venv-frida/bin/python run_hooks.py <pid> [--seconds 0]
  .venv-frida/bin/python run_hooks.py <pid> --verify-only

脚本只读取参数并打印，不修改参数、不修改客户端文件。
需要客户端允许调试（get-task-allow）或已关闭 Hardened Runtime；当前
/Applications/PingDing.app 因 Hardened Runtime 会返回 PermissionDenied。
"""
import argparse
import json
import sys
import time
from pathlib import Path

import frida
import frida_tools

HERE = Path(__file__).resolve().parent
BRIDGE_JS = (Path(frida_tools.__file__).parent / "bridges" / "objc.js").read_text(encoding="utf-8")
AGENT_JS = (HERE / "hook_dingtalk.js").read_text(encoding="utf-8")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("pid", type=int, nargs="?")
    parser.add_argument("--seconds", type=float, default=0, help="0 表示一直运行")
    parser.add_argument("--verify-only", action="store_true", help="只打印 Hook 安装与偏移核对结果")
    args = parser.parse_args()
    if args.pid is None:
        parser.error("需要指定运行中的客户端 pid")

    try:
        session = frida.attach(args.pid)
    except Exception as exc:  # noqa: BLE001
        print(f"attach failed: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 2

    script = session.create_script(BRIDGE_JS + "\n" + AGENT_JS)

    def on_message(message, data):
        if message.get("type") == "send":
            payload = message.get("payload", {})
            print(json.dumps(payload, ensure_ascii=False), flush=True)
        else:
            print(json.dumps(message, ensure_ascii=False), flush=True)

    script.on("message", on_message)
    script.load()
    if args.verify_only:
        time.sleep(1.0)
        session.detach()
        return 0
    try:
        if args.seconds <= 0:
            while True:
                time.sleep(1)
        else:
            time.sleep(args.seconds)
    except KeyboardInterrupt:
        pass
    finally:
        session.detach()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
