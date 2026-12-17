# 钉钉 macOS 客户端消息与会话监听 Hook 规格

## 交付文件
- `run_monitor.py`：一键可运行副本监听脚本，自动复制客户端为临时副本 `/tmp/PingDingMonitor.app`、嵌入 `dt_monitor.dylib`、重签并启动，实时打印消息/会话事件。
- `hook_original.py`：可回滚地注入原客户端包（`--apply` / `--restore` / `--status`），已在临时克隆副本验证注入和恢复。
- `ORIGINAL_HOOK_REPORT.md`：直接 hook 原客户端的尝试记录、AMFI 拒绝证据与可行方案。
- `dt_monitor.m` / `dt_monitor.dylib`：监听注入库，只读观察并写日志和结构化事件（`DT_MONITOR_EVENTS`，默认 `/tmp/dt_monitor.events.jsonl`），不修改参数。
- `listen_at_hook.mjs` / `config.jsonc` / `knowledge.mjs` / `image_support.mjs`：读取结构化事件，筛选指定群内 @ 消息（支持图片消息），使用本项目内置的知识库检索与 `qodercli` 问答逻辑生成回复；加 `--send` 才通过统一 `config.jsonc` 配置的群机器人 webhook 回复，不使用 `dws`；群机器人回复不附带 @ 提醒。`config.jsonc` 统一保存监听群、回复群、知识库与 webhook 配置；`knowledge.md`、`.message-state.json` 均在 `dingtalk-hook` 目录内，不依赖外部项目。触发“更新知识库”时，若消息回复/引用了某条消息，会提取被引用消息原文（如机器人回复中包含的原问题与回答）一并交给 AI 分析更新。
- `run_reply.py`：一键启动器，自动启动监控副本（等 `[ready]` 后）再启动回复监听，默认自动回复；`--draft` 只生成草稿；Ctrl-C 一起停止并清理。启动前会检查已有监控/监听进程，避免覆盖运行中的副本。
- `hook_dingtalk.js`：Frida 只读 Hook 脚本（仅观察参数，不修改调用）。
- `run_hooks.py`：Frida 启动器，自动拼接 ObjC bridge 并附加到指定 PID。
- `dt_probe.m` / `dt_probe.dylib`：隔离副本动态核对用诊断库。
- `runtime_verify.log`：在临时副本上的运行核对结果（15/15 `MATCH`，`[ready] all 15 hooks installed`）。

## 直接运行方式（推荐）
```bash
cd /Users/yii/code/dingtalk-hook
python3 run_monitor.py
```
1. 脚本检测到原客户端正在运行时会提示先退出原客户端（⌘Q），然后按回车继续。
2. 脚本启动 `/tmp/PingDingMonitor.app` 副本并实时打印日志；若副本需要登录，在副本窗口登录测试账号。首次启动到出现 `[ready] all 15 hooks installed` 可能需要 10–35 秒。
3. 另一个账号发送消息后，终端会出现 `[event] msg.service ...` / `[event] msg.convModel ...` / `[event] msg.convListModel ...`，包含 `cid`、消息 `messageId`/`senderId`/`text` 等。
4. 按 Ctrl-C 结束并清理副本；临时日志为 `/tmp/dt_monitor.log`，客户端 stderr 为 `/tmp/dt_monitor.child.log`。若副本异常退出，终端会打印退出信号、客户端输出尾部及崩溃报告路径。
5. 不想退出原客户端或使用独立登录态时运行 `python3 run_monitor.py --isolated-home`，在副本窗口登录测试账号即可。

## 运行验证结果
- 15/15 个目标类和方法均找到，IMP 偏移全部为 `MATCH`（见 `runtime_verify.log`）。
- 验证方式：复制 `/Applications/PingDing.app` 到临时副本，嵌入包内 `@executable_path/dt_monitor.dylib` 并 ad-hoc 重签，在隔离 HOME 下启动；`[ready] all 15 hooks installed`。
- 真实登录态副本验证：运行 45 秒，收到 4 条事件（`msg.service`、`conv.lastMessageUpdated`），进程未崩溃；验证日志已清理。
- 2026-12-16 修复：`prop_obj` 原先将任意属性 getter 返回值当 `id` 使用，接收真实消息时因非对象返回值触发 `EXC_BAD_ACCESS`（崩溃栈 `prop_obj -> objc_retain`）；已改为 KVC 读取并捕获异常，`run_monitor.py` 不再丢弃客户端 stderr。
- 原始 `/Applications/PingDing.app` 未修改、未注入。

## Hook 规格

### 消息更新链路
1. `DTMojoMessageService` `- didUpdatedNewMessagesWithCid:newMessages:` 偏移 `0x131ba50`
   - 参数：x2 `cid` NSString、x3 `newMessages` NSArray。
2. `DTConversationModel` `- messageService:didUpdatedNewMessagesWithCid:newMessages:` 偏移 `0x1c689d4`
   - 参数：x2 `messageService`、x3 `cid`、x4 `newMessages`。
3. `DTConversationListModel` `- messageService:didUpdatedNewMessagesWithCid:newMessages:` 偏移 `0x16092c0`
   - 参数：x2 `messageService`、x3 `cid`、x4 `newMessages`。
补充：协议 `DTConversationModelDelegate` 中存在对应回调定义，未在静态 ObjC 方法表中找到实现（可能为动态/Swift/其他模块）。

### 会话删除链路
5. `DTMojoConversationService` `- conversationDidDelete:` 偏移 `0x2d96ec`
   - 参数：x2 `cidOrServiceArg` 对象。
6. `DTConversationListModel` `- conversationService:didDelete:` 偏移 `0x16032a4`
   - 参数：x2 `conversationService`、x3 `cid`。

### 会话末条消息更新
7. `DTConversationListModel` `- conversationService:conversationDidUpdatedLastMessageWithId:lastMessage:newIndex:rollback:` 偏移 `0x16019d0`
   - 参数：x2 `conversationService`、x3 `cid`、x4 `lastMessage`、x5 `newIndex`(q)、x6 `rollback`(B)。

### 会话列表结构变更
8. `DTConversationListModel` `- addConversation:index:` 偏移 `0x15fe540`
   - 参数：x2 `conversation`、x3 `index`(q)。
9. `DTConversationListModel` `- updateConversation:type:index:` 偏移 `0x1600298`
   - 参数：x2 `conversation`、x3 `type`(q)、x4 `index`(q)。

### 控制器代理回调
10. `DTStreamLineListController` `- conversationListModel:didAddedConversation:index:` `0x12d6960`
11. `DTStreamLineListController` `- conversationListModel:didUpdatedConversation:type:index:` `0x12d7a24`
12. `DTStreamLineListController` `- conversationListModel:didDeleteConversation:index:` `0x12d7dd0`
13. `DTChatConversationListController` `- conversationListModel:didAddedConversation:index:` `0x1330aec`
14. `DTChatConversationListController` `- conversationListModel:didUpdatedConversation:type:index:` `0x1330be8`
15. `DTChatConversationListController` `- conversationListModel:didDisbandConversation:index:fromRemote:` `0x1331040`
16. `DTChatConversationListController` `- conversationListModel:didKickOutConversation:index:` `0x13312a4`

代理回调参数均为 x2 model、x3 conversation、后续 type/index/fromRemote；协议类型编码见静态分析记录（如 `didAddedConversation:index:` 为 `v40@0:8@16@24q32`）。

## 群内 @ 监听并调用 qodercli 回复
### 一键启动（推荐）
```bash
cd /Users/yii/code/dingtalk-hook
python3 run_reply.py          # 监控副本 + 群内 @ 自动回复
python3 run_reply.py --draft  # 只生成草稿，不发送
```
`run_reply.py` 会先启动 `run_monitor.py`，等日志出现 `[ready] all 15 hooks installed` 后再启动 `listen_at_hook.mjs`（默认带 `--send`）；按 Ctrl-C 同时停止两者并清理临时副本。若检测到已有监控副本或回复监听在运行，会拒绝启动并提示先 Ctrl-C 原进程。

### 分开启动与发现群
1. 重新启动监控以加载新版 dylib：`python3 run_monitor.py`；启动后会生成结构化事件 `/tmp/dt_monitor.events.jsonl`。
2. 发现目标群：在监控运行的前提下，将 `listenAllGroups` 设为 `true`（或运行 `node listen_at_hook.mjs --all-groups --filter-only`），另开终端运行 `node listen_at_hook.mjs --filter-only`，在目标群 @ 后从输出的 `message_accepted` 行复制 `cid`（群标题也会一并输出）。`listenAllGroups` 下监听不受 `onlyLogMatched` 和 `replyTargets` 限制，但日志过滤会关闭并仍受 `atTargets` 约束。
3. 填写 `config.jsonc` 的 `replyTargets`：它是监听与回复群的唯一配置来源，每项 `cid` 支持群 cid 或群名称（群名称来自事件里的 `conversationTitle` / `conversation.title/displayTitle`，未取到标题时暂不处理该事件，待标题补全后再处理）；如需只在 @ 指定账号时响应，再填 `atTargets`（被 @ 的账号 openId 或昵称混填，命中任一即可；留空时匹配任意带 @ 元数据的消息）。`selfAccountSenderIds` 填本机登录账号的 senderId，仅用于补全本地 isSelf 消息的发送者身份。知识库与 webhook 配置同样在 `config.jsonc` 中。
4. 仅生成草稿（不发送）：`node listen_at_hook.mjs --cid <群cid>`；确认草稿内容正常后，用 `node listen_at_hook.mjs --cid <群cid> --send` 自动回复。`replyTargets` 为数组，每项包含 `cid`、`webhookToken`、`webhookSecret`；每个群需要各自的群机器人 webhook（token 绑定单个群），可配置多个群。某项设置 `"selfReply": true` 时改用本机登录账号发送（通过监控副本 `DTMojoMessageService sendTextMessage:withCid:completionHandler:` 接口，经 `/tmp/dingtalk-hook-self-send` 文件队列桥接），此时可不填 `webhookToken`/`webhookSecret`。
5. 常用选项：`--once` 处理一条后退出；`--from-start` 从事件文件开头读取；`--filter-only` 只筛选不调用 qodercli；`--config <路径>` 指定统一配置文件（默认 `config.jsonc`）；`--cid` 可临时覆盖监听群范围。配置 `onlyLogMatched: true` 时终端日志只显示命中 `replyTargets` 的事件（`replyTargets` 全部为 cid 时启用过滤；含群名称时显示全部事件）。`config.jsonc` 包含密钥，已加入 `.gitignore`。
6. 知识库更新：白名单 `knowledgeUpdateAllowList`（发送者 ID 或昵称混填，命中任一即可）命中后发送包含“更新知识库”的群消息，系统调用 qodercli 分析消息内容并更新本地 `knowledge.md`（保留 source-id 与格式），回复中显示更新摘要；留空时禁止更新。若该消息是回复/引用另一条消息（如引用机器人的问答回复），hook 会在消息或 `messageContent` 的 `quoteContext` 中输出引用/回复相关属性（quote/reply/refer/origin/original 等），监听器会提取被引用消息原文并作为 `[被回复的消息原文]` 拼入更新材料，使原问题和原回答一起交给 AI 分析；仅提取文字内容，不改变白名单校验。钉钉客户端的引用回复实际以富文本卡片发送（`contentType=1200`，`DTMesssageContentCustomImp`）：当前消息文字位于 `attachments[].extension.replyContent/title`，被引用消息原文位于 `attachments[].extension.sourceMessageModel`（JSON，含 `content.textContent.text`）及 `markdown` 引用预览，监听器均已兼容解析。
7. 图片识别：hook 在 `messageContent` 中额外提取图片元数据（`filePath`、`url`、`mediaId`、`authMediaId`、`fileName`、`fileType`、宽高、加密图片字段、`attachments` 等，不输出原始图片数据）。钉钉富文本图片消息实际为 `DTMesssageContentCustomImp`（`contentType=3100`），`image_support.mjs` 会解析 `attachments[].extension.payload` / `payloadV2` 中的图片 `mediaId`/`authMediaId` 与宽高；消息文字（如“复制失败”）位于 `attachments[].extension.desc`，监听器会将其作为问题正文而不是只用 `[图片]`。取图顺序：本地 `filePath` → `resource_cache`/`image_res_cache` 的 mediaId MD5 缓存 → `ImageFiles` 中按 mediaId 命名的文件 → 消息时间前后 5 秒内新生成的 `ImageFiles`/`resource_cache/Temp` 图片（要求宽高与消息声明一致）；必要时下载图片直链。校验文件大小（≤20MB）和图片魔数后复制到临时目录，通过 qodercli `--attachment` 交给 Qoder AI 识别（不需要额外 OCR 小工具）。识别文本用于知识库检索和“更新知识库”材料，问答和知识库更新调用也会附带图片；临时图片处理完即清理，`--filter-only` 不下载、不调用模型。图片消息没有正文时按 `[图片]` 处理，仍需满足群与 @ 过滤条件；图片识别结果只作为知识库检索和问答的输入，回答必须引用知识库证据，不会脱离知识库单独做识图描述，知识库无相关依据时返回未找到依据。

## 使用方式
1. 使用允许调试的测试构建/签名包启动客户端，记录 PID。
2. 运行 `.venv-frida/bin/python run_hooks.py <pid>`；仅核对偏移可用 `--verify-only`。
3. 当前本机原始客户端带 Hardened Runtime 且 DevToolsSecurity 未启用，Frida attach 返回 PermissionDenied；需调试签名测试包，或在测试机启用开发者调试后进行附加。
