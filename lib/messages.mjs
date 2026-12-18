// 负责清洗消息中的问题文本，以及提取被引用消息的正文。
import { containsSensitive } from './config.mjs';

export function cleanQuestion(content) {
  return content.replace(/^(?:@[^\s@()[\]（）]+(?:\([^()\r\n]*\)|（[^（）\r\n]*）)\s*|@[^\s@()[\]（）]+(?:\s+|$))+/u, '')
    .replace(/\[图片消息\]\(mediaId=[^)\r\n]+\)/gu, '[图片]').trim();
}

export function questionFrom(message, config, now = Date.now(), onSkip) {
  const skip = reason => { onSkip?.(reason); return null; };
  if (!config.conversationIds.includes(message.conversationId)) return skip('非白名单群');
  if (!message.messageId) return skip('缺少稳定消息 ID');
  if (typeof message.content !== 'string') return skip('正文不是字符串或缺少正文');
  if (message.content.length > 4000) return skip('正文超过 4000 字符');
  if (typeof message.occurredAt === 'number' && now - message.occurredAt > config.maxMessageAgeMs) return skip('消息已过期');
  let question = cleanQuestion(message.content);
  if (!question && message.hasImage) question = '[图片]';
  if (!question) return skip('去掉提及后正文为空');
  if (!message.hasImage && /^(你好|您好|hi|hello|测试|监听测试)[!！。.\s]*$/iu.test(question)) return skip('仅问候或测试文字');
  if (containsSensitive(question)) return skip('正文包含疑似密钥');
  return question;
}

const QUOTE_CONTENT_KEYS = new Set([
  'text', 'content', 'displaytext', 'markdown', 'summary', 'title', 'desc', 'description',
  'plaintext', 'textcontent', 'replycontent', 'replytext', 'sourcecontent', 'sourcetext', 'quotemessage',
  'quotecontent', 'quotetext', 'origincontent', 'origintext', 'originalcontent', 'originaltext',
  'biz_custom_title', 'biz_custom_desc', 'biz_custom_content',
  'quote', 'quoted', 'reply', 'replied', 'refer', 'reference', 'origin', 'original', 'source',
]);

function tryParseQuotedJson(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || text.length > 20000 || !['{', '['].includes(text[0])) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function isQuoteRelatedKey(key) {
  return typeof key === 'string' && /(?:quote|reply|refer|origin|original|source|parent|thread|citation|context|history|relate|root)|(?:^|_)[Rr]ef(?![a-z])|[a-z0-9][Rr]ef(?:[A-Z_]|$)/u.test(key);
}

function collectQuotedText(node, depth, ctx, skipMessageId) {
  if (!node || typeof node !== 'object' || depth > 8) return;
  if (Array.isArray(node)) {
    for (const item of node.slice(0, 20)) collectQuotedText(item, depth + 1, ctx, skipMessageId);
    return;
  }
  if (skipMessageId && node.messageId !== undefined && node.messageId !== null
    && String(node.messageId) === skipMessageId) return;

  const localTexts = [];
  const parsedChildren = [];
  for (const [key, value] of Object.entries(node)) {
    if (!QUOTE_CONTENT_KEYS.has(key.toLowerCase())) continue;
    if (typeof value === 'string' && value.trim()) {
      const parsed = tryParseQuotedJson(value);
      if (parsed) parsedChildren.push(parsed);
      else localTexts.push(value);
    } else if (value instanceof String && String(value).trim()) {
      localTexts.push(String(value));
    }
  }
  for (const text of localTexts) ctx.items.push(text);
  for (const parsed of parsedChildren) collectQuotedText(parsed, depth + 1, ctx, skipMessageId);

  for (const [key, value] of Object.entries(node)) {
    const lower = key.toLowerCase();
    if (typeof value === 'string') {
      if (isQuoteRelatedKey(key)) {
        const parsed = tryParseQuotedJson(value);
        if (parsed) collectQuotedText(parsed, depth + 1, ctx, skipMessageId);
      }
      continue;
    }
    if (!value || typeof value !== 'object') continue;
    const isContentKey = QUOTE_CONTENT_KEYS.has(lower);
    const isContainer = ['messagecontent', 'extension', 'privateextension', 'attachments',
      'dingmessage', 'localextras'].includes(lower);
    if (isContentKey || isContainer || isQuoteRelatedKey(key)) {
      collectQuotedText(value, depth + 1, ctx, skipMessageId);
    }
  }
}

export function extractQuotedMessageText(message, maxLength = 6000) {
  if (!message || typeof message !== 'object') return '';
  const skipMessageId = message.messageId === undefined || message.messageId === null
    ? '' : String(message.messageId);
  const roots = [];
  const addRelated = (obj, skipKeys = []) => {
    if (!obj || typeof obj !== 'object') return;
    if (obj.quoteContext && typeof obj.quoteContext === 'object') roots.push(obj.quoteContext);
    for (const [key, value] of Object.entries(obj)) {
      if (skipKeys.includes(key) || key === 'quoteContext') continue;
      if (!isQuoteRelatedKey(key)) continue;
      if (value && typeof value === 'object') roots.push(value);
      else if (typeof value === 'string' && value.trim()
        && (QUOTE_CONTENT_KEYS.has(key.toLowerCase()) || tryParseQuotedJson(value))) {
        roots.push({ [key]: value });
      }
    }
    for (const containerKey of ['extension', 'privateExtension']) {
      const container = obj[containerKey];
      if (!container || typeof container !== 'object' || Array.isArray(container)) continue;
      for (const [key, value] of Object.entries(container)) {
        if (!isQuoteRelatedKey(key)) continue;
        if (value && typeof value === 'object') roots.push(value);
        else if (typeof value === 'string' && value.trim() && QUOTE_CONTENT_KEYS.has(key.toLowerCase())) {
          roots.push({ [key]: value });
        }
      }
    }
  };
  addRelated(message, ['messageContent']);
  if (message.messageContent && typeof message.messageContent === 'object') {
    addRelated(message.messageContent);
    const attachments = message.messageContent.attachments;
    if (Array.isArray(attachments)) {
      for (const attachment of attachments) {
        const ext = attachment && typeof attachment === 'object' ? attachment.extension : null;
        if (!ext || typeof ext !== 'object' || Array.isArray(ext)) continue;
        addRelated(ext, ['replyContent', 'replyText', 'title', 'markdown', 'sourceNick']);
      }
    }
  }
  if (!roots.length) return '';

  const ctx = { items: [] };
  for (const root of roots) collectQuotedText(root, 0, ctx, skipMessageId);
  const entries = [];
  for (const item of ctx.items) {
    const text = String(item).replace(/\r\n?/gu, '\n').trim();
    if (!text) continue;
    const normalized = text.replace(/\s+/gu, ' ');
    const overlap = entries.findIndex(entry => entry.normalized.includes(normalized) || normalized.includes(entry.normalized));
    if (overlap >= 0) {
      if (normalized.length <= entries[overlap].normalized.length) continue;
      entries.splice(overlap, 1);
    }
    entries.push({ text, normalized });
  }
  let result = entries.map(entry => entry.text).join('\n\n');
  if (result.length > maxLength) result = `${result.slice(0, maxLength - 3)}...`;
  return result;
}
