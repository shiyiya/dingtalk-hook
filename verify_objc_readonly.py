"""Read-only ObjC/module verification for PingDing (must run with sudo on hardened runtime)."""
import sys
import time
from pathlib import Path

import frida
import frida_tools

BRIDGE_JS = (Path(frida_tools.__file__).parent / "bridges" / "objc.js").read_text(encoding="utf-8")

AGENT_JS = r"""
const ObjC = bridge;

function summarizeModule(name) {
  const m = Process.findModuleByName(name);
  return m ? { name: m.name, base: m.base.toString(), size: m.size } : null;
}

const result = {
  pid: Process.id,
  arch: Process.arch,
  modules: ['GaeaMac', 'libdtnest_module.dylib', 'libdtnest.dylib'].map(summarizeModule),
  classes: {},
  protocols: {},
  exportChecks: {},
};

const classNames = [
  'DTConversationModel',
  'DTConversationListModel',
  'DTConversationImp',
  'DTChatConversationListController',
];

for (const name of classNames) {
  const c = ObjC.classes[name];
  if (!c) {
    result.classes[name] = null;
    continue;
  }
  const own = c.$ownMethods;
  const matched = own.filter((m) => /didUpdatedNewMessages|didAddedConversation|didUpdatedConversation|didDeleteConversation|conversationDidUpdatedLastMessage|initWithConversation|initWithDelegate/.test(m));
  result.classes[name] = {
    exists: true,
    ownMethodCount: own.length,
    matchedSelectors: matched.slice(0, 25),
  };
}

const protocolNames = ['DTConversationModelDelegate', 'DTConversationListModelDelegate'];
for (const name of protocolNames) {
  const p = ObjC.protocols ? ObjC.protocols[name] : null;
  result.protocols[name] = p
    ? p.methods.filter((m) => /didUpdatedNewMessages|didAddedConversation|didUpdatedConversation|didDeleteConversation|conversationDidUpdatedLastMessage|didDisband|didKick/.test(m)).slice(0, 25)
    : null;
}

const checks = [
  ['libdtnest_module.dylib', { 0x5aa794: 'SyncHandler::OnReceiveMessage#1', 0x5aa7e8: 'SyncHandler::OnReceiveMessage#2', 0x5aa844: 'SyncHandler::OnReceiveMessageV2#1', 0x5aa898: 'SyncHandler::OnReceiveMessageV2#2' }],
  ['GaeaMac', { 0x3b8fa0: 'AccsServicePushListener::OnRecvData', 0x3b98a4: 'AccsServicePushListener::Dispatch', 0x39a250: 'UserAgent::Subscribe', 0x434294: 'MessageFilter::ProcessPush' }],
];
for (const [modName, offsets] of checks) {
  const m = Process.findModuleByName(modName);
  if (!m) {
    result.exportChecks[modName] = null;
    continue;
  }
  const entries = {};
  for (const [off, label] of Object.entries(offsets)) {
    const addr = m.base.add(ptr(off));
    let readable = false;
    try {
      addr.readByte();
      readable = true;
    } catch (e) {
      readable = false;
    }
    entries[label] = { offset: off, address: addr.toString(), readable };
  }
  result.exportChecks[modName] = entries;
}

send(result);
"""


def main() -> int:
    pid = int(sys.argv[1]) if len(sys.argv) > 1 else 1316
    session = frida.attach(pid)
    script = session.create_script(BRIDGE_JS + "\n" + AGENT_JS)
    messages = []
    script.on("message", lambda message, data: messages.append(message))
    script.load()
    time.sleep(1.5)
    session.detach()
    for message in messages:
        print(message)
    return 0 if any(m.get("type") == "send" for m in messages) else 1


if __name__ == "__main__":
    raise SystemExit(main())
