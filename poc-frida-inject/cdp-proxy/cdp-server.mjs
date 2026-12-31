// Route 2: local fake-CDP proxy for WorkDaddy v5.2.0.21 daemon.
// Exposes CDP HTTP endpoints (/json/version, /json/list) and WebSocket
// (/devtools/page/<id>) on 127.0.0.1:9222 and forwards commands to WorkBuddy's
// renderer through frida-electron-bridge (`webContents.debugger`).
//
// Can be used either as a CLI (`node cdp-server.mjs [--port 9222]`) or as a
// module: `import { createCdpProxy } from "./cdp-server.mjs"`.

import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import frida from "frida";
import { WebSocketServer } from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOST = "127.0.0.1";

function defaultLog(...a) {
  const t = new Date().toISOString().slice(11, 23);
  console.log(`[${t}]`, ...a);
}

export function createCdpProxy(opts = {}) {
  const port = Number(opts.port || 9222);
  const debug = opts.debug ?? false;
  const out = opts.log || defaultLog;
  const agentPath = opts.agentPath || path.join(__dirname, "agent_cdp.bundle.js");
  const agentSrc = opts.agentSrc || fs.readFileSync(agentPath, "utf8");
  const onEvent = typeof opts.onEvent === "function" ? opts.onEvent : null;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Active daemon page WebSockets; the page id changes when WorkBuddy restarts,
  // so on Frida detach/re-attach the old agent session ids are dead and these
  // sockets must be closed to force the daemon to reconnect and open a fresh session.
  const pageSockets = new Set();

  const log = (...a) => out(...a);
  const dbg = (...a) => { if (debug) log(...a); };

  // ------------------------------------------------------------ frida bridge

  const bridge = {
    ready: false,
    pid: null,
    session: null,
    script: null,
    stopped: false,
    wsBySid: new Map(), // sid -> Set<WebSocket>
    listeners: new Set(), // event listeners (p)
    timer: null,

    findMainPid() {
      try {
        const raw = execFileSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-Command",
            "$p = @(Get-CimInstance Win32_Process -Filter \"Name='WorkBuddy-app.exe'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -notmatch '--type=' })[0]; if($p){ Write-Output $p.ProcessId }",
          ],
          { encoding: "utf8", timeout: 5000, windowsHide: true }
        ).trim();
        const n = Number(raw);
        return Number.isFinite(n) && n > 0 ? n : 0;
      } catch {
        return 0;
      }
    },

    dispatchEvent(p) {
      const sendTo = (ws) => {
        if (ws.readyState !== 1) return;
        try {
          ws.send(JSON.stringify({ method: p.method, params: p.params || {} }));
        } catch (_) {}
      };
      const set = this.wsBySid.get(p.sid);
      if (set) for (const ws of set) sendTo(ws);
      for (const l of [...this.listeners]) {
        try { l(p); } catch (_) {}
      }
      if (onEvent) { try { onEvent(p); } catch (_) {} }
      dbg(`event ${p.method} sid=${p.sid}`);
    },

    async rpc(name, ...args) {
      if (!this.ready || !this.script) throw new Error("frida bridge not ready");
      const call = this.script.exports[name](...args);
      return await Promise.race([
        call,
        sleep(20000).then(() => { throw new Error(`rpc timeout: ${name}`); }),
      ]);
    },

    pidAlive(pid) {
      if (!pid) return false;
      try { process.kill(pid, 0); return true; } catch { return false; }
    },

    async tryConnectOnce(knownPid) {
      const t0 = Date.now();
      const pid = knownPid || this.findMainPid();
      if (!pid) return false;
      let session = null;
      let script = null;
      try {
        const device = await frida.getLocalDevice();
        session = await device.attach(pid);
        script = await session.createScript(agentSrc);
      } catch (e) {
        try { if (session) await session.detach(); } catch {}
        return false;
      }

      let settled = false;
      let resolveReady;
      const readyPromise = new Promise((r) => { resolveReady = r; });
      const settle = (ok, detail) => {
        if (settled) return;
        settled = true;
        resolveReady({ ok, detail });
      };

      script.message.connect((message) => {
        const p = message.payload ?? message;
        if (!p || typeof p !== "object") return;
        if (p.type === "ready") settle(true, p);
        else if (p.type === "fatal") settle(false, p.msg || "fatal");
        else if (p.type === "cdp-event") {
          if (this.script === script) this.dispatchEvent(p);
        }
      });

      session.detached.connect(() => {
        if (this.session === session) {
          log("[frida] 与 WorkBuddy 断开，准备重新接管");
          this.ready = false;
          this.pid = 0;
          this.session = null;
          this.script = null;
          this.wsBySid.clear();
          for (const ws of [...pageSockets]) {
            try { ws.close(1012, "frida bridge disconnected"); } catch {}
          }
          pageSockets.clear();
        }
      });

      try {
        await script.load();
      } catch (e) {
        try { await script.unload(); } catch {}
        try { await session.detach(); } catch {}
        return false;
      }

      const res = await Promise.race([
        readyPromise,
        sleep(3500).then(() => ({ ok: false, detail: "timeout" })),
      ]);
      dbg(`attempt pid=${pid} ok=${res.ok} detail=${typeof res.detail === "string" ? res.detail : "ready"} ms=${Date.now() - t0}`);

      if (!res.ok) {
        try { await script.unload(); } catch {}
        try { await session.detach(); } catch {}
        return false;
      }

      this.pid = pid;
      this.session = session;
      this.script = script;
      this.ready = true;
      log(`[frida] 已接管 WorkBuddy 主进程 (PID=${pid})`);
      return true;
    },

    startLoop() {
      let attempts = 0;
      let idleLogAt = 0;
      const tick = async () => {
        if (this.stopped) return;
        if (this.ready) {
          attempts = 0;
          this.timer = setTimeout(tick, 500);
          return;
        }
        // Re-probe the main process only when we don't have a live PID;
        // when WorkBuddy is not running, poll gently (2s) instead of spawning
        // powershell every 250ms.
        let pid = this.pid;
        if (!this.pidAlive(pid)) {
          pid = this.findMainPid();
          this.pid = pid;
          if (!pid) {
            if (Date.now() >= idleLogAt) {
              log("[frida] 未检测到 WorkBuddy 主进程，等待其启动 ...");
              idleLogAt = Date.now() + 15000;
            }
            this.timer = setTimeout(tick, 2000);
            return;
          }
        }
        attempts += 1;
        let ok = false;
        try {
          ok = await this.tryConnectOnce(pid);
        } catch (e) {
          dbg("connect error", String(e && e.message || e));
        }
        if (ok) {
          attempts = 0;
        } else if (attempts === 1 || attempts % 25 === 0) {
          log(`[frida] 等待 isolate 接管重试 (第 ${attempts} 次)`);
        }
        if (!this.stopped) this.timer = setTimeout(tick, ok ? 500 : 250);
      };
      tick();
    },

    stop() {
      this.stopped = true;
      if (this.timer) clearTimeout(this.timer);
    },
  };

  // -------------------------------------------------------------- HTTP layer

  const UA = "WorkBuddy/5.14.2 Electron/37.10.3 Frida-CDP-Bridge/1.0";

  function sendJson(res, status, obj) {
    const body = Buffer.from(JSON.stringify(obj), "utf8");
    res.writeHead(status, {
      "Content-Type": "application/json; charset=UTF-8",
      "Content-Length": body.length,
      "Cache-Control": "no-cache",
      "Access-Control-Allow-Origin": "*",
    });
    res.end(body);
  }

  async function listCdpTargets() {
    const raw = await bridge.rpc("list");
    const arr = Array.isArray(raw) ? raw : [];
    const result = [];
    for (const t of arr) {
      if (!t || t.id === undefined || t.id === null) continue;
      const url = String(t.url || "");
      if (/^(devtools|chrome-extension|chrome):\/\//i.test(url)) continue;
      const rawType = String(t.type || "");
      const type = rawType === "window" || rawType === "webview" || rawType === "backgroundPage" || rawType === "page" ? "page" : rawType || "page";
      if (type !== "page") continue;
      const id = String(t.id);
      result.push({
        description: "",
        devtoolsFrontendUrl: `devtools://devtools/bundled/inspector.html?ws=${HOST}:${port}/devtools/page/${id}`,
        id,
        title: String(t.title || ""),
        type: "page",
        url,
        webSocketDebuggerUrl: `ws://${HOST}:${port}/devtools/page/${id}`,
      });
    }
    return result;
  }

  const server = http.createServer(async (req, res) => {
    let u;
    try {
      u = new URL(req.url, `http://${HOST}:${port}`);
    } catch {
      return sendJson(res, 400, { error: "bad request" });
    }
    const pathname = u.pathname;

    if (pathname === "/json/version" || pathname === "/json/version/") {
      return sendJson(res, 200, {
        "Browser": "WorkBuddy/5.14.2",
        "Protocol-Version": "1.3",
        "User-Agent": UA,
        "V8-Version": "13.8",
        "WebKit-Version": "537.36",
        "webSocketDebuggerUrl": `ws://${HOST}:${port}/devtools/browser/frida-bridge`,
      });
    }

    if (pathname === "/json/list" || pathname === "/json" || pathname === "/json/list/") {
      if (!bridge.ready) return sendJson(res, 503, []);
      try {
        const list = await listCdpTargets();
        dbg("targets:", list.map((x) => `${x.id}:${x.type}:${x.title}`).join(" | "));
        return sendJson(res, 200, list);
      } catch (e) {
        log("[http] /json/list error:", String(e && e.message || e));
        return sendJson(res, 500, []);
      }
    }

    if (pathname === "/json/protocol") return sendJson(res, 200, { domains: [] });
    sendJson(res, 404, { error: "not found" });
  });

  // --------------------------------------------------------- WebSocket layer

  const wss = new WebSocketServer({ noServer: true });

  function attachPageWs(ws, pageId) {
    const numericId = Number(pageId);
    const attachId = Number.isFinite(numericId) ? numericId : pageId;
    let sid = null;
    let closed = false;
    let chain = Promise.resolve();
    pageSockets.add(ws);

    const openPromise = (async () => {
      if (!bridge.ready) throw new Error("frida bridge not ready");
      sid = await bridge.rpc("open", attachId);
      if (closed) {
        try { await bridge.rpc("close", sid); } catch {}
        throw new Error("socket closed before open completed");
      }
      if (!bridge.wsBySid.has(sid)) bridge.wsBySid.set(sid, new Set());
      bridge.wsBySid.get(sid).add(ws);
      log(`[ws] daemon 已连接页面 ${pageId} (sid=${sid})`);
      return sid;
    })();
    openPromise.catch((e) => {
      log(`[ws] 打开页面 ${pageId} 失败: ${String(e && e.message || e)}`);
      try { ws.close(1011, "open failed"); } catch {}
    });

    const handleMessage = async (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString("utf8")); } catch { return; }
      if (!msg || msg.id === undefined) return;
      const method = String(msg.method || "");
      const params = msg.params && typeof msg.params === "object" ? msg.params : {};
      try {
        const s = await openPromise;
        const result = await bridge.rpc("send", s, method, params);
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({ id: msg.id, result: result === undefined ? {} : result }));
        }
        dbg(`--> ${method} (#${msg.id})`);
      } catch (e) {
        const message = String(e && e.message || e);
        dbg(`!! ${method} failed: ${message}`);
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({ id: msg.id, error: { code: -32000, message } }));
        }
      }
    };

    ws.on("message", (data) => {
      chain = chain.then(() => handleMessage(data)).catch(() => {});
    });

    ws.on("close", () => {
      closed = true;
      pageSockets.delete(ws);
      const finish = async () => {
        let s = sid;
        if (!s) {
          try { s = (await openPromise); } catch { return; }
        }
        if (s) {
          const set = bridge.wsBySid.get(s);
          if (set) { set.delete(ws); if (!set.size) bridge.wsBySid.delete(s); }
          try { if (bridge.ready) await bridge.rpc("close", s); } catch {}
        }
        log(`[ws] 页面 ${pageId} 会话已关闭`);
      };
      finish().catch(() => {});
    });

    ws.on("error", () => {});
  }

  function attachBrowserWs(ws) {
    ws.on("message", (data) => {
      let msg;
      try { msg = JSON.parse(data.toString("utf8")); } catch { return; }
      if (!msg || msg.id === undefined) return;
      const method = String(msg.method || "");
      if (method === "Browser.getVersion") {
        ws.send(JSON.stringify({
          id: msg.id,
          result: {
            protocolVersion: "1.3",
            product: "WorkBuddy/5.14.2",
            revision: "",
            userAgent: UA,
            jsVersion: "13.8",
          },
        }));
        return;
      }
      ws.send(JSON.stringify({
        id: msg.id,
        error: { code: -32601, message: `Not supported by frida CDP bridge: ${method}` },
      }));
    });
    ws.on("error", () => {});
  }

  server.on("upgrade", (req, socket, head) => {
    let u;
    try { u = new URL(req.url, `http://${HOST}:${port}`); } catch { socket.destroy(); return; }
    const pathname = u.pathname;
    const isPage = pathname.startsWith("/devtools/page/");
    const isBrowser = pathname.startsWith("/devtools/browser");
    if (!isPage && !isBrowser) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (isPage) attachPageWs(ws, decodeURIComponent(pathname.slice("/devtools/page/".length)));
      else attachBrowserWs(ws);
    });
  });

  // ------------------------------------------------------------------- API

  return {
    port,
    bridge,
    server,
    start() {
      return new Promise((resolve, reject) => {
        const onErr = (e) => {
          server.removeListener("listening", onListening);
          reject(e);
        };
        const onListening = () => {
          server.removeListener("error", onErr);
          log(`[cdp-proxy] 已监听 http://${HOST}:${port} (/json/version, /json/list, ws /devtools/page/<id>)`);
          bridge.startLoop();
          resolve();
        };
        server.once("error", onErr);
        server.once("listening", onListening);
        server.listen(port, HOST);
      });
    },
    async stop() {
      bridge.stop();
      try { for (const ws of wss.clients) ws.terminate(); } catch {}
      try { wss.close(); } catch {}
      await new Promise((r) => { try { server.close(() => r()); } catch { r(); } setTimeout(r, 500); });
      try { if (bridge.session) await bridge.session.detach(); } catch {}
    },
  };
}

// -------------------------------------------------------------- CLI entry

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const args = process.argv.slice(2);
  const idx = args.indexOf("--port");
  const port = Number(idx >= 0 && args[idx + 1] ? args[idx + 1] : process.env.CDP_PROXY_PORT || "9222");
  const proxy = createCdpProxy({ port, debug: process.env.CDP_PROXY_DEBUG === "1" });
  proxy.start().then(() => {
    process.on("SIGINT", async () => {
      await proxy.stop();
      process.exit(0);
    });
  }).catch((e) => {
    console.error("[cdp-proxy] 启动失败:", String(e && e.message || e));
    process.exit(1);
  });
}
