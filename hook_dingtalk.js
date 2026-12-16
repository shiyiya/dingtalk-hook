'use strict';

// 依赖：由 Python 启动器在脚本前拼接 Frida 17 的 ObjC bridge，并提供全局 ObjC。
// 仅观察参数并上报事件，不修改参数、不替换实现。

const EVENTS = [];
const hookSpecs = [
  {
    id: 'msg.service',
    cls: 'DTMojoMessageService',
    sel: '- didUpdatedNewMessagesWithCid:newMessages:',
    offset: 0x131ba50,
    args: [
      { idx: 2, kind: 'string', name: 'cid' },
      { idx: 3, kind: 'array', name: 'newMessages', max: 3 },
    ],
  },
  {
    id: 'msg.convModel',
    cls: 'DTConversationModel',
    sel: '- messageService:didUpdatedNewMessagesWithCid:newMessages:',
    offset: 0x1c689d4,
    args: [
      { idx: 2, kind: 'object', name: 'messageService' },
      { idx: 3, kind: 'string', name: 'cid' },
      { idx: 4, kind: 'array', name: 'newMessages', max: 3 },
    ],
  },
  {
    id: 'msg.convListModel',
    cls: 'DTConversationListModel',
    sel: '- messageService:didUpdatedNewMessagesWithCid:newMessages:',
    offset: 0x16092c0,
    args: [
      { idx: 2, kind: 'object', name: 'messageService' },
      { idx: 3, kind: 'string', name: 'cid' },
      { idx: 4, kind: 'array', name: 'newMessages', max: 3 },
    ],
  },
  {
    id: 'conv.add',
    cls: 'DTConversationListModel',
    sel: '- addConversation:index:',
    offset: 0x15fe540,
    args: [
      { idx: 2, kind: 'object', name: 'conversation' },
      { idx: 3, kind: 'int', name: 'index' },
    ],
  },
  {
    id: 'conv.update',
    cls: 'DTConversationListModel',
    sel: '- updateConversation:type:index:',
    offset: 0x1600298,
    args: [
      { idx: 2, kind: 'object', name: 'conversation' },
      { idx: 3, kind: 'int', name: 'type' },
      { idx: 4, kind: 'int', name: 'index' },
    ],
  },
  {
    id: 'conv.conversationDidDelete',
    cls: 'DTMojoConversationService',
    sel: '- conversationDidDelete:',
    offset: 0x2d96ec,
    args: [{ idx: 2, kind: 'object', name: 'cidOrServiceArg' }],
  },
  {
    id: 'conv.listModelDidDelete',
    cls: 'DTConversationListModel',
    sel: '- conversationService:didDelete:',
    offset: 0x16032a4,
    args: [
      { idx: 2, kind: 'object', name: 'conversationService' },
      { idx: 3, kind: 'object', name: 'cid' },
    ],
  },
  {
    id: 'conv.lastMessageUpdated',
    cls: 'DTConversationListModel',
    sel: '- conversationService:conversationDidUpdatedLastMessageWithId:lastMessage:newIndex:rollback:',
    offset: 0x16019d0,
    args: [
      { idx: 2, kind: 'object', name: 'conversationService' },
      { idx: 3, kind: 'object', name: 'cid' },
      { idx: 4, kind: 'object', name: 'lastMessage' },
      { idx: 5, kind: 'int', name: 'newIndex' },
      { idx: 6, kind: 'bool', name: 'rollback' },
    ],
  },
  {
    id: 'delegate.added',
    cls: 'DTStreamLineListController',
    sel: '- conversationListModel:didAddedConversation:index:',
    offset: 0x12d6960,
    args: [
      { idx: 2, kind: 'object', name: 'conversationListModel' },
      { idx: 3, kind: 'object', name: 'conversation' },
      { idx: 4, kind: 'int', name: 'index' },
    ],
  },
  {
    id: 'delegate.updated',
    cls: 'DTStreamLineListController',
    sel: '- conversationListModel:didUpdatedConversation:type:index:',
    offset: 0x12d7a24,
    args: [
      { idx: 2, kind: 'object', name: 'conversationListModel' },
      { idx: 3, kind: 'object', name: 'conversation' },
      { idx: 4, kind: 'int', name: 'type' },
      { idx: 5, kind: 'int', name: 'index' },
    ],
  },
  {
    id: 'delegate.deleted',
    cls: 'DTStreamLineListController',
    sel: '- conversationListModel:didDeleteConversation:index:',
    offset: 0x12d7dd0,
    args: [
      { idx: 2, kind: 'object', name: 'conversationListModel' },
      { idx: 3, kind: 'object', name: 'conversation' },
      { idx: 4, kind: 'int', name: 'index' },
    ],
  },
  {
    id: 'delegate.chat.updated',
    cls: 'DTChatConversationListController',
    sel: '- conversationListModel:didUpdatedConversation:type:index:',
    offset: 0x1330be8,
    args: [
      { idx: 2, kind: 'object', name: 'conversationListModel' },
      { idx: 3, kind: 'object', name: 'conversation' },
      { idx: 4, kind: 'int', name: 'type' },
      { idx: 5, kind: 'int', name: 'index' },
    ],
  },
  {
    id: 'delegate.chat.added',
    cls: 'DTChatConversationListController',
    sel: '- conversationListModel:didAddedConversation:index:',
    offset: 0x1330aec,
    args: [
      { idx: 2, kind: 'object', name: 'conversationListModel' },
      { idx: 3, kind: 'object', name: 'conversation' },
      { idx: 4, kind: 'int', name: 'index' },
    ],
  },
  {
    id: 'delegate.disband',
    cls: 'DTChatConversationListController',
    sel: '- conversationListModel:didDisbandConversation:index:fromRemote:',
    offset: 0x1331040,
    args: [
      { idx: 2, kind: 'object', name: 'conversationListModel' },
      { idx: 3, kind: 'object', name: 'conversation' },
      { idx: 4, kind: 'int', name: 'index' },
      { idx: 5, kind: 'bool', name: 'fromRemote' },
    ],
  },
  {
    id: 'delegate.kickout',
    cls: 'DTChatConversationListController',
    sel: '- conversationListModel:didKickOutConversation:index:',
    offset: 0x13312a4,
    args: [
      { idx: 2, kind: 'object', name: 'conversationListModel' },
      { idx: 3, kind: 'object', name: 'conversation' },
      { idx: 4, kind: 'int', name: 'index' },
    ],
  },
];

function safe(fn, fallback) {
  try {
    const v = fn();
    return v === undefined ? fallback : v;
  } catch (e) {
    return fallback;
  }
}

function callString(obj, sel) {
  return safe(() => {
    if (!obj.respondsToSelector_(ObjC.selector(sel))) return undefined;
    const v = obj[sel]();
    if (v === null || v === undefined) return undefined;
    if (v.isKindOfClass_(ObjC.classes.NSString)) return v.toString();
    return String(v);
  });
}

function summarizeObject(ptr) {
  if (ptr.isNull()) return null;
  const obj = new ObjC.Object(ptr);
  const summary = { cls: safe(() => obj.$className, '?') };
  const mid = callString(obj, 'messageId');
  if (mid !== undefined) summary.messageId = mid;
  const cid = callString(obj, 'conversationId');
  if (cid !== undefined) summary.conversationId = cid;
  const mtype = safe(() => {
    if (!obj.respondsToSelector_(ObjC.selector('messageType'))) return undefined;
    return String(obj.messageType());
  });
  if (mtype !== undefined) summary.messageType = mtype;
  const sender = callString(obj, 'senderId');
  if (sender !== undefined) summary.senderId = sender;
  return summary;
}

function summarizeArray(ptr, spec) {
  if (ptr.isNull()) return null;
  const arr = new ObjC.Object(ptr);
  const count = safe(() => arr.count(), 0);
  const n = Math.min(count, spec.max || 3);
  const items = [];
  for (let i = 0; i < n; i++) {
    const item = safe(() => arr.objectAtIndex_(i), null);
    items.push(item ? summarizeObject(item.handle) : null);
  }
  return { count: Number(count), items };
}

function readArg(args, spec) {
  const raw = args[spec.idx];
  if (!raw) return undefined;
  switch (spec.kind) {
    case 'string':
      if (raw.isNull()) return null;
      return safe(() => new ObjC.Object(raw).toString(), null);
    case 'object':
      return summarizeObject(raw);
    case 'array':
      return summarizeArray(raw, spec);
    case 'int':
      return safe(() => raw.toInt32(), 0);
    case 'bool':
      return safe(() => raw.toInt32() !== 0, false);
    default:
      return undefined;
  }
}

function makeOnEnter(spec) {
  return function onEnter(args) {
    const payload = { type: 'event', hook: spec.id, cls: spec.cls, sel: spec.sel, args: {} };
    for (const a of spec.args) {
      payload.args[a.name] = readArg(args, a);
    }
    send(payload);
  };
}

const status = {
  type: 'status',
  pid: Process.id,
  arch: Process.arch,
  mainModule: null,
  hooks: [],
  missing: [],
  offsetChecks: [],
};

safe(() => {
  const m = Process.mainModule;
  status.mainModule = { name: m.name, base: m.base.toString(), size: m.size };
  for (const spec of hookSpecs) {
    const addr = m.base.add(spec.offset);
    let readable = false;
    try {
      addr.readByte();
      readable = true;
    } catch (e) {
      readable = false;
    }
    status.offsetChecks.push({ hook: spec.id, offset: '0x' + spec.offset.toString(16), address: addr.toString(), readable });
  }
});

for (const spec of hookSpecs) {
  const cls = safe(() => ObjC.classes[spec.cls], null);
  const method = cls ? safe(() => cls[spec.sel], null) : null;
  if (!cls || !method) {
    status.missing.push({ hook: spec.id, cls: spec.cls, sel: spec.sel, clsFound: !!cls, methodFound: !!method });
    continue;
  }
  try {
    Interceptor.attach(method.implementation, { onEnter: makeOnEnter(spec) });
    status.hooks.push({
      hook: spec.id,
      cls: spec.cls,
      sel: spec.sel,
      imp: method.implementation.toString(),
      offset: '0x' + spec.offset.toString(16),
    });
  } catch (e) {
    status.missing.push({ hook: spec.id, cls: spec.cls, sel: spec.sel, error: String(e) });
  }
}

send(status);
