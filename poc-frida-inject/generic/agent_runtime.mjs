import Electron, { Debugger } from "frida-electron-bridge";

// At runtime the Node side replaces the placeholder string literal with
// JSON.stringify(payload). Compiled once, no frida-compile needed on the target.
const payload = "__WBS_PAYLOAD_PLACEHOLDER__";

async function main() {
  const list = await Debugger.list();
  const page = list.find(x => x.type === "window") || list[0];
  if (!page) throw new Error("未找到可注入的窗口");
  send({ type: "target", id: page.id, title: page.title });
  const s = await Debugger.attach(page.id);

  const wrapped = "(function(){ try { " + payload + "\n ; return JSON.stringify({ ok: true }); } catch (e) { return JSON.stringify({ ok: false, err: String(e && e.stack || e) }); } })()";
  const t0 = Date.now();
  let res;
  try {
    res = await s.send("Runtime.evaluate", { expression: wrapped, awaitPromise: false, userGesture: true });
  } catch (e) {
    // bridge failed inside the target; let Node side retry
    send({ type: "fatal", msg: String((e && e.stack) || e) });
    return;
  }
  const value = res && res.result && typeof res.result.value === "string" ? res.result.value : null;
  const exception = res && res.exceptionDetails ? String(res.exceptionDetails.text) : null;
  const ok = !exception && !!value && value.includes('"ok":true');
  send({ type: "inject-result", ok, ms: Date.now() - t0, exception, resultValue: value ? value.slice(0, 600) : null });
  if (!ok) { await s.detach(); return; }

  try {
    await new Promise(r => setTimeout(r, 2500));
    const verify = await s.evaluate(`JSON.stringify({
      title: document.title,
      hasWidget: !!window.__wbsWidget,
      versionLine: (document.getElementById('wbs-version-line') || {}).textContent || null,
      acct: (document.getElementById('wbs-acct-count') || {}).textContent || null,
      total: (document.getElementById('wbs-acct-total') || {}).textContent || null,
      fab: (function(){ var e = document.getElementById('wbs-fab'); if(!e) return null; var r = e.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; })(),
      wbsCount: document.querySelectorAll('[id^=wbs]').length
    })`);
    send({ type: "verify", out: verify });
  } catch (e) {
    send({ type: "verify-error", msg: String((e && e.stack) || e) });
  }
  await s.detach();
}
main().catch(e => send({ type: "fatal", msg: String((e && e.stack) || e) }));
