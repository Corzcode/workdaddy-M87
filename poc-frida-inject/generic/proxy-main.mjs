// Single-file entry (Route 2): start WorkDaddy if needed, then run the
// local fake-CDP proxy (127.0.0.1:9222). The WorkDaddy v5.2.0.21 daemon
// auto-connects within 5s, injects the widget and keeps all CDP features alive
// through frida-electron-bridge. Keep this window open: it IS the CDP bridge.
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { createCdpProxy } from "./cdp-server.mjs";
import {
  dataDir,
  daemonPort,
  ensureWorkDaddyStarted,
  findWorkDaddyDir,
  getWorkBuddyMain,
  killStaleProxyOwner,
  sleep,
} from "./platform.mjs";

function log(s = "") { process.stdout.write(s + "\n"); }

function probeExistingProxy(port) {
  return new Promise(resolve => {
    const req = http.get({ host: "127.0.0.1", port, path: "/json/version", timeout: 1200 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", c => body += c);
      res.on("end", () => {
        try {
          const j = JSON.parse(body);
          resolve(String(j["User-Agent"] || "").includes("Frida-CDP-Bridge"));
        } catch { resolve(false); }
      });
    });
    req.on("timeout", () => { req.destroy(); resolve(false); });
    req.on("error", () => resolve(false));
  });
}

// Tail daemon.log from the current end so we can surface CDP connection /
// injection confirmation lines without dumping the whole log.
function startDaemonLogWatcher() {
  const file = path.join(dataDir(), "daemon.log");
  let offset = 0;
  try { offset = fs.statSync(file).size; } catch {}
  let pending = "";
  const timer = setInterval(() => {
    let size = 0;
    try { size = fs.statSync(file).size; } catch { return; }
    if (size <= offset) { if (size < offset) offset = size; return; }
    try {
      const fd = fs.openSync(file, "r");
      const len = Math.min(size - offset, 256 * 1024);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, offset);
      fs.closeSync(fd);
      offset += len;
      pending += buf.toString("utf8");
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() || "";
      for (const line of lines) {
        if (!/\[(cdp|theme)\]/.test(line)) continue;
        if (/\[theme\].*CDP 未连接/.test(line)) continue; // pre-connection noise
        const clean = line.replace(/wbSeedToken=[^&\s]+/g, "wbSeedToken=[redacted]")
          .replace(/accountSnapshot=[^&\s]+/g, "accountSnapshot=[redacted]")
          .slice(0, 240);
        log("  daemon> " + clean);
        if (/\[cdp\] 已连接/.test(line)) {
          log("  ✅ daemon 已通过假 CDP 连上 WorkBuddy，开始注入面板 ...");
        }
        if (/\[cdp\] 注入结果确认|\[cdp\] inject ms=/.test(line)) {
          log("  ✅ 面板注入确认完成（WorkDaddy v5.2.0.21 已在 WorkBuddy 中生效）");
        }
      }
    } catch {}
  }, 1000);
  return () => clearInterval(timer);
}

async function main() {
  log("============================================================");
  log(" WorkDaddy-Frida 单文件版（路线 2：本地假 CDP 代理）");
  log(` 平台: ${process.platform}-${process.arch}`);
  log("============================================================");

  const found = findWorkDaddyDir();
  if (found.error) { log("ERROR: " + found.error); return 1; }
  const wdDir = found.dir;
  log(`WorkDaddy: ${wdDir} (v${found.version})`);

  const args = process.argv.slice(2);
  const pi = args.indexOf("--port");
  const port = Number(pi >= 0 && args[pi + 1] ? args[pi + 1] : process.env.CDP_PROXY_PORT || "9222");

  // Already running? Don't fail with EADDRINUSE — point at the existing
  // instance, and if WorkBuddy isn't up, reclaim the stale proxy and restart.
  if (await probeExistingProxy(port)) {
    const wbNow = getWorkBuddyMain();
    log(`检测到端口 ${port} 上已有 WorkDaddy-Frida 实例在运行` + (wbNow ? `（WorkBuddy PID=${wbNow.pid}）` : "（当前未检测到 WorkBuddy 主进程）"));
    if (wbNow) {
      log("已有实例正在管理 WorkBuddy，无需重复启动。");
      return 0;
    }
    // 旧实例仍占着假 CDP 端口但 WorkBuddy 已退出：若直接拉起启动器，launcher 会因
    // 9222 被占改选 9226 并写 cdp-port.json，daemon 与旧 proxy 都无法接管。先回收旧实例。
    log("旧实例未能自动恢复，正在清理旧代理进程并重新启动 ...");
    if (!killStaleProxyOwner(port)) {
      log(`ERROR: 无法自动结束占用端口 ${port} 的旧实例；请关闭旧的 WorkDaddy-Frida 窗口后重试。`);
      return 1;
    }
    let freed = false;
    for (let i = 0; i < 30; i++) {
      await sleep(200);
      if (!(await probeExistingProxy(port))) { freed = true; break; }
    }
    if (!freed) {
      log(`ERROR: 端口 ${port} 仍被旧实例占用，请手动结束后重试。`);
      return 1;
    }
    log("旧实例已清理，继续启动 ...");
  }

  const started = await ensureWorkDaddyStarted(wdDir, { log, cdpPort: port });
  if (!started.ok) { log("ERROR: " + started.error); return 1; }

  log("[2/3] 启动本地假 CDP 服务，并接管 WorkBuddy 主进程（概率成功，失败自动重试）...");
  const proxy = createCdpProxy({ port, debug: process.env.CDP_PROXY_DEBUG === "1" });
  try {
    await proxy.start();
  } catch (e) {
    log("ERROR: 假 CDP 服务启动失败（端口 " + port + " 可能被占用）: " + String(e && e.message || e));
    return 1;
  }

  const stopWatch = startDaemonLogWatcher();
  log("[3/3] 等待 WorkDaddy daemon 自动连接并注入（每 5 秒重试一次）...");
  log("");
  if (process.env.WORKDADDY_FRIDA_BG_CHILD === "1") {
    log("服务已在后台运行，可以关闭启动窗口；停止请运行 Stop-WorkDaddy-Frida 脚本。");
  } else {
    log("服务已就绪，请保持本窗口开启（关闭窗口 / Ctrl+C 将停止 CDP 桥）。");
  }

  const onSignal = async () => {
    log("\n正在停止 CDP 服务 ...");
    stopWatch();
    await proxy.stop();
    process.exit(0);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  return new Promise(() => {}); // stay resident
}

main().then(code => { if (code) process.exitCode = code; }).catch(e => {
  log("ERROR: " + String((e && e.stack) || e));
  process.exitCode = 1;
});
