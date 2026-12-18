// 负责 QMind token 管理、开放接口请求以及在线知识库加载与缓存。
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { projectDir } from './paths.mjs';
import { redactLog } from './config.mjs';
import { cleanContent } from './knowledge_text.mjs';

const QMIND_API_BASE = 'https://openapi.qoder.sh';
const QMIND_REQUEST_TIMEOUT_MS = 30000;
const QMIND_TOKEN_EXPIRY_SKEW_MS = 30000;
const onlineKnowledgeCache = new Map();

export async function readQmindToken(config) {
  let token = typeof process.env.QMIND_TOKEN === 'string' ? process.env.QMIND_TOKEN.trim() : '';
  if (!token && typeof config.qmindToken === 'string') token = config.qmindToken.trim();
  if (!token && typeof config.qmindTokenFile === 'string' && config.qmindTokenFile.trim()) {
    token = (await readFile(resolve(projectDir, config.qmindTokenFile), 'utf8')).trim();
  }
  if (!token) throw new Error('在线知识库缺少访问 token：请设置环境变量 QMIND_TOKEN，或配置 qmindToken / qmindTokenFile');
  if (!/^pt-\S+$/u.test(token)) throw new Error('在线知识库 token 格式异常（应以 pt- 开头且不含空白）');
  return token;
}

async function qmindRequest(fetchImpl, path, { method = 'GET', token, body, form, signal } = {}) {
  const timeout = AbortSignal.timeout(QMIND_REQUEST_TIMEOUT_MS);
  const hasJsonBody = body !== undefined && body !== null;
  const hasFormBody = form !== undefined && form !== null;
  let response;
  try {
    response = await fetchImpl(new URL(path, QMIND_API_BASE), {
      method,
      redirect: 'error',
      headers: {
        accept: 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(hasJsonBody && !hasFormBody ? { 'content-type': 'application/json' } : {}),
      },
      body: hasFormBody ? form : hasJsonBody ? JSON.stringify(body) : undefined,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (error) {
    throw new Error(`QMind 请求失败：${error?.message ?? error}`);
  }
  let data = null;
  try { data = await response.json(); } catch { /* 非 JSON 响应按状态码报错 */ }
  return { ok: response.ok, status: response.status, data };
}

export function qmindError(res) {
  const code = res.data?.errorCode || res.data?.error?.code || res.data?.code || '';
  const message = res.data?.errorMessage || res.data?.error?.message || res.data?.message || '';
  return `HTTP ${res.status}${code ? `，${code}` : ''}${message ? `：${String(message).slice(0, 200)}` : ''}`;
}

async function qmindJobToken(entry, config, signal, fetchImpl, force = false) {
  if (!force && entry.jobToken && entry.jobTokenExpiresAt - Date.now() > QMIND_TOKEN_EXPIRY_SKEW_MS) {
    return entry.jobToken;
  }
  if (!entry.personalToken) entry.personalToken = await readQmindToken(config);
  const res = await qmindRequest(fetchImpl, '/api/v1/jobToken/exchange', {
    method: 'POST',
    body: { personal_token: entry.personalToken },
    signal,
  });
  if (!res.ok || typeof res.data?.token !== 'string' || !res.data.token) {
    throw new Error(`QMind token 换取失败（${qmindError(res)}）`);
  }
  entry.jobToken = res.data.token;
  const expiresAt = Date.parse(res.data.expires_at || '');
  entry.jobTokenExpiresAt = Number.isFinite(expiresAt) ? expiresAt : Date.now() + 30 * 60 * 1000;
  return entry.jobToken;
}

export async function qmindSend(entry, config, path, { method = 'GET', body, form } = {}, signal, fetchImpl) {
  let token = await qmindJobToken(entry, config, signal, fetchImpl);
  let res = await qmindRequest(fetchImpl, path, { method, token, body, form, signal });
  if (res.status === 401) {
    token = await qmindJobToken(entry, config, signal, fetchImpl, true);
    res = await qmindRequest(fetchImpl, path, { method, token, body, form, signal });
  }
  return res;
}

export async function qmindGet(entry, config, path, signal, fetchImpl) {
  const res = await qmindSend(entry, config, path, {}, signal, fetchImpl);
  if (!res.ok) throw new Error(`QMind 请求失败（${qmindError(res)}）`);
  return res.data;
}

export async function listQmindSources(entry, config, signal, fetchImpl) {
  const notebookId = encodeURIComponent(config.notebookId);
  const sources = [];
  for (let page = 1; page <= 100; page += 1) {
    const data = await qmindGet(entry, config,
      `/qmind/api/v1/notebooks/${notebookId}/sources?page=${page}&page_size=200`, signal, fetchImpl);
    const list = Array.isArray(data?.sources) ? data.sources : [];
    sources.push(...list);
    const total = Number(data?.totalSize) || 0;
    const pageSize = Number(data?.pageSize) || 200;
    if (!list.length || list.length < pageSize || (total > 0 && sources.length >= total)) break;
  }
  return sources;
}

export function onlineKnowledgeCacheEntry(config, personalToken) {
  const cacheKey = createHash('sha256').update(`${config.notebookId}\u0000${personalToken}`).digest('hex');
  let entry = onlineKnowledgeCache.get(cacheKey);
  if (!entry) {
    entry = { personalToken, jobToken: '', jobTokenExpiresAt: 0, contentCache: new Map(), documents: [] };
    onlineKnowledgeCache.set(cacheKey, entry);
  }
  return entry;
}

export async function loadOnlineKnowledge(config, signal, fetchImpl = fetch) {
  const personalToken = await readQmindToken(config);
  const entry = onlineKnowledgeCacheEntry(config, personalToken);
  try {
    const notebookId = encodeURIComponent(config.notebookId);
    const sources = await listQmindSources(entry, config, signal, fetchImpl);
    const eligible = sources.filter(source =>
      source && typeof source.id === 'string' && source.id && source.isDir !== true &&
      source.status !== 'unsupported' && source.status !== 'pending' && source.status !== 'processing');
    const eligibleIds = new Set(eligible.map(source => source.id));
    for (const id of entry.contentCache.keys()) {
      if (!eligibleIds.has(id)) entry.contentCache.delete(id);
    }
    const documents = [];
    const errors = [];
    for (const source of eligible) {
      const title = String(source.title || source.name || source.id).replace(/\s+/gu, ' ').trim().slice(0, 500) || source.id;
      const cached = entry.contentCache.get(source.id);
      let content = '';
      if (cached && cached.updatedAt === source.updatedAt && cached.size === source.size) {
        content = cached.content;
      } else {
        try {
          const data = await qmindGet(entry, config,
            `/qmind/api/v1/notebooks/${notebookId}/sources/${encodeURIComponent(source.id)}/content`,
            signal, fetchImpl);
          content = cleanContent(typeof data?.content === 'string' ? data.content : '').trim();
          if (!content) throw new Error('正文为空');
          entry.contentCache.set(source.id, { updatedAt: source.updatedAt, size: source.size, content });
        } catch (error) {
          if (signal?.aborted) throw error;
          errors.push(`${source.id}: ${error.message}`);
          if (!cached) continue;
          content = cached.content;
        }
      }
      documents.push({ id: source.id, title, content });
    }
    if (!documents.length) {
      throw new Error(`在线知识库没有可用正文${errors.length ? `：${errors[0]}` : ''}`);
    }
    if (errors.length) {
      console.error(`在线知识库部分源读取失败：${redactLog(errors.join('; '), config).slice(0, 500)}`);
    }
    entry.documents = documents;
    return documents;
  } catch (error) {
    if (entry.documents.length) {
      console.error(`在线知识库刷新失败，使用上次成功结果：${redactLog(String(error?.message ?? error), config).slice(0, 300)}`);
      return entry.documents;
    }
    throw error;
  }
}
