import Electron, { Debugger } from "frida-electron-bridge";

// Frida agent for the local fake-CDP bridge (Route 2).
// It runs inside the WorkBuddy main process (via frida-electron-bridge isolate
// adoption) and proxies CDP commands onto Electron's `webContents.debugger`.

const sessions = new Map(); // sid -> { session, pageId, handler }
let seq = 0;

function toPlain(v) {
  if (v === undefined || v === null) return v;
  try {
    return JSON.parse(JSON.stringify(v));
  } catch (_) {
    return v;
  }
}

function makeSid() {
  seq += 1;
  return "s" + seq + "-" + Math.floor(Math.random() * 1e6).toString(36);
}

rpc.exports = {
  async list() {
    const list = await Debugger.list();
    return toPlain(list || []);
  },

  async open(pageId) {
    const idNum = typeof pageId === "number" ? pageId : Number(pageId);
    if (!Number.isFinite(idNum)) throw new Error("bad page id: " + pageId);
    const session = await Debugger.attach(idNum);
    const sid = makeSid();
    const entry = { session, pageId: idNum, handler: null };
    sessions.set(sid, entry);
    try {
      const handler = (method, params) => {
        if (!sessions.has(sid)) return;
        try {
          send({
            type: "cdp-event",
            sid,
            method: method,
            params: toPlain(params) || {},
          });
        } catch (_) {
          // ignore send failures while detaching
        }
      };
      entry.handler = handler;
      await session.addEventHandler(handler);
    } catch (e) {
      // event subscription is best-effort; command proxying still works
    }
    return sid;
  },

  async send(sid, method, params) {
    const entry = sessions.get(sid);
    if (!entry) throw new Error("unknown session: " + sid);
    const res = await entry.session.send(method, params || {});
    const plain = toPlain(res);
    return plain === undefined || plain === null ? {} : plain;
  },

  async close(sid) {
    const entry = sessions.get(sid);
    if (!entry) return true;
    sessions.delete(sid);
    // webContents.debugger is shared by all sessions on the same page:
    // only detach when the last session for that page goes away.
    let stillUsed = false;
    for (const e of sessions.values()) {
      if (e.pageId === entry.pageId) { stillUsed = true; break; }
    }
    if (!stillUsed) {
      try {
        await entry.session.detach();
      } catch (_) {
        // ignore double-detach
      }
    }
    return true;
  },
};

async function main() {
  try {
    const list = await Debugger.list();
    send({ type: "ready", targets: toPlain(list || []) });
  } catch (e) {
    send({ type: "fatal", msg: String((e && e.stack) || e) });
  }
}

main();
