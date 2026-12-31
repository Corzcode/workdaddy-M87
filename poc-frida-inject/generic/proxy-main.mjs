// Single-file exe entry (Route 2): start WorkDaddy if needed, then run the
// local fake-CDP proxy (127.0.0.1:9222). The WorkDaddy v5.2.0.21 daemon
// auto-connects within 5s, injects the widget and keeps all CDP features alive
// through frida-electron-bridge. Keep this window open: it IS the CDP bridge.
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import os from "node:os";
import http from "node:http";
import { execFileSync, spawn } from "node:child_process";
import { createCdpProxy } from "./cdp-server.mjs";

const EXPECTED_VERSION = "5.2.0.21";

function log(s = "") { process.stdout.write(s + "\n"); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function ps(script) {
  try {
    return execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], {
      encoding: "utf8", windowsHide: true, timeout: 20000
    }).trim();
  } catch { return ""; }
}
function readJson(p) { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; } }

function daemonVersionOf(wdDir) {
  try {
    const s = fs.readFileSync(path.join(wdDir, "scripts", "daemon.js"), "utf8");
    const m = /const DAEMON_VERSION\s*=\s*'([^']+)'/.exec(s);
    return m ? m[1] : null;
  } catch { return null; }
}

function validateWorkDaddyDir(dir) {
  if (!dir) return null;
  try {
    if (!fs.existsSync(path.join(dir, "scripts", "daemon.js"))) return null;
    if (!fs.existsSync(path.join(dir, "scripts", "inject.js"))) return null;
    if (!fs.existsSync(path.join(dir, "scripts", "profiles.js"))) return null;
    return dir;
  } catch { return null; }
}

function getRunningWorkDaddyDirs() {
  const dirs = [];
  const out = ps(`Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match 'WorkDaddy' } | ForEach-Object { $_.CommandLine }`);
  for (const line of out.split(/\r?\n/)) {
    const m = /([A-Za-z]:\\[^"]*?)\\scripts\\(?:daemon|watchdog)\.js/i.exec(line);
    if (m && !dirs.includes(m[1])) dirs.push(m[1]);
  }
  return dirs;
}

function candidateWorkDaddyDirs() {
  // Project-local only: never scan or touch WorkDaddy installs elsewhere on
  // the machine unless the user explicitly passes --workdaddy / env override.
  const out = [];
  const argIdx = process.argv.indexOf("--workdaddy");
  if (argIdx >= 0 && process.argv[argIdx + 1]) out.push(process.argv[argIdx + 1]);
  if (process.env.WBS_WORKDADDY_DIR) out.push(process.env.WBS_WORKDADDY_DIR);

  const scriptDir = path.dirname(process.argv[1] || process.execPath);
  const exeDir = process.env.WBS_EXE_DIR || scriptDir;
  const roots = [
    scriptDir,
    exeDir,
    path.join(exeDir, ".."),
    path.join(exeDir, "..", ".."),
    path.join(exeDir, "..", "..", ".."),
    path.join(scriptDir, ".."),
    path.join(scriptDir, "..", ".."),
  ];
  const names = ["workdaddy-cn-5.2.0.21", "WorkDaddy-5.2.0.21", "WorkDaddy"];
  for (const root of roots) {
    for (const name of names) out.push(path.join(root, name));
  }
  return [...new Set(out.map(p => path.normalize(p)))];
}

function findWorkDaddyDir() {
  let mismatch = null;
  for (const cand of candidateWorkDaddyDirs()) {
    const ok = validateWorkDaddyDir(cand);
    if (!ok) continue;
    const ver = daemonVersionOf(ok);
    if (ver === EXPECTED_VERSION) return { dir: ok, version: ver };
    mismatch = { dir: ok, version: ver };
  }
  return mismatch
    ? { error: `检测到 WorkDaddy ${mismatch.version || "未知版本"}（${mismatch.dir}），本工具只适配 v${EXPECTED_VERSION}` }
    : { error: `未在项目目录内找到 WorkDaddy v${EXPECTED_VERSION}（期望位置：poc-frida-inject\\workdaddy-cn-${EXPECTED_VERSION}；也可用 --workdaddy <目录> 指定）` };
}

function getWorkBuddyMain() {
  const out = ps(`$p = @(Get-CimInstance Win32_Process -Filter "Name='WorkBuddy-app.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -notmatch '--type=' })[0]; if($p){ @{pid=[int]$p.ProcessId; path=[string]$p.ExecutablePath} | ConvertTo-Json -Compress }`);
  if (!out) return null;
  try {
    const j = JSON.parse(out);
    return j && j.pid ? { pid: j.pid, path: j.path || "" } : null;
  } catch { return null; }
}

function dataDir() { return path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "WorkDaddy"); }
function daemonPort() { const j = readJson(path.join(dataDir(), "ui-port.json")); return j && j.port ? Number(j.port) : 47832; }

function tcpOpen(port) {
  return new Promise(resolve => {
    const s = net.connect({ port, host: "127.0.0.1" });
    const done = v => { try { s.destroy(); } catch {} resolve(v); };
    s.setTimeout(800);
    s.once("connect", () => done(true));
    s.once("timeout", () => done(false));
    s.once("error", () => done(false));
  });
}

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

function killStaleProxyOwner(port) {
  const out = ps(`$conn = Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; if(-not $conn){ exit 0 }; $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$($conn.OwningProcess)" -ErrorAction SilentlyContinue; if($proc -and $proc.Name -eq 'node.exe' -and ($proc.CommandLine -match 'WorkDaddyFridaRuntime' -or $proc.CommandLine -match 'proxy-main\\.mjs')){ $pp = Get-CimInstance Win32_Process -Filter "ProcessId=$($proc.ParentProcessId)" -ErrorAction SilentlyContinue; if($pp -and $pp.Name -eq 'WorkDaddy-Frida.exe'){ Stop-Process -Id $pp.ProcessId -Force -ErrorAction SilentlyContinue }; Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue; Write-Output ('killed:' + $proc.ProcessId) }`);
  return out.startsWith("killed:");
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
        if (/\[cdp\] 注入结果确认/.test(line)) {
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
  log("============================================================");

  const found = findWorkDaddyDir();
  if (found.error) { log("ERROR: " + found.error); return 1; }
  const wdDir = found.dir;
  log(`WorkDaddy: ${wdDir} (v${found.version})`);

  const args = process.argv.slice(2);
  const pi = args.indexOf("--port");
  const port = Number(pi >= 0 && args[pi + 1] ? args[pi + 1] : process.env.CDP_PROXY_PORT || "9222");

  // Already running? Don't fail with EADDRINUSE — point at the existing
  // instance, and if WorkBuddy isn't up, kick WorkDaddy so it can take over.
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

  let wb = getWorkBuddyMain();
  let running = !!wb && await tcpOpen(daemonPort());
  if (running) {
    log(`[1/3] 已在运行: WorkBuddy PID=${wb.pid}, daemon 端口=${daemonPort()} —— 跳过启动`);
  } else {
    log("[1/3] 启动 WorkDaddyLauncher.exe ...");
    const launcher = path.join(wdDir, "WorkDaddyLauncher.exe");
    if (!fs.existsSync(launcher)) { log("ERROR: 找不到 " + launcher); return 1; }
    const child = spawn(launcher, [], { cwd: wdDir, detached: true, stdio: "ignore" });
    child.unref();
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      await sleep(800);
      wb = getWorkBuddyMain();
      if (wb && await tcpOpen(daemonPort())) { running = true; break; }
    }
    if (!running) {
      log("ERROR: 等待超时（WorkBuddy 主进程或 daemon 端口未就绪；若 WorkDaddyLauncher 卡住，先结束它再重试）");
      return 1;
    }
    log(`      已启动: WorkBuddy PID=${wb.pid}, daemon 端口=${daemonPort()}`);
    await sleep(3000);
  }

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
  log("服务已就绪，请保持本窗口开启（关闭窗口 / Ctrl+C 将停止 CDP 桥）。");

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
