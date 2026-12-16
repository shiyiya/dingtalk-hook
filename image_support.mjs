// 从 hook 事件中的图片消息提取图片信息，并安全获取本地图片文件用于 qodercli 识别。
import { open, lstat, readdir, readFile, mkdtemp, copyFile, writeFile, rm, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir, homedir } from 'node:os';
import { join, extname, sep } from 'node:path';

const MAX_IMAGES_PER_MESSAGE = 4;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 15000;
const RECENT_FILE_BEFORE_MS = 3000;
const RECENT_FILE_AFTER_MS = 30000;
const RECENT_POLL_MS = 60000;
const RECENT_POLL_INTERVAL_MS = 300;
const ACTIVE_WAIT_MS = 12000;
const ACTIVE_POLL_MS = 150;

function stringField(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

function parseJsonObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function positiveDimension(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : undefined;
}

function candidateFromObject(source, extra = {}) {
  if (!source || typeof source !== 'object') return null;
  let filePath = stringField(source.filePath) || stringField(source.localPath);
  let url = stringField(source.url) || stringField(source.pictureUrl);
  let mediaId = stringField(source.mediaId);
  let authMediaId = stringField(source.authMediaId);
  // 钉钉自定义富文本图片把鉴权 mediaId 放在 url/authMediaId 中，而不是下载直链。
  if (url && !/^https?:\/\//iu.test(url) && !/^file:\/\//iu.test(url)) {
    if (url.startsWith('/')) {
      if (!filePath) filePath = url;
    } else if (url.startsWith('$')) {
      // 钉钉媒体鉴权 ID 只作为 authMediaId，避免和实际 mediaId 混用导致映射匹配失败。
      if (!authMediaId) authMediaId = url;
    } else if (url.startsWith('@')) {
      if (!mediaId) mediaId = url;
    }
    url = '';
  }
  // 部分富文本 payload 把带鉴权前缀的 $xxx 放在 mediaId 字段中，需归位为 authMediaId，避免与映射记录里的 mediaId 不匹配。
  if (mediaId.startsWith('$')) {
    if (!authMediaId) authMediaId = mediaId;
    mediaId = '';
  }
  if (authMediaId.startsWith('@')) {
    if (!mediaId) mediaId = authMediaId;
    authMediaId = '';
  }
  const rawPath = stringField(source.path);
  if (!filePath && rawPath && !/^dtloc:/iu.test(rawPath)) {
    if (rawPath.startsWith('/')) filePath = rawPath;
  }
  const width = positiveDimension(source.width ?? extra.width);
  const height = positiveDimension(source.height ?? extra.height);
  if (!filePath && !url && !mediaId && !authMediaId) return null;
  return {
    filePath,
    url,
    mediaId,
    authMediaId,
    fileName: stringField(source.fileName),
    fileType: stringField(source.fileType),
    width,
    height,
  };
}

function makeImageInfo(source, cls) {
  const base = candidateFromObject(source);
  if (!base) return null;
  return {
    cls,
    ...base,
    pictureType: source.pictureType,
    pictureDataLength: source.pictureDataLength,
  };
}

function collectPayloadImages(extension) {
  const entries = [];
  if (!extension || typeof extension !== 'object') return entries;
  const push = (data, style) => {
    const extra = {};
    if (style && typeof style === 'object') {
      if (style.width !== undefined) extra.width = style.width;
      if (style.height !== undefined) extra.height = style.height;
    }
    const item = candidateFromObject(data, extra);
    if (item) entries.push(item);
  };
  const payload = parseJsonObject(extension.payload);
  if (payload && Array.isArray(payload.items)) {
    for (const item of payload.items) {
      if (!item || typeof item !== 'object') continue;
      const type = stringField(item.type).toLowerCase();
      if (type === 'img' || type === 'image') push(item.value, item.value);
    }
  }
  const payloadV2 = parseJsonObject(extension.payloadV2);
  if (payloadV2) {
    const stack = [payloadV2];
    while (stack.length) {
      const current = stack.pop();
      if (!current || typeof current !== 'object') continue;
      if (Array.isArray(current)) {
        for (const item of current) stack.push(item);
        continue;
      }
      const type = stringField(current.type).toLowerCase();
      if ((type === 'image' || type === 'img') && current.data && typeof current.data === 'object') {
        push(current.data, current.style);
      }
      for (const key of ['contents', 'text', 'items', 'value', 'data']) {
        if (current[key] && typeof current[key] === 'object') stack.push(current[key]);
      }
    }
  }
  const merged = [];
  for (const entry of entries) {
    const entryKey = entry.authMediaId || entry.mediaId || entry.filePath || entry.url;
    if (!entryKey) continue;
    const existing = merged.find(item => (item.authMediaId || item.mediaId || item.filePath || item.url) === entryKey);
    if (existing) {
      for (const field of ['filePath', 'url', 'mediaId', 'authMediaId', 'fileName', 'fileType', 'width', 'height']) {
        if (!existing[field] && entry[field]) existing[field] = entry[field];
      }
    } else {
      merged.push({ ...entry });
    }
  }
  return merged;
}

function imageInfosFromSource(source, cls) {
  if (!source || typeof source !== 'object') return [];
  const payloadEntries = collectPayloadImages(source.extension);
  const top = makeImageInfo(source, cls);
  if (!payloadEntries.length) return top ? [top] : [];
  return payloadEntries.map(entry => {
    const merged = { cls, ...entry };
    if (top) {
      for (const field of ['filePath', 'url', 'mediaId', 'authMediaId', 'fileName', 'fileType', 'width', 'height']) {
        if (top[field]) merged[field] = top[field];
      }
      if (top.pictureType !== undefined) merged.pictureType = top.pictureType;
      if (top.pictureDataLength !== undefined) merged.pictureDataLength = top.pictureDataLength;
    }
    return merged;
  });
}

function withRelatedMediaIds(infos, msg) {
  // payloadV2 已给出明确 mediaId/authMediaId 时，extension.biz_custom_media_id 可能残留为旧值，不能混入匹配键。
  if (infos.some(info => info.mediaId || info.authMediaId)) return infos;
  const relatedMediaIds = [stringField(msg?.extension?.biz_custom_media_id)].filter(Boolean);
  if (!relatedMediaIds.length) return infos;
  return infos.map(info => ({ ...info, relatedMediaIds }));
}

export function extractImageInfos(msg) {
  if (!msg || typeof msg !== 'object') return [];
  const mc = msg.messageContent;
  if (!mc || typeof mc !== 'object') return [];
  if (mc.isEmotion === true) return [];
  const cls = typeof mc.cls === 'string' ? mc.cls : '';
  const imageClass = /Image/iu.test(cls);
  const imageFields = mc.pictureDataLength !== undefined ||
    (mc.width !== undefined && mc.height !== undefined &&
      (mc.filePath || mc.localPath || mc.url || mc.pictureUrl || mc.mediaId || mc.authMediaId));
  if (imageClass || imageFields) {
    const infos = imageInfosFromSource(mc, cls);
    if (infos.length) return withRelatedMediaIds(infos.slice(0, MAX_IMAGES_PER_MESSAGE), msg);
  }
  const customTitle = stringField(msg.extension?.biz_custom_title);
  const customImage = cls === 'DTMesssageContentCustomImp' &&
    (Number(msg.messageContentType) === 3100 || /\[图片/iu.test(customTitle));
  if (customImage) {
    const infos = [];
    if (Array.isArray(mc.attachments)) {
      for (const attachment of mc.attachments) {
        if (!attachment || typeof attachment !== 'object') continue;
        const attachmentCls = stringField(attachment.cls) || cls;
        for (const info of imageInfosFromSource(attachment, attachmentCls)) {
          if (infos.length >= MAX_IMAGES_PER_MESSAGE) break;
          infos.push(info);
        }
        if (infos.length >= MAX_IMAGES_PER_MESSAGE) break;
      }
    }
    if (!infos.length) {
      for (const info of imageInfosFromSource(mc, cls)) {
        if (infos.length >= MAX_IMAGES_PER_MESSAGE) break;
        infos.push(info);
      }
    }
    // 兼容拼图/转发图片等只带 biz_custom_media_id 的自定义图片消息。
    if (!infos.length) {
      const customMediaId = stringField(msg.extension?.biz_custom_media_id);
      if (customMediaId) {
        const info = candidateFromObject({ mediaId: customMediaId });
        if (info) infos.push({ cls, ...info });
      }
    }
    if (infos.length) return withRelatedMediaIds(infos.slice(0, MAX_IMAGES_PER_MESSAGE), msg);
  }
  return [];
}

function sniffImageExtension(buffer) {
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
      buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) return 'png';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg';
  if (buffer.length >= 6 && buffer.subarray(0, 4).toString('latin1') === 'GIF8') return 'gif';
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('latin1') === 'RIFF' &&
      buffer.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  if (buffer.length >= 2 && buffer[0] === 0x42 && buffer[1] === 0x4d) return 'bmp';
  if (buffer.length >= 12 && buffer.subarray(4, 8).toString('latin1') === 'ftyp') {
    const brand = buffer.subarray(8, 12).toString('latin1').toLowerCase();
    if (['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(brand)) return 'heic';
  }
  return '';
}

function readImageDimensions(buffer) {
  const ext = sniffImageExtension(buffer);
  try {
    if (ext === 'png' && buffer.length >= 24) {
      return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
    }
    if (ext === 'gif' && buffer.length >= 10) {
      return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
    }
    if (ext === 'bmp' && buffer.length >= 26) {
      return { width: Math.abs(buffer.readInt32LE(18)), height: Math.abs(buffer.readInt32LE(22)) };
    }
    if (ext === 'webp' && buffer.length >= 30) {
      const chunk = buffer.subarray(12, 16).toString('latin1');
      if (chunk === 'VP8X') {
        const width = 1 + (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16));
        const height = 1 + (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16));
        return { width, height };
      }
      if (chunk === 'VP8 ') {
        return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
      }
      if (chunk === 'VP8L' && buffer.length >= 25) {
        const bits = buffer.readUInt32LE(21);
        return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
      }
    }
    if (ext === 'jpg' && buffer.length >= 4) {
      let offset = 2;
      while (offset + 3 < buffer.length) {
        if (buffer[offset] !== 0xff) { offset += 1; continue; }
        let marker = buffer[offset + 1];
        while (marker === 0xff && offset + 2 < buffer.length) {
          offset += 1;
          marker = buffer[offset + 1];
        }
        offset += 2;
        if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
        if (offset + 2 > buffer.length) break;
        const length = buffer.readUInt16BE(offset);
        if (length < 2) break;
        const isSof = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) ||
          (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf);
        if (isSof && offset + 7 <= buffer.length) {
          return { width: buffer.readUInt16BE(offset + 5), height: buffer.readUInt16BE(offset + 3) };
        }
        offset += length;
      }
    }
  } catch {
    // ignore malformed headers
  }
  return null;
}

async function readHead(path, length = 16) {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function allowedImageFile(path) {
  if (typeof path !== 'string' || !path.startsWith('/') || path.includes('\0')) return null;
  let info;
  try {
    info = await lstat(path);
  } catch {
    return null;
  }
  if (!info.isFile() || info.size <= 0 || info.size > MAX_IMAGE_BYTES) return null;
  let real;
  let home;
  let temp;
  try {
    real = await realpath(path);
    home = await realpath(homedir());
    temp = await realpath(tmpdir());
    const tmpRoot = await realpath('/tmp').catch(() => '/tmp');
    const allowed = [home, temp, tmpRoot].some(root => real === root || real.startsWith(root + sep));
    if (!allowed) return null;
  } catch {
    return null;
  }
  let head;
  try {
    head = await readHead(path, 65536);
  } catch {
    return null;
  }
  if (!sniffImageExtension(head)) return null;
  return { path, size: info.size, head };
}

async function findLocalImage(info) {
  const candidates = [];
  if (info.filePath) candidates.push(info.filePath);
  if (info.url && /^file:\/\//iu.test(info.url)) {
    try { candidates.push(decodeURIComponent(new URL(info.url).pathname)); } catch { /* ignore */ }
  }
  for (const candidate of candidates) {
    const valid = await allowedImageFile(candidate);
    if (valid) return valid.path;
  }
  return null;
}

function cacheLookupKeys(info) {
  return [...new Set([
    info.mediaId,
    info.authMediaId,
    ...(Array.isArray(info.relatedMediaIds) ? info.relatedMediaIds : []),
  ].map(stringField).filter(Boolean))];
}

async function accountDirectories() {
  const root = join(homedir(), 'Library', 'Application Support', 'PingDing');
  let accounts;
  try {
    accounts = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return accounts.filter(entry => entry.isDirectory()).map(entry => entry.name);
}

async function findExactCachedImage(info, accounts) {
  const keys = cacheLookupKeys(info);
  if (!keys.length) return null;
  const hashes = [...new Set(keys.map(key => createHash('md5').update(key).digest('hex')))];
  const root = join(homedir(), 'Library', 'Application Support', 'PingDing');
  for (const account of accounts) {
    for (const sub of ['resource_cache', 'image_res_cache']) {
      for (const hash of hashes) {
        const dir = join(root, account, sub, hash.slice(0, 2));
        let entries;
        try {
          entries = await readdir(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (!entry.isFile() || !entry.name.startsWith(hash)) continue;
          const valid = await allowedImageFile(join(dir, entry.name));
          if (valid) return valid.path;
        }
      }
    }
    const imageFilesDir = join(root, account, 'ImageFiles');
    let imageFiles;
    try {
      imageFiles = await readdir(imageFilesDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of imageFiles) {
      if (!entry.isFile()) continue;
      const matched = keys.some(key => key.length >= 8 && (
        entry.name === key || entry.name.startsWith(`${key}.`) ||
        entry.name.startsWith(`${key}_`) || entry.name.startsWith(key)
      ));
      if (!matched) continue;
      const valid = await allowedImageFile(join(imageFilesDir, entry.name));
      if (valid) return valid.path;
    }
  }
  return null;
}

function timestampFromImageFileName(name) {
  const match = /^(\d{10,13})[_-]/u.exec(name);
  if (!match) return 0;
  let timestamp = Number(match[1]);
  if (!Number.isFinite(timestamp)) return 0;
  if (timestamp < 1e11) timestamp *= 1000;
  return timestamp;
}

async function recentCandidateFiles(accounts, anchorMs) {
  const root = join(homedir(), 'Library', 'Application Support', 'PingDing');
  const minimum = anchorMs - RECENT_FILE_BEFORE_MS;
  const maximum = anchorMs + RECENT_FILE_AFTER_MS;
  const out = [];
  for (const account of accounts) {
    const imageFilesDir = join(root, account, 'ImageFiles');
    let imageFiles = [];
    try {
      imageFiles = await readdir(imageFilesDir, { withFileTypes: true });
    } catch {
      // ignore missing directory
    }
    for (const entry of imageFiles) {
      if (!entry.isFile()) continue;
      const timestamp = timestampFromImageFileName(entry.name);
      if (!timestamp || timestamp < minimum || timestamp > maximum) continue;
      const fullPath = join(imageFilesDir, entry.name);
      try {
        const info = await lstat(fullPath);
        out.push({ path: fullPath, mtimeMs: info.mtimeMs, birthMs: info.birthtimeMs || info.mtimeMs });
      } catch {
        // ignore races
      }
    }
    const tempDir = join(root, account, 'resource_cache', 'Temp');
    let tempFiles = [];
    try {
      tempFiles = await readdir(tempDir, { withFileTypes: true });
    } catch {
      // ignore missing directory
    }
    for (const entry of tempFiles) {
      if (!entry.isFile()) continue;
      const fullPath = join(tempDir, entry.name);
      try {
        const info = await lstat(fullPath);
        const birthMs = info.birthtimeMs || info.mtimeMs;
        if (Math.max(info.mtimeMs, birthMs) < minimum || Math.min(info.mtimeMs, birthMs) > maximum) continue;
        out.push({ path: fullPath, mtimeMs: info.mtimeMs, birthMs });
      } catch {
        // ignore races
      }
    }
  }
  return out;
}

async function pickRecentCandidate(info, accounts, anchorMs, excludePaths) {
  const expectedWidth = positiveDimension(info.width);
  const expectedHeight = positiveDimension(info.height);
  if (!expectedWidth || !expectedHeight) return null;
  const files = await recentCandidateFiles(accounts, anchorMs);
  let best = null;
  for (const file of files) {
    if (excludePaths?.has(file.path)) continue;
    const valid = await allowedImageFile(file.path);
    if (!valid) continue;
    const dimensions = readImageDimensions(valid.head);
    if (!dimensions || dimensions.width !== expectedWidth || dimensions.height !== expectedHeight) continue;
    const distance = Math.min(Math.abs(file.mtimeMs - anchorMs), Math.abs(file.birthMs - anchorMs));
    const firstSeen = Math.min(file.mtimeMs, file.birthMs);
    const lastSeen = Math.max(file.mtimeMs, file.birthMs);
    if (lastSeen < anchorMs - RECENT_FILE_BEFORE_MS || firstSeen > anchorMs + RECENT_FILE_AFTER_MS) continue;
    if (!best || distance < best.distance ||
        (distance === best.distance && file.mtimeMs > best.mtimeMs)) {
      best = { ...file, distance, valid };
    }
  }
  return best;
}

async function findCachedImage(info, signal, anchorMs, excludePaths) {
  const accounts = await accountDirectories();
  if (!accounts.length) return null;
  const anchor = Number(anchorMs);
  const deadline = Date.now() + RECENT_POLL_MS;
  const canMatchBySize = Number.isFinite(anchor) && anchor > 0 &&
    positiveDimension(info.width) && positiveDimension(info.height);
  while (true) {
    if (signal?.aborted) throw signal.reason;
    const exact = await findExactCachedImage(info, accounts);
    if (exact) return exact;
    if (canMatchBySize) {
      const candidate = await pickRecentCandidate(info, accounts, anchor, excludePaths);
      if (candidate) {
        await sleep(120, signal);
        const revalidated = await allowedImageFile(candidate.path);
        if (revalidated && revalidated.size === candidate.valid.size) return candidate.path;
      }
    }
    if (Date.now() >= deadline) return null;
    await sleep(RECENT_POLL_INTERVAL_MS, signal);
  }
}

async function findActiveDownloadedImage(info, imagesPath, signal, messageId) {
  if (!imagesPath) return null;
  const keys = cacheLookupKeys(info);
  const keysSet = new Set(keys);
  const expectedMessageId = messageId !== undefined && messageId !== null ? String(messageId) : '';
  if (!keysSet.size && !expectedMessageId) return null;
  const deadline = Date.now() + ACTIVE_WAIT_MS;
  while (true) {
    if (signal?.aborted) throw signal.reason;
    let text = '';
    try {
      text = await readFile(imagesPath, 'utf8');
    } catch {
      text = '';
    }
    const lines = text.split(/\r?\n/u).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      let record;
      try {
        record = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      if (!record || typeof record !== 'object') continue;
      const recordMediaId = stringField(record.mediaId);
      const recordAuthMediaId = stringField(record.authMediaId);
      if (info.authMediaId && recordAuthMediaId && info.authMediaId !== recordAuthMediaId) continue;
      if (info.mediaId && recordMediaId && info.mediaId !== recordMediaId) continue;
      const recordKeys = [recordMediaId, recordAuthMediaId].filter(Boolean);
      const keyMatched = recordKeys.some(key => keysSet.has(key));
      const messageMatched = expectedMessageId && String(record.messageId ?? '') === expectedMessageId;
      if (!keyMatched && !(messageMatched && !keysSet.size)) continue;
      if (messageMatched && keysSet.size && !keyMatched) continue;
      const path = stringField(record.path);
      if (!path) continue;
      const valid = await allowedImageFile(path);
      if (valid) return valid.path;
    }
    if (Date.now() >= deadline) return null;
    await sleep(ACTIVE_POLL_MS, signal);
  }
}

async function downloadImage(url, destinationBase, signal) {
  if (!/^https?:\/\//iu.test(url)) throw new Error('图片地址不是 http(s) 地址');
  const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  const response = await fetch(url, {
    redirect: 'follow',
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) throw new Error(`图片地址下载失败 HTTP ${response.status}`);
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > MAX_IMAGE_BYTES) throw new Error('图片文件超过大小限制');
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length) throw new Error('图片文件为空');
  if (buffer.length > MAX_IMAGE_BYTES) throw new Error('图片文件超过大小限制');
  const ext = sniffImageExtension(buffer);
  if (!ext) throw new Error('下载内容不是可识别的图片格式');
  const path = `${destinationBase}.${ext}`;
  await writeFile(path, buffer, { mode: 0o600 });
  return path;
}

export async function resolveImages(images, signal, options = {}) {
  const list = (Array.isArray(images) ? images : []).slice(0, MAX_IMAGES_PER_MESSAGE);
  const result = { paths: [], errors: [], cleanup: async () => {} };
  if (!list.length) return result;
  const anchorMs = options?.anchorMs;
  const usedPaths = new Set();
  let tempDir = null;
  const ensureTempDir = async () => {
    if (!tempDir) tempDir = await mkdtemp(join(tmpdir(), 'dingtalk-hook-img-'));
    return tempDir;
  };
  result.cleanup = async () => {
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  };
  try {
    for (let index = 0; index < list.length; index += 1) {
      if (signal?.aborted) throw signal.reason;
      const info = list[index];
      try {
        let local = await findLocalImage(info);
        if (!local) {
          local = await findActiveDownloadedImage(info, options?.imagesPath, signal, options?.messageId);
        }
        if (!local) local = await findCachedImage(info, signal, anchorMs, usedPaths);
        if (local) {
          const realLocal = await realpath(local);
          usedPaths.add(local);
          usedPaths.add(realLocal);
          const head = await readHead(realLocal);
          const ext = sniffImageExtension(head) || extensionHint(info.fileName) || 'img';
          const dir = await ensureTempDir();
          const dest = join(dir, `image-${index}.${ext}`);
          await copyFile(realLocal, dest);
          result.paths.push(dest);
          continue;
        }
        if (info.url) {
          const dir = await ensureTempDir();
          const dest = join(dir, `image-${index}`);
          const path = await downloadImage(info.url, dest, signal);
          result.paths.push(path);
          continue;
        }
        throw new Error('图片消息缺少可读取的本地文件或下载地址');
      } catch (error) {
        if (signal?.aborted) throw error;
        result.errors.push(String(error?.message ?? error).slice(0, 200));
      }
    }
  } catch (error) {
    await result.cleanup();
    throw error;
  }
  if (!result.paths.length) await result.cleanup();
  return result;
}

function extensionHint(name) {
  const ext = extname(typeof name === 'string' ? name : '').toLowerCase();
  return /^\.[a-z0-9]{1,8}$/u.test(ext) ? ext.slice(1) : '';
}
