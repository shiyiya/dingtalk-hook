// 负责密钥脱敏、配置 JSONC 解析与问答配置校验。
const SECRET_REPLACEMENTS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gu, '[疑似私钥已隐藏]'],
  [/\bsk-[A-Za-z0-9_-]{12,}/gu, '[疑似密钥已隐藏]'],
  [/\bSEC[A-Fa-f0-9]{64}\b/gu, '[疑似密钥已隐藏]'],
  [/\bpt-[A-Za-z0-9_-]{16,}/gu, '[疑似密钥已隐藏]'],
  [/x-oss-security-token/giu, '[疑似密钥已隐藏]'],
];
const SENSITIVE_DETECT_RE = /\bsk-[A-Za-z0-9_-]{12,}|\bSEC[A-Fa-f0-9]{64}\b|\bpt-[A-Za-z0-9_-]{16,}|x-oss-security-token|-----BEGIN [A-Z ]*PRIVATE KEY-----/iu;

export function maskSecrets(text) {
  let out = String(text);
  for (const [pattern, replacement] of SECRET_REPLACEMENTS) out = out.replace(pattern, replacement);
  return out;
}

export function containsSensitive(text) {
  return SENSITIVE_DETECT_RE.test(String(text));
}

export function redactLog(text, config) {
  let out = String(text);
  if (config?.webhookToken) out = out.replaceAll(config.webhookToken, '[机器人凭证已隐藏]');
  if (config?.webhookSecret) out = out.replaceAll(config.webhookSecret, '[签名密钥已隐藏]');
  return maskSecrets(out)
    .replace(/https?:\/\/[^\s"'<>\\]+/giu, url => url.includes('?') ? `${url.split('?')[0]}?[查询参数已隐藏]` : url);
}

export function parseConfig(text) {
  const withoutComments = text.replace(/"(?:\\[\s\S]|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//gu,
    token => token.startsWith('"') ? token : token.replace(/[^\r\n]/gu, ' '));
  // JSONC 允许对象/数组末尾有多余逗号；字符串内容保持原样。
  const json = withoutComments.replace(/"(?:\\[\s\S]|[^"\\])*"|,(\s*[}\]])/gu,
    (match, closing) => closing ?? match);
  try {
    return JSON.parse(json);
  } catch (error) {
    throw new Error(`配置 JSON 语法错误（检查字段之间是否缺少逗号、引号是否成对）：${error.message}`);
  }
}

function validateWebhookCredentials(target, label) {
  if (typeof target.webhookToken !== 'string' || !/^[A-Za-z0-9_-]{12,}$/u.test(target.webhookToken)) {
    throw new Error(`${label}缺少有效 webhookToken`);
  }
  if (typeof target.webhookSecret !== 'string' || !/^SEC[A-Fa-f0-9]{64}$/u.test(target.webhookSecret)) {
    throw new Error(`${label}缺少有效 webhookSecret`);
  }
}

export function validateConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('问答配置格式异常');
  const knowledgeMode = config.knowledgeMode ?? 'local';
  if (knowledgeMode !== 'local' && knowledgeMode !== 'online') {
    throw new Error('knowledgeMode 必须是 "local" 或 "online"');
  }
  if (knowledgeMode === 'local' && (typeof config.knowledgeFile !== 'string' || !config.knowledgeFile)) {
    throw new Error('缺少 knowledgeFile');
  }
  if (config.qmindToken !== undefined && (typeof config.qmindToken !== 'string' || !/^pt-\S+$/u.test(config.qmindToken.trim()))) {
    throw new Error('qmindToken 必须是 pt- 开头的令牌');
  }
  if (config.qmindTokenFile !== undefined && (typeof config.qmindTokenFile !== 'string' || !config.qmindTokenFile.trim())) {
    throw new Error('qmindTokenFile 必须是非空字符串');
  }
  if (typeof config.notebookId !== 'string' || !config.notebookId) throw new Error('缺少 notebookId');
  if (config.replyTargets !== undefined) {
    if (!Array.isArray(config.replyTargets)) throw new Error('replyTargets 必须是数组');
    const seen = new Set();
    config.replyTargets.forEach((target, index) => {
      if (!target || typeof target !== 'object' || Array.isArray(target)) throw new Error(`replyTargets[${index}] 格式异常`);
      if (typeof target.conversation !== 'string' || !target.conversation.trim()) throw new Error(`replyTargets[${index}] 缺少 conversation（可填会话 cid 或会话名称）`);
      const conversation = target.conversation.trim();
      if (seen.has(conversation)) throw new Error(`replyTargets 中会话目标重复：${conversation}`);
      seen.add(conversation);
      if (target.selfReply !== undefined && typeof target.selfReply !== 'boolean') {
        throw new Error(`replyTargets[${index}]（conversation=${conversation}）selfReply 必须是布尔值`);
      }
      if (target.selfReply === true) return;
      validateWebhookCredentials(target, `replyTargets[${index}]（conversation=${conversation}）`);
    });
  } else {
    throw new Error('缺少 replyTargets');
  }
  for (const flag of ['answerTimeoutMs', 'maxMessageAgeMs']) {
    if (!Number.isSafeInteger(config[flag]) || config[flag] <= 0) throw new Error(`${flag} 必须是正整数`);
  }
  if (typeof config.model !== 'string') throw new Error('model 必须是字符串');
  if (config.listenAllGroups !== undefined && typeof config.listenAllGroups !== 'boolean') {
    throw new Error('listenAllGroups 必须是布尔值');
  }
  if (config.autoArchive !== undefined) {
    const autoArchive = config.autoArchive;
    if (!autoArchive || typeof autoArchive !== 'object' || Array.isArray(autoArchive)) {
      throw new Error('autoArchive 必须是对象');
    }
    if (autoArchive.enabled !== undefined && typeof autoArchive.enabled !== 'boolean') {
      throw new Error('autoArchive.enabled 必须是布尔值');
    }
    if (autoArchive.sourceTitle !== undefined && (typeof autoArchive.sourceTitle !== 'string' ||
        !autoArchive.sourceTitle.trim() || autoArchive.sourceTitle.trim().length > 500 ||
        /[\r\n]/u.test(autoArchive.sourceTitle))) {
      throw new Error('autoArchive.sourceTitle 必须是单行非空字符串（最多 500 字）');
    }
    if (autoArchive.sourceId !== undefined && (typeof autoArchive.sourceId !== 'string' || /\s/u.test(autoArchive.sourceId))) {
      throw new Error('autoArchive.sourceId 必须是不含空白的字符串');
    }
  }
  return config;
}
