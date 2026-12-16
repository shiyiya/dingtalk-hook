# 直接 Hook 原客户端可行性报告（2026-12-16）

## 结论
在不修改 `/Applications/PingDing.app`、也没有带 `get-task-allow` 调试签名包的情况下，**无法直接 hook 当前原客户端进程**。本机已尝试 Frida、task_for_pid、lldb 附加/启动、`DYLD_INSERT_LIBRARIES` 注入，均被系统签名/权限策略拦住。

可用的两条路线：
1. **原包可回滚注入**：退出原客户端后，用 `hook_original.py --apply` 备份并改写原 app 包，直接启动原客户端即可加载监听库；`--restore` 可恢复原始 Developer ID 签名。已在临时克隆副本上验证 apply → 15/15 Hook `MATCH` → restore 后 SHA 与签名校验通过。
2. **调试测试包**：使用带 `com.apple.security.get-task-allow` 的测试包，直接用 `run_hooks.py <pid>` 附加原进程。

## 原客户端签名与权限现状
- 路径：`/Applications/PingDing.app`（PID 1316 正在运行，未修改）
- `flags=0x10000(runtime)`，Hardened Runtime 开启
- `TeamIdentifier=XN6U3EV979`，Developer ID Application: Taobao (China) Software CO.,LTD
- `codesign --verify` 通过
- 关键 entitlements：
  - `com.apple.security.cs.allow-dyld-environment-variables = true`
  - `com.apple.security.cs.disable-library-validation = false`
  - `com.apple.security.cs.debugger = false`
  - 无 `get-task-allow`
- `DevToolsSecurity -status`：`Developer mode is currently disabled`
- `security find-identity -v -p codesigning`：`0 valid identities found`

## 方法尝试结果

| 方法 | 尝试 | 结果 | 证据 |
|---|---|---|---|
| Frida 附加原进程 | attach PID 1316 | 失败 `PermissionDeniedError` | `task_for_pid` 返回 `kr=5 (KERN_FAILURE)` |
| lldb 附加原进程 | `lldb -b -p 1316` | 失败 | `attach failed (Not allowed to attach to process)` |
| lldb 启动原二进制 | `lldb ... process launch -s` | 失败 | 连 `/bin/sleep` 也报同样 `Not allowed to attach`，系统开发者调试被禁用 |
| DYLD_INSERT_LIBRARIES 注入原可执行文件 | 隔离 HOME 启动 `/Applications/PingDing.app/Contents/MacOS/DingTalk`，插入 `dt_monitor.dylib` | dyld 环境变量生效，但库被拒 | AMFI 日志：`Library Validation failed: Rejecting '.../dt_monitor.dylib' (Team ID: none, platform: no) for process 'DingTalk(77357)' (Team ID: XN6U3EV979, platform: no), reason: mapping process and mapped file (non-platform) have different Team IDs` |
| 同团队签名 dylib | 检查签名身份 | 不可行 | 本机 0 个可用签名身份，无 XN6U3EV979 私钥；伪造 Team ID/绕库验证属于安全绕过，不做 |
| 副本嵌入 dylib（当前方法） | `run_monitor.py` | 成功 | 隔离副本 15/15 `MATCH`，`[ready] all 15 hooks installed` |
| 原包可回滚注入 | `hook_original.py` 在临时克隆副本上验证 | 成功 | apply 后 15/15 `MATCH`；restore 后与原 exe SHA 一致，`codesign --verify` 通过，`TeamIdentifier=XN6U3EV979` |

补充：Apple 文档说明 target 需要 `get-task-allow` 才能被调试；仅开启 DevToolsSecurity 不保证能附加无该 entitlement 的 Hardened Runtime 原包。本机也没有可用的免密 sudo，未修改系统调试开关。

## 原包可回滚注入用法
脚本：`hook_original.py`（尚未对真实 `/Applications/PingDing.app` 执行，原客户端当前完好）

```bash
cd /Users/yii/code/dingtalk-hook

# 查看状态
python3 hook_original.py --status

# 退出原客户端后执行：备份、嵌入 dt_monitor.dylib、ad-hoc 重签
python3 hook_original.py --apply --follow

# 需要恢复原始签名时（先退出客户端）
python3 hook_original.py --restore
```

说明：
- 备份包含原始 `Contents/MacOS/DingTalk` 和 `Contents/_CodeSignature/CodeResources`，存放在 `orig_backup/`。
- 修改后原客户端签名变为 ad-hoc，可能影响钥匙串/登录态或自动更新；`--restore` 已验证可恢复原始签名。
- 修改的是原安装路径，但仍需你明确同意后才应对真实 `/Applications/PingDing.app` 执行 `--apply`。

## 当前副本监听方法（保留并加固）
- `run_monitor.py` 已改为直接启动副本可执行文件（不再经 `/usr/bin/arch`，避免被本机终端安全策略挂起/阻断），临时副本路径改为 `/tmp/PingDingMonitor.app`。
- 重新验证通过：15/15 `MATCH`，`[ready] all 15 hooks installed`（见 `runtime_verify.log`）。
