// 负责归档候选去重、图片准备、调用知识库归档与归档状态保存。
import { createHash } from 'node:crypto';
import { writeFile, rename } from 'node:fs/promises';
import { archiveKnowledge } from '../archive.mjs';
import { containsSensitive, redactLog } from '../config.mjs';
import { readState } from './state.mjs';
import { emptyImageBundle, prepareMessageImages } from './images.mjs';

export function createArchiveHandler({
  baseConfig, controller, logTarget, archiveStatePath, imagesPath, filterOnly,
}) {
  let archiveState = null;

  async function getArchiveState() {
    if (!archiveState) archiveState = await readState(archiveStatePath);
    return archiveState;
  }

  async function recordArchiveResult(key, result) {
    const stateObject = await getArchiveState();
    stateObject[createHash('sha256').update(key).digest('hex')] = {
      status: result.archived || result.duplicate ? 'archived' : 'skipped',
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

  return async function handleArchiveCandidate({
    cid, title, messageId, text, quotedText, key, senderId, senderName,
    occurredAt, imageInfos, hasImages, effectiveConfig,
  }) {
    const senderLabel = senderName || senderId;
    if (filterOnly) {
      logTarget({
        type: 'archive_candidate', cid, title, messageId, sender: senderLabel,
        quotedLength: quotedText.length, replyLength: text.length,
        ...(hasImages ? { imageCount: imageInfos.length } : {}),
      });
      return { handled: false };
    }
    const stateKey = createHash('sha256').update(key).digest('hex');
    const currentState = await getArchiveState();
    if (Object.hasOwn(currentState, stateKey)) {
      return { handled: currentState[stateKey]?.status === 'archived' };
    }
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
        console.error(`归档状态保存失败：${JSON.stringify(redactLog(String(error?.message ?? error), baseConfig)).slice(0, 300)}`);
      });
    };
    if (text.length > 6000) {
      await logResult({ archived: false, reason: '人工答复正文超过 6000 字符' });
      return { handled: false };
    }
    if (containsSensitive(`${quotedText}\n${text}`)) {
      await logResult({ archived: false, reason: '内容包含疑似密钥，已跳过归档' });
      return { handled: false };
    }
    let imageBundle = emptyImageBundle();
    try {
      if (hasImages) {
        imageBundle = await prepareMessageImages({
          controller, imagesPath, imageInfos, messageId, occurredAt, effectiveConfig,
          readLabel: '归档图片读取失败', describeLabel: '归档图片识别失败',
        });
      }
      const result = await archiveKnowledge({
        question: quotedText,
        reply: text,
        groupTitle: title,
        occurredAt,
        sender: senderLabel,
      }, effectiveConfig, controller.signal, {
        attachments: imageBundle.imageResult.paths,
        imageText: imageBundle.imageText,
      });
      await logResult(result);
      return { handled: result.archived === true || result.duplicate === true };
    } catch (error) {
      if (controller.signal.aborted) throw error;
      console.error(`知识库自动归档失败：${JSON.stringify(redactLog(String(error?.message ?? error), baseConfig)).slice(0, 500)}`);
      return { handled: false };
    } finally {
      await imageBundle.imageResult.cleanup();
    }
  };
}
