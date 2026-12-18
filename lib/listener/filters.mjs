// 负责消息文本提取、@/引用/机器人回复判断、会话目标匹配与消息身份生成。
import { createHash } from 'node:crypto';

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

export function messageText(msg) {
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

export function mentionEntries(value) {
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

export function isAtMe(msg, text, atTargets, allowTextAtFallback) {
  const entries = mentionEntries(msg?.atOpenIds);
  if (atTargets.length) {
    if (entries.length > 0) {
      return entries.some(entry => atTargets.some(target => mentionNameMatches(entry, target)));
    }
    return allowTextAtFallback && atTargets.some(target => textMentionsName(text, target));
  }
  if (entries.length > 0) return true;
  return allowTextAtFallback && /(?:^|[\s\u3000])@[^\s@]/u.test(text);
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

export function isQuoteAutoMentionOnly(msg, text, atTargets) {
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

export function looksLikeGeneratedReply(text) {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (/\n\n依据：[^\n]+$/u.test(trimmed)) return true;
  return /^(?:@[^\n]*?)?(?:\s+)?知识库暂无直接依据[，,]\s*(?:以下(?:为|是)通用分析参考)?[：:]/u.test(trimmed);
}

export const TECHNICAL_COMMAND = /`[^`]+`|(?<![\w:/])\/[a-z][\w-]*(?=\s|$)|\b[a-z][\w.-]*[^\n]{0,256}[ \t]+--[a-z][\w-]*|\b(?:sudo|bash|sh|python3?|pip3?|npm|npx|pnpm|yarn|git|docker|kubectl|curl|wget|uv|opencode|qoder|ollama|systemctl|chmod|export|source)\s+\S+|\b(?:ctrl|alt|cmd|shift)\s*[+\uff0b ]?\s*(?:[a-z0-9]|[\u2190-\u2193\u2b05-\u2b07])/iu;

export function eventConversationTitle(event, cid) {
  const conv = event && event.conversation && typeof event.conversation === 'object'
    ? event.conversation : null;
  if (conv) {
    const convCid = conv.conversationId ? String(conv.conversationId) : '';
    const targetCid = cid ? String(cid) : '';
    if (convCid && targetCid && convCid !== targetCid) return '';
    const title = conv.title || conv.displayTitle;
    if (title) return String(title);
  }
  return typeof event?.conversationTitle === 'string' ? event.conversationTitle : '';
}

export function matchReplyTarget(cid, title, targets) {
  if (!targets.length) return { status: 'match', target: null };
  const byCid = targets.find(target => target.conversation === cid);
  if (byCid) return { status: 'match', target: byCid };
  const name = typeof title === 'string' ? title.trim() : '';
  if (!name) return { status: 'pending-title' };
  const byName = targets.find(target => target.conversation === name);
  if (byName) return { status: 'match', target: byName };
  return { status: 'skip' };
}

export function messageIdentity(cid, msg, text) {
  const rawId = msg?.messageId;
  const id = rawId !== undefined && rawId !== null && String(rawId) !== '0' && String(rawId) !== '' ? String(rawId) : '';
  const localId = msg?.localId ? String(msg.localId) : '';
  const hash = createHash('sha256').update(JSON.stringify([
    msg?.senderId ?? null, msg?.createdAtMsec ?? null, text, msg?.messageType ?? null,
  ])).digest('hex');
  const key = localId ? `${cid}\u0000local:${localId}` : id ? `${cid}\u0000${id}` : `${cid}\u0000hash:${hash}`;
  const messageId = id || (localId ? `local:${localId}` : `hash:${hash}`);
  return { key, messageId };
}
