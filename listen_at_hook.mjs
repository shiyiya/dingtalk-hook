#!/usr/bin/env node
// 监听钉钉客户端 hook 输出的结构化事件，筛选群内 @ 消息，调用 qodercli 生成回答，
// 可选通过统一配置 config.jsonc 中的群机器人 webhook 回复（不使用 dws）。
//
// 依赖同目录 run_monitor.py 启动的新版本监听（会写入 ./log/dt_monitor.events.jsonl）。
// 知识库、qodercli 调用与 webhook 发送逻辑全部在本项目内（knowledge.mjs），不依赖外部项目。

import { parseArgs } from 'node:util';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile, rename, stat, open, unlink } from 'node:fs/promises';
import { appendFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import * as bot from './knowledge.mjs';
import * as imageSupport from './image_support.mjs';

const workspace = dirname(fileURLToPath(import.meta.url));

function sleep(ms) {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms));
}

function asStringArray(value, name) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.trim())) {
    throw new Error(`${name} 必须是非空字符串数组`);
  }
  return value.map(item => item.trim());
}

function attachmentText(mc) {
  const attachments = mc && Array.isArray(mc.attachments) ? mc.attachments : [];
  for (const attachment of attachments) {
    if (!attachment || typeof attachment !== 'object') continue;
    let ext = attachment.extension;
    if (typeof ext === 'string') {
      try { ext = JSON.parse(ext); } catch { ext = null; }
    }
    if (!ext || typeof ext !== 'object' || Array.isArray(ext)) continue;
    for (const key of ['replyContent', 'replyText', 'title', 'desc', 'description']) {
      if (typeof ext[key] === 'string' && ext[key].trim()) return ext[key];
    }
  }
  return '';
}

function messageText(msg) {
  if (!msg || typeof msg !== 'object') return '';
  if (typeof msg.text === 'string' && msg.text) return msg.text;
  if (typeof msg.content === 'string' && msg.content) return msg.content;
  const mc = msg.messageContent;
  if (mc && typeof mc === 'object') {
    for (const key of ['text', 'displayText', 'content', 'markdown', 'summary', 'title']) {
      if (typeof mc[key] === 'string' && mc[key]) return mc[key];
    }
    const attached = attachmentText(mc);
    if (attached) return attached;
  }
  return '';
}

function mentionEntries(value) {
  const out = [];
  const add = item => {
    if (item === null || item === undefined) return;
    if (typeof item === 'string' || typeof item === 'number') {
      const text = String(item);
      if (text) out.push(text);
      return;
    }
    if (Array.isArray(item)) {
      for (const x of item) add(x);
      return;
    }
    if (typeof item === 'object') {
      for (const [k, v] of Object.entries(item)) {
        add(k);
        add(v);
      }
    }
  };
  add(value);
  return [...new Set(out)];
}

function normalizeMentionName(name) {
  return String(name).trim().replace(/[（(][^()（）]*[)）]\s*$/u, "").trim();
}

function mentionNameMatches(entry, name) {
  const target = normalizeMentionName(name);
  return !!target && (entry === name || normalizeMentionName(entry) === target);
}

function textMentionsName(text, name) {
  if (typeof text !== "string" || !name) return false;
  const escaped = name.replace(/[.*+?^$()|[\]\\]/gu, "\\$&");
  return new RegExp(`(?:^|[\\s\\u3000])@${escaped}(?=$|[\\s\\u3000,，:：;；。.!！?？)])`, "u").test(text);
}

function isAtMe(msg, text, atTargets, allowTextAtFallback) {
  const entries = mentionEntries(msg?.atOpenIds);
  if (atTargets.length) {
    if (entries.length > 0) {
      return entries.some(entry => atTargets.some(target => mentionNameMatches(entry, target)));
    }
    if (atTargets.some(target => textMentionsName(text, target))) return true;
  } else if (entries.length > 0) {
    return true;
  }
  if (allowTextAtFallback) return /(?:^|[\s\u3000])@[^\s@]/u.test(text);
  return false;
}

function quotedSenderNames(msg) {
  const names = new Set();
  const add = value => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim().replace(/^@/u, '');
    if (!trimmed) return;
    names.add(trimmed);
    const normalized = normalizeMentionName(trimmed);
    if (normalized) names.add(normalized);
  };
  const attachments = Array.isArray(msg?.messageContent?.attachments) ? msg.messageContent.attachments : [];
  for (const attachment of attachments) {
    let ext = attachment?.extension;
    if (typeof ext === 'string') {
      try { ext = JSON.parse(ext); } catch { ext = null; }
    }
    if (!ext || typeof ext !== 'object' || Array.isArray(ext)) continue;
    add(ext.sourceNick);
    add(ext.sourceName);
    if (typeof ext.markdown === 'string') {
      for (const line of ext.markdown.split('\n').slice(0, 3)) {
        const matched = line.match(/^\s*>\s*#{1,6}\s*@?([^\n]+)$/u);
        if (!matched) continue;
        add(matched[1].trim());
        break;
      }
    }
  }
  return names;
}

function isQuoteAutoMentionOnly(msg, text, atTargets) {
  const quotedNames = quotedSenderNames(msg);
  if (!quotedNames.size || !atTargets.length) return false;
  const isQuoted = value => [...quotedNames].some(name => mentionNameMatches(value, name));
  const entries = mentionEntries(msg?.atOpenIds);
  if (entries.length > 0) {
    const matched = entries.filter(entry => atTargets.some(target => mentionNameMatches(entry, target)));
    return matched.length > 0 && matched.every(isQuoted);
  }
  const matched = atTargets.filter(target => textMentionsName(text, target));
  return matched.length > 0 && matched.every(isQuoted);
}

function looksLikeGeneratedReply(text) {
  return typeof text === 'string' &&
    text.includes('\n\n问题：') &&
    text.includes('\n\n--------------------\n\n');
}

const TECHNICAL_COMMAND = /`[^`]+`|(?<![\w:/])\/[a-z][\w-]*(?=\s|$)|\b[a-z][\w.-]*[^\n]{0,256}[ \t]+--[a-z][\w-]*|\b(?:sudo|bash|sh|python3?|pip3?|npm|npx|pnpm|yarn|git|docker|kubectl|curl|wget|uv|opencode|qoder|ollama|systemctl|chmod|export|source)\s+\S+|\b(?:ctrl|alt|cmd|shift)\s*[+\uff0b ]?\s*(?:[a-z0-9]|[\u2190-\u2193\u2b05-\u2b07])/iu;

function matchReplyTarget(cid, title, targets) {
  if (!targets.length) return { status: 'match', target: null };
  const byCid = targets.find(target => target.cid === cid);
  if (byCid) return { status: 'match', target: byCid };
  const name = typeof title === 'string' ? title.trim() : '';
  if (!name) return { status: 'pending-title' };
  const byName = targets.find(target => target.cid === name);
  if (byName) return { status: 'match', target: byName };
  return { status: 'skip' };
}

function eventMessageKey(cid, msg, text) {
  const rawId = msg?.messageId;
  const id = rawId !== undefined && rawId !== null && String(rawId) !== '0' ? String(rawId) : '';
  const localId = msg?.localId ? String(msg.localId) : '';
  if (localId) return `${cid}\u0000local:${localId}`;
  if (id) return `${cid}\u0000${id}`;
  return `${cid}\u0000hash:${createHash('sha256').update(JSON.stringify([
    msg?.senderId ?? null, msg?.createdAtMsec ?? null, text, msg?.messageType ?? null,
  ])).digest('hex')}`;
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

async function acquireSendLock(lockPath) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(lockPath, 'wx', 0o600);
      try {
        await handle.writeFile(String(process.pid));
      } catch (error) {
        await handle.close().catch(() => {});
        await unlink(lockPath).catch(() => {});
        throw error;
      }
      return handle;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let stale = false;
      try {
        const info = await stat(lockPath);
        const raw = (await readFile(lockPath, 'utf8')).trim();
        const pid = /^\d+$/u.test(raw) ? Number(raw) : 0;
        stale = pid > 0 ? !processAlive(pid) : Date.now() - info.mtimeMs > 10000;
      } catch (readError) {
        if (readError.code === 'ENOENT') continue;
        stale = false;
      }
      if (!stale) throw new Error('发送锁已存在：请先确认没有另一个发送监听进程运行，不要重复启动');
      try {
        await unlink(lockPath);
      } catch (unlinkError) {
        if (unlinkError.code !== 'ENOENT') throw unlinkError;
      }
    }
  }
  throw new Error('无法获取发送锁：锁状态持续变化，请稍后重试');
}

async function readState(path) {
  try {
    const state = JSON.parse(await readFile(path, 'utf8'));
    if (!state || typeof state !== 'object' || Array.isArray(state)) {
      throw new Error('消息去重状态文件格式异常');
    }
    return state;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

async function readSenderIdentityMap(namesPath) {
  const map = new Map();
  let text;
  try {
    text = await readFile(namesPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return map;
    throw error;
  }
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const entry = JSON.parse(trimmed);
      if (!entry || typeof entry.senderId !== 'string') continue;
      const current = map.get(entry.senderId) || { name: '', mentionId: '' };
      if (typeof entry.name === 'string' && entry.name.trim()) current.name = entry.name.trim();
      if (typeof entry.mentionId === 'string' && entry.mentionId.trim()) current.mentionId = entry.mentionId.trim();
      map.set(entry.senderId, current);
    } catch {
      // 忽略尚未写完整的行
    }
  }
  return map;
}

const senderIdentityCache = new Map();

async function lookupSenderIdentity(namesPath, senderId, timeoutMs = 1500) {
  if (!senderId || senderId === '0') return { name: '', mentionId: '' };
  if (senderIdentityCache.has(senderId)) return senderIdentityCache.get(senderId);
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const map = await readSenderIdentityMap(namesPath);
    const identity = map.get(senderId);
    if (identity && identity.name && identity.mentionId) {
      senderIdentityCache.set(senderId, identity);
      return identity;
    }
    if (Date.now() >= deadline) {
      const resolved = identity || { name: '', mentionId: '' };
      if (resolved.name) senderIdentityCache.set(senderId, resolved);
      return resolved;
    }
    await sleep(100);
  }
}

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
    console.log('  监听群由 config.jsonc 的 replyTargets 决定（cid 可填群 cid 或群名称）；--cid 可临时覆盖监听范围。');
    console.log('  --all-groups 监听所有群（用于探测群 cid，通常配合 --filter-only）；--cid 可临时覆盖监听范围。');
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
  } catch {}
  const logTarget = obj => {
    const line = JSON.stringify(obj);
    console.log(line);
    try {
      appendFileSync(targetLogPath, `${line}\n`);
    } catch {}
  };

  const unifiedConfigPath = resolve(values.config);
  let rawConfig;
  try {
    rawConfig = bot.parseConfig(await readFile(unifiedConfigPath, 'utf8'));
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

  const baseConfig = { ...bot.validateConfig(rawConfig) };
  const autoArchiveEnabled = baseConfig.autoArchive?.enabled === true;
  const replyTargets = new Map();
  for (const target of baseConfig.replyTargets) {
    const cid = target.cid.trim();
    replyTargets.set(cid, {
      cid,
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
      ? asStringArray(values.cid, '--cid').map(cid => ({ cid, selfReply: false }))
      : [...replyTargets.values()];
  const statePath = resolve(workspace, '.message-state.json');
  const archiveStatePath = resolve(workspace, '.archive-state.json');
  let archiveState = null;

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
  let state = null;
  const titleByCid = new Map();
  const seenAccepted = new Set();
  const ignored = new Set();
  const sentTexts = [];
  let acceptedCount = 0;

  async function getArchiveState() {
    if (!archiveState) archiveState = await readState(archiveStatePath);
    return archiveState;
  }

  async function recordArchiveResult(key, result) {
    const stateObject = await getArchiveState();
    stateObject[createHash('sha256').update(key).digest('hex')] = {
      status: result.archived ? 'archived' : 'skipped',
      at: new Date().toISOString(),
    };
    const entries = Object.entries(stateObject)
      .sort((a, b) => String(a[1]?.at || '').localeCompare(String(b[1]?.at || '')));
    while (entries.length > 1000) {
      const [oldKey] = entries.shift();
      delete stateObject[oldKey];
    }
    const temp = `${archiveStatePath}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify(stateObject), { mode: 0o600 });
    await rename(temp, archiveStatePath);
  }

  async function handleArchiveCandidate({
    cid, title, messageId, text, quotedText, key, senderId, senderName,
    occurredAt, imageInfos, hasImages, effectiveConfig,
  }) {
    const senderLabel = senderName || senderId;
    if (values['filter-only']) {
      logTarget({
        type: 'archive_candidate', cid, title, messageId, sender: senderLabel,
        quotedLength: quotedText.length, replyLength: text.length,
        ...(hasImages ? { imageCount: imageInfos.length } : {}),
      });
      return { handled: true };
    }
    const stateKey = createHash('sha256').update(key).digest('hex');
    const currentState = await getArchiveState();
    if (Object.hasOwn(currentState, stateKey)) return { handled: true };
    logTarget({
      type: 'archive_candidate', cid, title, messageId, sender: senderLabel,
      quotedLength: quotedText.length, replyLength: text.length,
      ...(hasImages ? { imageCount: imageInfos.length } : {}),
    });
    const logResult = async result => {
      logTarget({
        type: 'knowledge_archive', cid, groupTitle: title, messageId,
        sender: senderLabel, ...(hasImages ? { imageCount: imageInfos.length } : {}), ...result,
      });
      await recordArchiveResult(key, result).catch(error => {
        console.error(`归档状态保存失败：${JSON.stringify(bot.redactLog(String(error?.message ?? error), baseConfig)).slice(0, 300)}`);
      });
    };
    if (text.length > 6000) {
      await logResult({ archived: false, reason: '人工答复正文超过 6000 字符' });
      return { handled: true };
    }
    if (bot.containsSensitive(`${quotedText}\n${text}`)) {
      await logResult({ archived: false, reason: '内容包含疑似密钥，已跳过归档' });
      return { handled: true };
    }
    let imageResult = { paths: [], errors: [], cleanup: async () => {} };
    let imageText = '';
    try {
      if (hasImages) {
        try {
          imageResult = await imageSupport.resolveImages(imageInfos, controller.signal, {
            anchorMs: occurredAt,
            messageId,
            imagesPath: resolve(values.images),
          });
        } catch (error) {
          if (controller.signal.aborted) throw error;
          imageResult.errors.push(String(error?.message ?? error).slice(0, 200));
        }
        for (const err of imageResult.errors) {
          console.error(`归档图片读取失败：${bot.redactLog(err, effectiveConfig).slice(0, 300)}`);
        }
        if (imageResult.paths.length) {
          try {
            const recognized = await bot.describeImages(imageResult.paths, effectiveConfig, controller.signal);
            imageText = [recognized.description, recognized.text].filter(Boolean).join('\n');
          } catch (error) {
            if (controller.signal.aborted) throw error;
            console.error(`归档图片识别失败：${bot.redactLog(String(error?.message ?? error), effectiveConfig).slice(0, 300)}`);
          }
        }
      }
      const result = await bot.archiveKnowledge({
        question: quotedText,
        reply: text,
        groupTitle: title,
        occurredAt,
        sender: senderLabel,
      }, effectiveConfig, controller.signal, { attachments: imageResult.paths, imageText });
      await logResult(result);
      return { handled: result.archived === true || result.duplicate === true };
    } catch (error) {
      if (controller.signal.aborted) throw error;
      console.error(`知识库自动归档失败：${JSON.stringify(bot.redactLog(String(error?.message ?? error), baseConfig)).slice(0, 500)}`);
      return { handled: false };
    } finally {
      await imageResult.cleanup();
    }
  }

  async function handleMessage(msg, event) {
    if (!msg || typeof msg !== 'object') return;
    const cid = String(msg.conversationId || event.cid || '');
    if (!cid) return;
    const eventTitle = event.conversation
      ? (event.conversation.title || event.conversation.displayTitle)
      : event.conversationTitle;
    if (eventTitle) titleByCid.set(cid, String(eventTitle));
    const title = titleByCid.get(cid) || (typeof eventTitle === 'string' ? eventTitle : '');
    const imageInfos = imageSupport.extractImageInfos(msg);
    const hasImages = imageInfos.length > 0;
    const customTitle = hasImages && typeof msg.extension?.biz_custom_title === 'string'
      ? msg.extension.biz_custom_title : '';
    const rawText = messageText(msg) || customTitle;
    const text = rawText || (hasImages ? '[图片]' : '');
    if (!text && !hasImages) return;

    const key = eventMessageKey(cid, msg, text);
    if (ignored.has(key) || seenAccepted.has(key)) return;

    const matched = matchReplyTarget(cid, title, listenTargets);
    if (matched.status === 'pending-title') return;
    if (matched.status !== 'match') {
      ignored.add(key);
      return;
    }

    const quotedText = autoArchiveEnabled ? bot.extractQuotedMessageText(msg) : '';
    const atMe = isAtMe(msg, text, atTargets, allowTextAtFallback);
    const quoteAutoMention = autoArchiveEnabled && atMe && !!quotedText
      && isQuoteAutoMentionOnly(msg, text, atTargets);
    if (looksLikeGeneratedReply(rawText) || sentTexts.some(t => text.includes(t))) {
      ignored.add(key);
      return;
    }
    let senderId = msg.senderId !== undefined && msg.senderId !== null ? String(msg.senderId) : '';
    if (msg.isSelf === true && (!senderId || senderId === '0') && selfAccountSenderIds.length) {
      senderId = selfAccountSenderIds[0];
    }
    const identity = await lookupSenderIdentity(resolve(values.names), senderId);
    let senderName = typeof msg.senderName === 'string' ? msg.senderName.trim() : '';
    if (!senderName) senderName = identity.name;

    // 与 redzone-poller 主模式一致：人工引用回复、含具体技术命令/快捷键或 @ 机器人的消息都先判断归档。
    const archiveCandidate = autoArchiveEnabled
      && (!!quotedText || TECHNICAL_COMMAND.test(text) || atMe);
    if (archiveCandidate) {
      const createdAt = Number(msg.createdAtMsec);
      const occurredAt = Number.isFinite(createdAt) && createdAt > 0 ? createdAt : (Number(event.ts) || Date.now());
      const messageId = key.split('\u0000')[1];
      const effectiveConfig = {
        ...baseConfig,
        conversationIds: [cid],
        replyConversationId: cid,
      };
      seenAccepted.add(key);
      const archiveOutcome = await handleArchiveCandidate({
        cid, title, messageId, text, quotedText, key, senderId, senderName,
        occurredAt, imageInfos, hasImages, effectiveConfig,
      });
      if (archiveOutcome?.handled) {
        if (values.once) stopRequested = true;
        return;
      }
      if (!atMe || quoteAutoMention) {
        ignored.add(key);
        if (values.once) stopRequested = true;
        return;
      }
    } else if (!atMe || quoteAutoMention) {
      ignored.add(key);
      return;
    }

    seenAccepted.add(key);
    const createdAt = Number(msg.createdAtMsec);
    const occurredAt = Number.isFinite(createdAt) && createdAt > 0 ? createdAt : (Number(event.ts) || Date.now());
    const messageId = key.split('\u0000')[1];
    let contentText = rawText;
    if (hasImages) {
      if (!contentText) contentText = '[图片]';
      else if (!/\[图片(?:消息)?\]/u.test(contentText)) contentText = `${contentText} [图片]`;
    } else if (!contentText) {
      contentText = text;
    }
    const message = {
      conversationId: cid,
      messageId,
      content: contentText,
      sender: senderName || senderId,
      senderId,
      senderMentionId: identity.mentionId || '',
      occurredAt,
      conversationTitle: title,
      hasImage: hasImages,
      raw: msg,
    };
    const effectiveConfig = {
      ...baseConfig,
      conversationIds: [cid],
      replyConversationId: matched.target ? cid : '',
    };

    const question = bot.questionFrom(message, effectiveConfig, Date.now(), reason => {
      logTarget({
        type: 'message_skipped', cid, title, messageId: message.messageId,
        contentType: typeof message.content, reason,
      });
    });
    if (!question) return;

    acceptedCount += 1;
    logTarget({
      type: 'message_accepted', cid, title, messageId: message.messageId,
      sender: message.sender, question,
      ...(hasImages ? { imageCount: imageInfos.length } : {}),
      atOpenIds: mentionEntries(msg.atOpenIds),
    });

    if (values['filter-only']) {
      if (values.once) stopRequested = true;
      return;
    }

    let imageResult = { paths: [], errors: [], cleanup: async () => {} };
    let imageText = '';
    let imageDescription = '';
    if (hasImages) {
      try {
        imageResult = await imageSupport.resolveImages(imageInfos, controller.signal, {
          anchorMs: occurredAt,
          messageId: message.messageId,
          imagesPath: resolve(values.images),
        });
      } catch (error) {
        if (controller.signal.aborted) throw error;
        imageResult.errors.push(String(error?.message ?? error).slice(0, 200));
      }
      for (const err of imageResult.errors) {
        console.error(`图片读取失败：${bot.redactLog(err, effectiveConfig).slice(0, 300)}`);
      }
      if (imageResult.paths.length) {
        try {
          const recognized = await bot.describeImages(imageResult.paths, effectiveConfig, controller.signal);
          imageText = [recognized.description, recognized.text].filter(Boolean).join('\n');
          imageDescription = recognized.description;
        } catch (error) {
          if (controller.signal.aborted) throw error;
          console.error(`图片识别失败：${bot.redactLog(String(error?.message ?? error), effectiveConfig).slice(0, 300)}`);
        }
        logTarget({
          type: 'image_resolved', cid, messageId: message.messageId,
          count: imageResult.paths.length, recognized: !!imageText,
        });
      }
    }

    try {
      const documents = await bot.loadKnowledge(effectiveConfig, controller.signal);
      const draft = await bot.answerQuestion(
        question, documents, effectiveConfig, controller.signal, undefined, imageResult.paths, imageText,
      );
      const reply = bot.replyText(draft, documents);
      const draftLog = {
        type: 'draft', cid, title, messageId: message.messageId, sender: message.sender,
        ...(hasImages ? { imageCount: imageResult.paths.length, imageDescription } : {}),
        question, ...draft, text: reply,
      };
      logTarget(draftLog);

      if (!draftLog.supported) {
        logTarget({
          type: 'send_skipped', cid, messageId: message.messageId,
          reason: '没有找到知识库依据，不回复',
        });
        if (values.once) stopRequested = true;
        return;
      }

      if (values.send) {
        const target = replyTargets.get(cid)
          || (matched.target && replyTargets.get(matched.target.cid))
          || (title && replyTargets.get(title.trim()))
          || null;
        if (target) {
          if (!state) state = await readState(statePath);
          const sendConfig = {
            ...effectiveConfig,
            replyConversationId: cid,
            selfReply: target.selfReply === true,
            webhookToken: target.webhookToken,
            webhookSecret: target.webhookSecret,
          };
          sentTexts.push(reply);
          if (sentTexts.length > 30) sentTexts.shift();
          const sent = await bot.submitReply(
            message, reply, sendConfig, state, statePath, controller.signal, fetch,
          );
          logTarget({
            type: 'send_submitted', cid, messageId: message.messageId, status: sent.status,
          });
        } else {
          logTarget({
            type: 'send_skipped', messageId: message.messageId,
            reason: `消息所在群 cid=${cid} 不在 replyTargets 中`,
          });
        }
      }
      if (values.once) stopRequested = true;
    } finally {
      await imageResult.cleanup();
    }
  }

  async function handleLine(line) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      console.log(JSON.stringify({ type: 'event_parse_error', lineLength: line.length }));
      return;
    }
    if (!event || typeof event !== 'object') return;
    if (event.conversation && typeof event.conversation === 'object') {
      const c = event.conversation.conversationId || event.cid;
      const t = event.conversation.title || event.conversation.displayTitle;
      if (c && t) titleByCid.set(String(c), String(t));
    }
    if (event.conversationTitle && event.cid) {
      titleByCid.set(String(event.cid), String(event.conversationTitle));
    }
    if (event.kind === 'conv.lastMessageUpdated') {
      const last = event.lastMessage;
      if (!last || typeof last !== 'object' || last.isSelf !== true) return;
      if (!last.messageId || (!last.text && !last.content)) return;
      const msg = { ...last, conversationId: last.conversationId || event.cid };
      if (stopRequested || controller.signal.aborted) return;
      try {
        await handleMessage(msg, event);
      } catch (error) {
        if (!controller.signal.aborted) {
          console.error(`本条消息未完成处理：${JSON.stringify(bot.redactLog(String(error?.message ?? error), baseConfig))}`);
        }
      }
      return;
    }
    if (event.kind !== 'msg.service' && event.kind !== 'msg.convModel' && event.kind !== 'msg.convListModel') return;
    const messages = Array.isArray(event.messages) ? event.messages : [];
    for (const msg of messages) {
      if (stopRequested || controller.signal.aborted) break;
      try {
        await handleMessage(msg, event);
      } catch (error) {
        if (controller.signal.aborted) break;
        console.error(`本条消息未完成处理：${JSON.stringify(bot.redactLog(String(error?.message ?? error), baseConfig))}`);
      }
      if (stopRequested) break;
    }
  }

  const eventsPath = resolve(values.events);
  let offset = values['from-start'] ? 0 : await stat(eventsPath).then(s => s.size).catch(() => 0);
  let pending = Buffer.alloc(0);

  try {
    if (values.send) {
      lock = await acquireSendLock(lockPath);
    }
    console.error(`监听事件文件：${eventsPath}`);
    console.error(`模式：${values['filter-only'] ? '仅筛选' : values.send ? '草稿并自动回复' : '仅草稿，不发送'}`);
    console.error(`目标群：${listenAllGroups ? '(所有群)' : listenTargets.length ? listenTargets.map(target => target.cid).join(', ') : '(未配置)'}；回复配置：${replyTargets.size ? [...replyTargets.keys()].join(', ') : '(未配置)'}`);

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
    bot.shutdownAnswerWorker?.();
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
