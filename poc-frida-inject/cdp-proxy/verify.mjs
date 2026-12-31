// Quick end-to-end check of the fake CDP endpoint: evaluate a probe in the
// WorkBuddy renderer through the proxy's WebSocket, same way the daemon does.
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const WebSocket = require("ws");

const port = Number(process.argv[2] || 9222);
const wsUrl = process.argv[3] || `ws://127.0.0.1:${port}/devtools/page/1`;

const ws = new WebSocket(wsUrl);
let id = 0;
const pending = new Map();
const timer = setTimeout(() => { console.error("TIMEOUT"); process.exit(2); }, 8000);

function call(method, params) {
  return new Promise((resolve, reject) => {
    const myId = ++id;
    pending.set(myId, { resolve, reject });
    ws.send(JSON.stringify({ id: myId, method, params: params || {} }));
  });
}

ws.on("message", (data) => {
  let msg;
  try { msg = JSON.parse(data.toString("utf8")); } catch { return; }
  if (msg.id === undefined) return;
  const p = pending.get(msg.id);
  if (!p) return;
  pending.delete(msg.id);
  if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
  else p.resolve(msg.result || {});
});

ws.on("open", async () => {
  try {
    const expr = `JSON.stringify({
      url: location.href,
      title: document.title,
      hasWidget: !!window.__wbsWidget,
      versionLine: (document.getElementById('wbs-version-line') || {}).textContent || null,
      acct: (document.getElementById('wbs-acct-count') || {}).textContent || null,
      total: (document.getElementById('wbs-acct-total') || {}).textContent || null,
      wbsNodes: document.querySelectorAll('[id^=wbs]').length,
      fab: (function(){ var e = document.getElementById('wbs-fab'); if(!e) return null; var r = e.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; })()
    })`;
    const res = await call("Runtime.evaluate", { expression: expr, returnByValue: true });
    console.log("RESULT:", res && res.result ? res.result.value : JSON.stringify(res));
    const fr = await call("Page.getFrameTree", {});
    console.log("FRAME_OK:", !!(fr && fr.frameTree && fr.frameTree.frame && fr.frameTree.frame.url));
  } catch (e) {
    console.error("EVAL_ERROR:", String(e && e.message || e));
    process.exitCode = 1;
  } finally {
    clearTimeout(timer);
    ws.close();
    setTimeout(() => process.exit(process.exitCode || 0), 300);
  }
});
ws.on("error", (e) => { console.error("WS_ERROR:", String(e && e.message || e)); process.exit(1); });
