// 负责回复校验、防重复状态落盘，以及通过 webhook 或本机账号发送回复。
import { readFile, writeFile, rename, stat, readdir, mkdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { containsSensitive } from './config.mjs';
import { cleanQuestion } from './messages.mjs';

export function validateReply(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > 6500) throw new Error('回复正文格式异常');
  if (containsSensitive(text)) throw new Error('回复包含疑似密钥，已阻止发送');
  return text;
}

export function replyText(draft, documents) {
  const titles = draft.sourceIds.map(id => documents.find(document => document.id === id)?.title);
  if (titles.some(title => typeof title !== 'string' || !title || title.length > 500)) throw new Error('答案来源标题异常');
  return validateReply(titles.length ? `${draft.answer}\n\n依据：${titles.join('；')}` : draft.answer);
}

export function messageKey(message, config) {
  return createHash('sha256').update(JSON.stringify([config.notebookId, message.conversationId, message.messageId])).digest('hex');
}

const MAX_MESSAGE_STATE_ENTRIES = 5000;
const SELF_SEND_STALE_MS = 120000;

async function saveState(state, path) {
  const entries = Object.entries(state);
  if (entries.length > MAX_MESSAGE_STATE_ENTRIES) {
    entries.sort((a, b) => String(a[1]?.at || '').localeCompare(String(b[1]?.at || '')));
    for (const [key] of entries.slice(0, entries.length - MAX_MESSAGE_STATE_ENTRIES)) delete state[key];
  }
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(state), { mode: 0o600 });
  await rename(temp, path);
}

async function cleanupSelfSendQueue(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const cutoff = Date.now() - SELF_SEND_STALE_MS;
  for (const entry of entries) {
    if (!entry.isFile() || !/\.(?:json|result|tmp)$/u.test(entry.name)) continue;
    const file = join(dir, entry.name);
    try {
      const info = await stat(file);
      if (info.mtimeMs < cutoff) await unlink(file);
    } catch {
      // 忽略清理失败或并发删除
    }
  }
}

async function sendSelfText(cid, content, signal) {
  const dir = process.env.DT_SELF_SEND_DIR || '/tmp/dingtalk-hook-self-send';
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await cleanupSelfSendQueue(dir);
  const id = `${Date.now()}-${process.pid}-${randomBytes(4).toString('hex')}`;
  const reqPath = join(dir, `${id}.json`);
  const tmpPath = join(dir, `${id}.tmp`);
  const resPath = join(dir, `${id}.result`);
  await writeFile(tmpPath, JSON.stringify({ cid, text: content }), { mode: 0o600 });
  await rename(tmpPath, reqPath);
  const deadline = Date.now() + 30000;
  try {
    while (Date.now() < deadline) {
      if (signal?.aborted) throw signal.reason;
      try {
        const raw = await readFile(resPath, 'utf8');
        await unlink(resPath).catch(() => {});
        try { return JSON.parse(raw); } catch { throw new Error('本机账号发送结果格式异常'); }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      await new Promise(r => setTimeout(r, 100));
    }
    throw new Error('本机账号发送超时（监控副本未响应，确认服务已启动）');
  } finally {
    await unlink(reqPath).catch(() => {});
  }
}

export async function submitReply(message, text, config, state, path, signal, request = fetch) {
  if (message.conversationId !== config.replyConversationId || !config.conversationIds.includes(message.conversationId) || !message.messageId) {
    throw new Error('发送目标不在允许范围内');
  }
  validateReply(text);
  if (typeof message.content !== 'string') throw new Error('缺少原问题正文');
  const rawQuestion = cleanQuestion(message.content);
  if (!rawQuestion) throw new Error('缺少原问题正文');
  const senderLabel = typeof message.sender === 'string'
    ? message.sender.replace(/\s+/gu, ' ').trim().slice(0, 100) : '';
  const senderMentionId = typeof message.senderMentionId === 'string' ? message.senderMentionId.trim() : '';
  const mentionId = senderMentionId && /^[A-Za-z0-9_.@-]+$/.test(senderMentionId) ? senderMentionId : '';
  const mention = config.selfReply === true
    ? (senderLabel ? `@${senderLabel} ` : '')
    : (mentionId ? `@${mentionId} ` : (senderLabel ? `@${senderLabel} ` : ''));
  const content = validateReply(`${mention}${text}`);
  const payload = { msgtype: 'text', text: { content } };
  if (mentionId) payload.at = { atUserIds: [mentionId], isAtAll: false };
  const key = messageKey(message, config);
  if (Object.hasOwn(state, key)) return { status: 'duplicate', key };
  if (signal?.aborted) throw signal.reason;
  // 先落盘再发送：崩溃或结果未知时不自动重发，避免重复回复。
  state[key] = { status: 'pending', at: new Date().toISOString() };
  await saveState(state, path);
  if (signal?.aborted) throw signal.reason;
  if (config.selfReply === true) {
    const sent = await sendSelfText(message.conversationId, content, signal);
    if (!sent || sent.ok !== true) {
      const reason = typeof sent?.error === 'string' ? sent.error.slice(0, 300) : '未知错误';
      throw new Error(`本机账号发送失败：${reason}；保留 pending 状态`);
    }
    state[key] = { status: 'submitted', at: new Date().toISOString() };
    await saveState(state, path);
    return { status: 'submitted', key, result: sent };
  }
  const url = new URL('https://oapi.dingtalk.com/robot/send');
  url.searchParams.set('access_token', config.webhookToken);
  const timestamp = String(Date.now());
  const sign = createHmac('sha256', config.webhookSecret).update(`${timestamp}\n${config.webhookSecret}`).digest('base64');
  url.searchParams.set('timestamp', timestamp);
  url.searchParams.set('sign', sign);
  const timeoutSignal = AbortSignal.timeout(60000);
  let result;
  try {
    const response = await request(url, {
      method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
    });
    if (!response.ok) throw new Error(`机器人 HTTP ${response.status}，保留 pending 状态`);
    try { result = await response.json(); } catch { throw new Error('机器人响应格式异常，保留 pending 状态'); }
  } catch (error) {
    throw new Error(String(error.message).replaceAll(config.webhookToken, '[机器人凭证已隐藏]')
        .replaceAll(config.webhookSecret, '[签名密钥已隐藏]')
        .replaceAll(sign, '[签名已隐藏]')
        .replaceAll(encodeURIComponent(sign), '[签名已隐藏]'));
  }
  if (!result || typeof result !== 'object' || result.errcode !== 0) {
    const code = Number.isSafeInteger(result?.errcode) ? result.errcode : '未知';
    const errmsg = typeof result?.errmsg === 'string'
      ? result.errmsg.replaceAll(config.webhookToken, '[机器人凭证已隐藏]')
        .replaceAll(config.webhookSecret, '[签名密钥已隐藏]')
        .replaceAll(sign, '[签名已隐藏]')
        .replaceAll(encodeURIComponent(sign), '[签名已隐藏]')
        .replace(/\b(access_token|sign|secret)=[^&\s]+/giu, '$1=[已隐藏]').slice(0, 2000)
      : '响应未提供 errmsg';
    throw new Error(`机器人未接受发送请求，错误码 ${code}，errmsg=${JSON.stringify(errmsg)}；保留 pending 状态以避免重复发送`);
  }
  state[key] = { status: 'submitted', at: new Date().toISOString() };
  await saveState(state, path);
  return { status: 'submitted', key, result };
}
