// 负责监听事件的消息过滤、自动归档、问答与发送流程编排。
import { extractQuotedMessageText, questionFrom } from '../messages.mjs';
import { redactLog } from '../config.mjs';
import { answerQuestion, loadKnowledge, shouldAnswerQuotedMention } from '../knowledge.mjs';
import { replyText, submitReply } from '../reply.mjs';
import {
  TECHNICAL_COMMAND, eventConversationTitle, isAtMe, isQuoteAutoMentionOnly,
  looksLikeGeneratedReply, matchReplyTarget, mentionEntries, messageIdentity, messageText,
} from './filters.mjs';
import { lookupSenderIdentity, readState } from './state.mjs';
import { rememberMapEntry, rememberSet } from './utils.mjs';
import { emptyImageBundle, extractImageInfos, prepareMessageImages } from './images.mjs';
import { createArchiveHandler } from './archive.mjs';

export function createMessageHandler({
  baseConfig, autoArchiveEnabled, replyTargets, listenTargets, atTargets,
  selfAccountSenderIds, allowTextAtFallback, statePath, archiveStatePath,
  namesPath, imagesPath, controller, logTarget, filterOnly, once, send,
  shouldStop, requestStop, onAccepted,
}) {
  let state = null;
  const titleByCid = new Map();
  const seenAccepted = new Set();
  const ignored = new Set();
  const loggedTargetMessages = new Set();
  const sentTexts = [];
  const handleArchiveCandidate = createArchiveHandler({
    baseConfig, controller, logTarget, archiveStatePath, imagesPath, filterOnly,
  });

  async function handleMessage(msg, event) {
    if (!msg || typeof msg !== 'object') return;
    const cid = String(msg.conversationId || event.cid || '');
    if (!cid) return;
    const eventTitle = eventConversationTitle(event, cid);
    if (eventTitle) rememberMapEntry(titleByCid, cid, String(eventTitle));
    const title = titleByCid.get(cid) || eventTitle;
    const imageInfos = extractImageInfos(msg);
    const hasImages = imageInfos.length > 0;
    const customTitle = hasImages && typeof msg.extension?.biz_custom_title === 'string'
      ? msg.extension.biz_custom_title : '';
    const rawText = messageText(msg) || customTitle;
    const text = rawText || (hasImages ? '[图片]' : '');
    if (!text && !hasImages) return;

    const { key, messageId } = messageIdentity(cid, msg, text);
    if (ignored.has(key) || seenAccepted.has(key)) return;

    const matched = matchReplyTarget(cid, title, listenTargets);
    if (matched.status === 'pending-title') return;
    if (matched.status !== 'match') {
      rememberSet(ignored, key);
      return;
    }

    const quotedText = extractQuotedMessageText(msg);
    const atMe = isAtMe(msg, text, atTargets, allowTextAtFallback);
    const quoteAutoMention = autoArchiveEnabled && atMe && !!quotedText
      && isQuoteAutoMentionOnly(msg, text, atTargets);
    if (looksLikeGeneratedReply(rawText) || sentTexts.some(t => text.includes(t))) {
      rememberSet(ignored, key);
      return;
    }
    let senderId = msg.senderId !== undefined && msg.senderId !== null ? String(msg.senderId) : '';
    if (msg.isSelf === true && (!senderId || senderId === '0') && selfAccountSenderIds.length) {
      senderId = selfAccountSenderIds[0];
    }
    const identity = await lookupSenderIdentity(namesPath, senderId);
    let senderName = typeof msg.senderName === 'string' ? msg.senderName.trim() : '';
    if (!senderName) senderName = identity.name;

    const createdAt = Number(msg.createdAtMsec);
    const occurredAt = Number.isFinite(createdAt) && createdAt > 0 ? createdAt : (Number(event.ts) || Date.now());
    const answerConfig = {
      ...baseConfig,
      conversationIds: [cid],
      replyConversationId: matched.target ? cid : '',
    };

    // 与 redzone-poller 主模式一致：人工引用回复、含具体技术命令/快捷键或 @ 机器人的消息都先判断归档。
    const archiveCandidate = autoArchiveEnabled
      && (!!quotedText || TECHNICAL_COMMAND.test(text) || atMe);
    if (archiveCandidate) {
      const archiveConfig = { ...answerConfig, replyConversationId: cid };
      rememberSet(seenAccepted, key);
      const archiveOutcome = await handleArchiveCandidate({
        cid, title, messageId, text, quotedText, key, senderId, senderName,
        occurredAt, imageInfos, hasImages, effectiveConfig: archiveConfig,
      });
      if (archiveOutcome?.handled) {
        if (once) requestStop();
        return;
      }
      if (!atMe) {
        rememberSet(ignored, key);
        if (once) requestStop();
        return;
      }
      if (quoteAutoMention) {
        let decision = { shouldAnswer: false, reason: '引用@判断未执行' };
        try {
          decision = await shouldAnswerQuotedMention({
            groupTitle: title,
            sender: senderName || senderId,
            message: text,
            quotedMessage: quotedText,
            hasImages,
          }, answerConfig, controller.signal);
        } catch (error) {
          if (controller.signal.aborted) throw error;
          decision = {
            shouldAnswer: false,
            reason: `引用@判断失败：${redactLog(String(error?.message ?? error), baseConfig).slice(0, 300)}`,
          };
        }
        logTarget({
          type: 'quote_mention_decision', cid, title, messageId,
          sender: senderName || senderId,
          shouldAnswer: decision.shouldAnswer, reason: decision.reason,
        });
        if (!decision.shouldAnswer) {
          rememberSet(ignored, key);
          if (once) requestStop();
          return;
        }
      }
    } else if (!atMe || quoteAutoMention) {
      rememberSet(ignored, key);
      return;
    }

    rememberSet(seenAccepted, key);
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

    const question = questionFrom(message, answerConfig, Date.now(), reason => {
      logTarget({
        type: 'message_skipped', cid, title, messageId: message.messageId,
        contentType: typeof message.content, reason,
      });
    });
    if (!question) return;

    onAccepted();
    logTarget({
      type: 'message_accepted', cid, title, messageId: message.messageId,
      sender: message.sender, question,
      ...(hasImages ? { imageCount: imageInfos.length } : {}),
      atOpenIds: mentionEntries(msg.atOpenIds),
    });

    if (filterOnly) {
      if (once) requestStop();
      return;
    }

    let imageBundle = emptyImageBundle();
    try {
      if (hasImages) {
        imageBundle = await prepareMessageImages({
          controller, imagesPath, imageInfos, messageId: message.messageId, occurredAt, effectiveConfig: answerConfig,
          readLabel: '图片读取失败', describeLabel: '图片识别失败',
        });
        if (imageBundle.imageResult.paths.length) {
          logTarget({
            type: 'image_resolved', cid, messageId: message.messageId,
            count: imageBundle.imageResult.paths.length, recognized: !!imageBundle.imageText,
          });
        }
      }
      const documents = await loadKnowledge(answerConfig, controller.signal);
      const draft = await answerQuestion(
        question, documents, answerConfig, controller.signal, undefined,
        imageBundle.imageResult.paths, imageBundle.imageText, quotedText,
      );
      const reply = replyText(draft, documents);
      const draftLog = {
        type: 'draft', cid, title, messageId: message.messageId, sender: message.sender,
        ...(hasImages ? { imageCount: imageBundle.imageResult.paths.length, imageDescription: imageBundle.imageDescription } : {}),
        ...(quotedText ? { quotedText } : {}),
        question, ...draft, text: reply,
      };
      logTarget(draftLog);

      if (!draftLog.supported) {
        logTarget({
          type: 'send_skipped', cid, messageId: message.messageId,
          reason: '没有找到知识库依据，不回复',
        });
        if (once) requestStop();
        return;
      }

      if (send) {
        const target = replyTargets.get(cid)
          || (matched.target && replyTargets.get(matched.target.conversation))
          || (title && replyTargets.get(title.trim()))
          || null;
        if (target) {
          if (!state) state = await readState(statePath);
          const sendConfig = {
            ...answerConfig,
            replyConversationId: cid,
            selfReply: target.selfReply === true,
            webhookToken: target.webhookToken,
            webhookSecret: target.webhookSecret,
          };
          sentTexts.push(reply);
          if (sentTexts.length > 100) sentTexts.shift();
          const sent = await submitReply(
            message, reply, sendConfig, state, statePath, controller.signal, fetch,
          );
          logTarget({
            type: 'send_submitted', cid, messageId: message.messageId, status: sent.status,
          });
        } else {
          logTarget({
            type: 'send_skipped', messageId: message.messageId,
            reason: `消息所在会话 cid=${cid} 不在 replyTargets 中`,
          });
        }
      }
      if (once) requestStop();
    } finally {
      await imageBundle.imageResult.cleanup();
    }
  }

  async function logConversationMessage(msg, event) {
    const cid = String(msg.conversationId || event.cid || '');
    if (!cid) return;
    const eventTitle = eventConversationTitle(event, cid);
    if (eventTitle) rememberMapEntry(titleByCid, cid, String(eventTitle));
    const title = titleByCid.get(cid) || eventTitle;
    const matched = matchReplyTarget(cid, title, listenTargets);
    if (matched.status !== 'match') return;
    const localId = msg.localId ? String(msg.localId) : '';
    const rawId = msg.messageId !== undefined && msg.messageId !== null ? String(msg.messageId) : '';
    const dedupeKey = localId
      ? `${cid}:local:${localId}`
      : `${cid}:${rawId || String(msg.updateTS || '')}`;
    if (loggedTargetMessages.has(dedupeKey)) return;
    rememberSet(loggedTargetMessages, dedupeKey, 5000);
    let senderId = msg.senderId !== undefined && msg.senderId !== null ? String(msg.senderId) : '';
    if (msg.isSelf === true && (!senderId || senderId === '0') && selfAccountSenderIds.length) {
      senderId = selfAccountSenderIds[0];
    }
    const identity = await lookupSenderIdentity(namesPath, senderId, 0);
    let senderName = typeof msg.senderName === 'string' ? msg.senderName.trim() : '';
    if (!senderName) senderName = identity.name;
    const sender = senderName || (senderId && senderId !== '0' ? senderId : (msg.isSelf === true ? '本机账号' : '未知'));
    const imageInfos = extractImageInfos(msg);
    const hasImages = imageInfos.length > 0;
    const customTitle = hasImages && typeof msg.extension?.biz_custom_title === 'string'
      ? msg.extension.biz_custom_title : '';
    let content = messageText(msg) || customTitle;
    if (hasImages) {
      if (!content) content = '[图片]';
      else if (!/\[图片(?:消息)?\]/u.test(content)) content = `${content} [图片]`;
    }
    const eventTs = Number(event.ts);
    const logTime = Number.isFinite(eventTs) && eventTs > 0
      ? eventTs
      : (Number(msg.createdAtMsec) || Number(msg.updateTS) || Date.now());
    logTarget({
      type: 'conversation_message',
      cid,
      title,
      messageId: rawId || String(msg.localId || ''),
      sender,
      ...(senderName && senderId ? { senderId } : {}),
      ...(msg.isSelf === true ? { isSelf: true } : {}),
      text: content || '[无文本消息]',
      ...(event.newIndex !== undefined ? { newIndex: event.newIndex } : {}),
      ...(event.rollback ? { rollback: event.rollback } : {}),
    }, logTime);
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
      if (c && t && (!event.cid || String(event.cid) === String(c))) {
        rememberMapEntry(titleByCid, String(c), String(t));
      }
    }
    if (event.cid) {
      const t = eventConversationTitle(event, event.cid);
      if (t) rememberMapEntry(titleByCid, String(event.cid), t);
    }
    if (event.kind === 'conv.lastMessageUpdated') {
      const last = event.lastMessage;
      if (!last || typeof last !== 'object') return;
      try {
        await logConversationMessage(last, event);
      } catch (error) {
        if (!controller.signal.aborted) {
          console.error(`目标会话消息日志写入失败：${JSON.stringify(redactLog(String(error?.message ?? error), baseConfig)).slice(0, 300)}`);
        }
      }
      if (last.isSelf !== true) return;
      if (!last.messageId || (!last.text && !last.content)) return;
      const msg = { ...last, conversationId: last.conversationId || event.cid };
      if (shouldStop() || controller.signal.aborted) return;
      try {
        await handleMessage(msg, event);
      } catch (error) {
        if (!controller.signal.aborted) {
          console.error(`本条消息未完成处理：${JSON.stringify(redactLog(String(error?.message ?? error), baseConfig))}`);
        }
      }
      return;
    }
    if (event.kind !== 'msg.service' && event.kind !== 'msg.convModel' && event.kind !== 'msg.convListModel') return;
    const messages = Array.isArray(event.messages) ? event.messages : [];
    for (const msg of messages) {
      if (shouldStop() || controller.signal.aborted) break;
      try {
        await logConversationMessage(msg, event);
      } catch (error) {
        if (!controller.signal.aborted) {
          console.error(`目标会话消息日志写入失败：${JSON.stringify(redactLog(String(error?.message ?? error), baseConfig)).slice(0, 300)}`);
        }
      }
      try {
        await handleMessage(msg, event);
      } catch (error) {
        if (controller.signal.aborted) break;
        console.error(`本条消息未完成处理：${JSON.stringify(redactLog(String(error?.message ?? error), baseConfig))}`);
      }
      if (shouldStop()) break;
    }
  }

  return { handleLine };
}
