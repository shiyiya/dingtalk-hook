// 负责发送进程锁、去重状态读取，以及发送者身份缓存查询。
import { readFile, stat, open, unlink } from 'node:fs/promises';
import { rememberMapEntry, sleep } from './utils.mjs';

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

export async function acquireSendLock(lockPath) {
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

export async function readState(path) {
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

const senderMapCache = { path: '', mtimeMs: -1, size: -1, map: new Map() };

async function readSenderIdentityMap(namesPath) {
  let info;
  try {
    info = await stat(namesPath);
  } catch (error) {
    if (error.code === 'ENOENT') return new Map();
    throw error;
  }
  if (senderMapCache.path === namesPath && senderMapCache.mtimeMs === info.mtimeMs && senderMapCache.size === info.size) {
    return senderMapCache.map;
  }
  const map = new Map();
  let text;
  try {
    text = await readFile(namesPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return new Map();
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
  senderMapCache.path = namesPath;
  senderMapCache.mtimeMs = info.mtimeMs;
  senderMapCache.size = info.size;
  senderMapCache.map = map;
  return map;
}

const senderIdentityCache = new Map();
const SENDER_IDENTITY_INCOMPLETE_TTL_MS = 60000;

function cacheSenderIdentity(senderId, identity) {
  rememberMapEntry(senderIdentityCache, senderId, {
    identity: { ...identity },
    complete: !!(identity.name && identity.mentionId),
    at: Date.now(),
  });
}

export async function lookupSenderIdentity(namesPath, senderId, timeoutMs = 1500) {
  if (!senderId || senderId === '0') return { name: '', mentionId: '' };
  const cached = senderIdentityCache.get(senderId);
  if (cached && (cached.complete || Date.now() - cached.at < SENDER_IDENTITY_INCOMPLETE_TTL_MS)) {
    return cached.identity;
  }
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const map = await readSenderIdentityMap(namesPath);
    const identity = map.get(senderId);
    if (identity && identity.name) {
      const resolved = { name: identity.name, mentionId: identity.mentionId || '' };
      cacheSenderIdentity(senderId, resolved);
      return resolved;
    }
    if (Date.now() >= deadline) {
      const resolved = identity || { name: '', mentionId: '' };
      if (resolved.name || resolved.mentionId) cacheSenderIdentity(senderId, resolved);
      return resolved;
    }
    await sleep(100);
  }
}
