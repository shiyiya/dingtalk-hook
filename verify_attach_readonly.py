import sys
import time
import frida

pid = int(sys.argv[1]) if len(sys.argv) > 1 else 1316
code = r"""
console.log('ObjC typeof:', typeof ObjC);
console.log('Java typeof:', typeof Java);
const mods = Process.enumerateModules().filter(m => /GaeaMac|libdtnest_module|libdtnest\.dylib/.test(m.path));
for (const m of mods) {
  console.log('MOD', m.name, m.base, 'size=0x' + m.size.toString(16));
}
send({ ok: true, objcType: typeof ObjC });
"""

session = frida.attach(pid)
script = session.create_script(code)
script.on("message", lambda message, data: print("MSG", message))
script.load()
time.sleep(1.5)
session.detach()
print("detached")
