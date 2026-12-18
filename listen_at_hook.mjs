#!/usr/bin/env node
// 监听入口：读取监控事件流，加载配置并调度消息过滤、归档、问答与回复流程。
// 可选通过统一配置 config.jsonc 中的群机器人 webhook 或本机账号回复（不使用 dws）。
//
// 依赖同目录 run_monitor.py 启动的新版本监听（会写入 ./log/dt_monitor.events.jsonl）。
// 具体实现拆分在同目录 lib/ 目录中。

import { parseArgs } from 'node:util';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile, stat, open, unlink } from 'node:fs/promises';
import { appendFileSync, mkdirSync } from 'node:fs';
import { parseConfig, validateConfig } from './lib/config.mjs';
import { shutdownAnswerWorker } from './lib/answer_worker.mjs';
import { asStringArray, sleep } from './lib/listener/utils.mjs';
import { formatTargetLogEntry } from './lib/listener/log_format.mjs';
import { createMessageHandler } from './lib/listener/message_handler.mjs';
import { acquireSendLock } from './lib/listener/state.mjs';

const workspace = dirname(fileURLToPath(import.meta.url));

async function main() {
  const { values } = parseArgs({ options: {
    config: { type: 'string', default: resolve(workspace, 'config.jsonc') },
    events: { type: 'string', default: resolve(workspace, 'log', 'dt_monitor.events.jsonl') },
    names: { type: 'string', default: resolve(workspace, 'log', 'dt_monitor.names.jsonl') },
    images: { type: 'string', default: process.env.DT_MONITOR_IMAGES || resolve(workspace, 'log', 'dt_monitor.images.jsonl') },
    'target-log': { type: 'string', default: resolve(workspace, 'log', 'dingtalk_reply_targets.log') },
    cid: { type: 'string', multiple: true },
    'all-groups': { type: 'boolean', default: false },
    send: { type: 'boolean', default: false },
    once: { type: 'boolean', default: false },
    'filter-only': { type: 'boolean', default: false },
    'from-start': { type: 'boolean', default: false },
    'poll-ms': { type: 'string', default: '200' },
    help: { type: 'boolean', short: 'h' },
  } });

  if (values.help) {
    console.log('用法：node listen_at_hook.mjs [--cid 群cid] [--send] [--filter-only] [--once]');
    console.log('  默认监听 ./log/dt_monitor.events.jsonl（由 run_monitor.py 写入），只生成草稿；--send 才通过已配置的群机器人回复。');
    console.log('  监听范围由 config.jsonc 的 replyTargets 决定（conversation 可填会话 cid 或名称）；--cid 可临时覆盖监听范围。');
    console.log('  --all-groups 监听所有会话（用于探测会话 cid，通常配合 --filter-only）；--cid 可临时覆盖监听范围。');
    console.log('  --filter-only 只输出筛选结果，不调用 qodercli、不发送；--once 处理一条消息后退出。');
    console.log('  --from-start 从事件文件开头读取（默认只处理启动后的新事件）。');
    console.log('  --config 指定统一配置文件（默认同目录 config.jsonc）。');
    console.log('  --images 指定主动下载图片结果文件（默认 ./log/dt_monitor.images.jsonl）。');
    console.log('  --target-log 指定仅监听目标日志文件（默认 ./log/dingtalk_reply_targets.log）。');
    return;
  }

  const pollMs = Number(values['poll-ms']);
  if (!Number.isSafeInteger(pollMs) || pollMs <= 0) throw new Error('--poll-ms 必须是正整数');

  const targetLogPath = resolve(values['target-log']);
  try {
    mkdirSync(dirname(targetLogPath), { recursive: true });
    appendFileSync(targetLogPath, '');
  } catch {}
  const logTarget = (obj, timeMs = Date.now()) => {
    const line = JSON.stringify(obj);
    console.log(line);
    try {
      appendFileSync(targetLogPath, `${formatTargetLogEntry(obj, timeMs)}\n`);
    } catch {}
  };

  const unifiedConfigPath = resolve(values.config);
  let rawConfig;
  try {
    rawConfig = parseConfig(await readFile(unifiedConfigPath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`配置文件不存在：${unifiedConfigPath}`);
    throw error;
  }
  if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
    throw new Error('配置文件格式异常');
  }
  const listenerConfig = rawConfig;

  const listenAllGroups = values['all-groups'] || listenerConfig.listenAllGroups === true;
  const atTargets = asStringArray(listenerConfig.atTargets, 'atTargets');
  const selfAccountSenderIds = asStringArray(listenerConfig.selfAccountSenderIds, 'selfAccountSenderIds');
  const allowTextAtFallback = listenerConfig.allowTextAtFallback === true;

  const baseConfig = { ...validateConfig(rawConfig) };
  const autoArchiveEnabled = baseConfig.autoArchive?.enabled === true;
  const replyTargets = new Map();
  for (const target of baseConfig.replyTargets) {
    const conversation = target.conversation.trim();
    replyTargets.set(conversation, {
      conversation,
      selfReply: target.selfReply === true,
      webhookToken: target.webhookToken,
      webhookSecret: target.webhookSecret,
    });
  }
  if (values.send && replyTargets.size === 0) {
    throw new Error('使用 --send 必须在 config.jsonc 配置 replyTargets');
  }
  const listenTargets = listenAllGroups
    ? []
    : values.cid?.length
      ? asStringArray(values.cid, '--cid').map(cid => ({ conversation: cid, selfReply: false }))
      : [...replyTargets.values()];
  const statePath = resolve(workspace, '.message-state.json');
  const archiveStatePath = resolve(workspace, '.archive-state.json');
  const namesPath = resolve(values.names);
  const imagesPath = resolve(values.images);

  const controller = new AbortController();
  let stopRequested = false;
  const stop = () => {
    stopRequested = true;
    controller.abort(new Error('监听已停止'));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  let lock;
  const lockPath = resolve(workspace, '.at_listener.lock');
  let acceptedCount = 0;
  const { handleLine } = createMessageHandler({
    baseConfig,
    autoArchiveEnabled,
    replyTargets,
    listenTargets,
    atTargets,
    selfAccountSenderIds,
    allowTextAtFallback,
    statePath,
    archiveStatePath,
    namesPath,
    imagesPath,
    controller,
    logTarget,
    filterOnly: values['filter-only'],
    once: values.once,
    send: values.send,
    shouldStop: () => stopRequested,
    requestStop: () => { stopRequested = true; },
    onAccepted: () => { acceptedCount += 1; },
  });

  const eventsPath = resolve(values.events);
  let offset = values['from-start'] ? 0 : await stat(eventsPath).then(s => s.size).catch(() => 0);
  let pending = Buffer.alloc(0);

  try {
    if (values.send) {
      lock = await acquireSendLock(lockPath);
    }
    console.error(`监听事件文件：${eventsPath}`);
    console.error(`模式：${values['filter-only'] ? '仅筛选' : values.send ? '草稿并自动回复' : '仅草稿，不发送'}`);
    console.error(`目标会话：${listenAllGroups ? '(所有会话)' : listenTargets.length ? listenTargets.map(target => target.conversation).join(', ') : '(未配置)'}；回复配置：${replyTargets.size ? [...replyTargets.keys()].join(', ') : '(未配置)'}`);

    while (!stopRequested && !controller.signal.aborted) {
      let info;
      try {
        info = await stat(eventsPath);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        await sleep(pollMs);
        continue;
      }
      if (info.size < offset) {
        offset = 0;
        pending = Buffer.alloc(0);
      }
      if (info.size > offset) {
        const length = info.size - offset;
        const handle = await open(eventsPath, 'r');
        try {
          const chunk = Buffer.alloc(length);
          const { bytesRead } = await handle.read(chunk, 0, length, offset);
          offset += bytesRead;
          pending = Buffer.concat([pending, chunk.subarray(0, bytesRead)]);
        } finally {
          await handle.close();
        }
        let newline;
        while (!stopRequested && !controller.signal.aborted && (newline = pending.indexOf(0x0a)) !== -1) {
          const lineBuf = pending.subarray(0, newline);
          pending = pending.subarray(newline + 1);
          const line = lineBuf.toString('utf8').trim();
          if (line) await handleLine(line);
        }
      }
      if (stopRequested || controller.signal.aborted) break;
      await sleep(pollMs);
    }
  } finally {
    shutdownAnswerWorker();
    lock?.close().catch(() => {});
    if (lock) await unlink(lockPath).catch(() => {});
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
  console.error(`监听已结束，已接受并处理 ${acceptedCount} 条 @ 消息。`);
}

main().catch(error => {
  console.error(error?.message ?? String(error));
  process.exitCode = 1;
});
