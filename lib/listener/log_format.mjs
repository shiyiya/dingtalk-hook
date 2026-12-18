// 负责将监听事件格式化为便于人工阅读的目标日志文本。
import { redactLog } from '../config.mjs';

function localTimestamp(date = new Date()) {
  const pad = value => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function readableValue(value) {
  return redactLog(String(value ?? '')).replace(/\s+/gu, ' ').trim();
}

function targetLogBlock(label, value) {
  const text = redactLog(String(value ?? '')).replace(/\r\n?/gu, '\n').trim();
  if (!text) return '';
  const [first, ...rest] = text.split('\n');
  return [`  ${label}：${first}`, ...rest.map(line => `    ${line}`)].join('\n');
}

export function formatTargetLogEntry(obj, timeMs = Date.now()) {
  const labels = {
    conversation_message: '会话消息',
    archive_candidate: '归档候选',
    knowledge_archive: '归档结果',
    message_skipped: '消息跳过',
    quote_mention_decision: '引用@判断',
    message_accepted: '收到@消息',
    image_resolved: '图片已读取',
    draft: '生成草稿',
    send_skipped: '跳过发送',
    send_submitted: '发送结果',
  };
  const label = labels[obj.type] || obj.type || '事件';
  const title = obj.type === 'knowledge_archive' ? obj.groupTitle : obj.title;
  const head = [];
  if (title) head.push(`群=${readableValue(title)}`);
  if (obj.sender) head.push(`发送者=${readableValue(obj.sender)}`);
  if (obj.cid) head.push(`cid=${readableValue(obj.cid)}`);
  if (obj.messageId) head.push(`messageId=${readableValue(obj.messageId)}`);
  if (obj.type === 'conversation_message' && obj.senderId) {
    head.push(`发送者ID：${readableValue(obj.senderId)}`);
  }
  if (obj.type === 'conversation_message' && obj.newIndex !== undefined && obj.newIndex !== null && obj.newIndex !== '') {
    head.push(`索引：${readableValue(obj.newIndex)}`);
  }
  const displayValue = value => (typeof value === 'boolean' ? (value ? '是' : '否') : readableValue(value));
  const formatFields = pairs => pairs.map(([name, value]) => {
    if (value === undefined || value === null || value === '') return '';
    const shown = displayValue(value);
    return shown ? `${name}：${shown}` : '';
  }).filter(Boolean);
  const safeTime = Number.isFinite(Number(timeMs)) && Number(timeMs) > 0 ? Number(timeMs) : Date.now();
  const lines = [`[${localTimestamp(new Date(safeTime))}] [${label}]${head.length ? ` ${head.join(' ')}` : ''}`];
  const addFields = (...pairs) => {
    const fields = formatFields(pairs);
    if (fields.length) lines.push(`  ${fields.join(' ')}`);
  };
  const addBlock = (name, value) => {
    const block = targetLogBlock(name, value);
    if (block) lines.push(block);
  };
  const addFieldsWithBlock = (pairs, name, value) => {
    const fields = formatFields(pairs);
    const block = targetLogBlock(name, value);
    if (!block) {
      if (fields.length) lines.push(`  ${fields.join(' ')}`);
      return;
    }
    const [first, ...rest] = block.split('\n');
    lines.push(`  ${[...fields, first.trim()].join(' ')}`);
    lines.push(...rest);
  };
  switch (obj.type) {
    case 'conversation_message':
      addFields(
        ['本机消息', obj.isSelf === true ? true : undefined],
        ['回滚', obj.rollback ? obj.rollback : undefined],
      );
      addBlock('内容', obj.text);
      break;
    case 'archive_candidate':
      addFields(
        ['引用长度', obj.quotedLength],
        ['答复长度', obj.replyLength],
        ['图片数', obj.imageCount],
      );
      break;
    case 'knowledge_archive':
      addFields(
        ['已归档', obj.archived],
        ['重复', obj.duplicate],
        ['图片数', obj.imageCount],
      );
      addFields(
        ['模式', obj.mode],
        ['条目标题', obj.title],
        ['来源ID', obj.sourceId],
      );
      addBlock('说明', obj.reason);
      break;
    case 'message_skipped':
      addFieldsWithBlock([['内容类型', obj.contentType]], '原因', obj.reason);
      break;
    case 'quote_mention_decision':
      addFields(['继续回答', obj.shouldAnswer === true]);
      addBlock('原因', obj.reason);
      break;
    case 'message_accepted':
      addFields(
        ['图片数', obj.imageCount],
        ['@列表', Array.isArray(obj.atOpenIds) && obj.atOpenIds.length ? obj.atOpenIds.join(', ') : undefined],
      );
      addBlock('问题', obj.question);
      break;
    case 'image_resolved':
      addFields(
        ['图片数', obj.count],
        ['已识别', obj.recognized],
      );
      break;
    case 'draft':
      addFields(
        ['有知识库依据', obj.supported],
        ['来源ID', Array.isArray(obj.sourceIds) && obj.sourceIds.length ? obj.sourceIds.join(', ') : undefined],
        ['通用分析', obj.general === true ? true : undefined],
        ['图片数', obj.imageCount],
      );
      addBlock('图片识别', obj.imageDescription);
      addBlock('引用', obj.quotedText);
      addBlock('问题', obj.question);
      addBlock('回复', obj.text || obj.answer);
      break;
    case 'send_skipped':
      addBlock('原因', obj.reason);
      break;
    case 'send_submitted':
      addFields(['状态', obj.status]);
      break;
    default:
      lines.push(`  ${readableValue(JSON.stringify(obj))}`);
      break;
  }
  return lines.join('\n');
}
