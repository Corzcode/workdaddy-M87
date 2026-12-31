// Cross-platform helpers for WorkDaddy-Frida (Windows / macOS / Linux).
// Keeps all OS-specific process discovery, data directories and app launch
// logic in one place so proxy-main.mjs, cdp-server.mjs and inject.mjs behave
// consistently on every supported platform.

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import { execFileSync, spawn } from "node:child_process";

export const EXPECTED_VERSION = "5.2.0.21";
export const PROFILE_ID = "workbuddy-cn";
export const IS_WIN = process.platform === "win32";
export const IS_MAC = process.platform === "darwin";
export const IS_LINUX = process.platform === "linux";

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function run(cmd, args, opts = {}) {
  try {
    return execFileSync(cmd, args, {
      encoding: "utf8",
      timeout: opts.timeout ?? 8000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

function ps(script, timeout = 20000) {
  if (!IS_WIN) return "";
  try {
    return execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], {
      encoding: "utf8",
      windowsHide: true,
      timeout,
    }).trim();
  } catch {
    return "";
  }
}

export function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

export function dataDir() {
  const home = os.homedir();
  if (IS_WIN) {
    return path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "WorkDaddy");
  }
  if (IS_MAC) {
    return path.join(home, "Library", "Application Support", "WorkDaddy");
  }
  const base = process.env.XDG_CONFIG_HOME && String(process.env.XDG_CONFIG_HOME).trim()
    ? String(process.env.XDG_CONFIG_HOME).trim()
    : path.join(home, ".config");
  return path.join(base, "WorkDaddy");
}

export function daemonPort(defaultPort = 47832) {
  const j = readJson(path.join(dataDir(), "ui-port.json"));
  return j && j.port ? Number(j.port) : defaultPort;
}

export function daemonVersionOf(wdDir) {
  try {
    const s = fs.readFileSync(path.join(wdDir, "scripts", "daemon.js"), "utf8");
    const m = /const DAEMON_VERSION\s*=\s*'([^']+)'/.exec(s);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

export function validateWorkDaddyDir(dir) {
  if (!dir) return null;
  try {
    if (!fs.existsSync(path.join(dir, "scripts", "daemon.js"))) return null;
    if (!fs.existsSync(path.join(dir, "scripts", "inject.js"))) return null;
    if (!fs.existsSync(path.join(dir, "scripts", "profiles.js"))) return null;
    return dir;
  } catch {
    return null;
  }
}

export function candidateWorkDaddyDirs() {
  // Explicit --workdaddy / runtime dirs first, then project-local candidates.
  // On Windows stay project-local only (never inspect system installed copies).
  const out = [];
  const argv = process.argv || [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--workdaddy" && argv[i + 1]) out.push(argv[i + 1]);
    else if (String(argv[i]).startsWith("--workdaddy=")) out.push(String(argv[i]).slice("--workdaddy=".length));
  }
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
    process.cwd(),
    path.join(process.cwd(), ".."),
    path.join(process.cwd(), "..", ".."),
  ];
  const names = ["workdaddy-cn-5.2.0.21", "WorkDaddy-5.2.0.21", "WorkDaddy"];
  if (!IS_WIN) {
    names.push(path.join("WorkDaddy.app", "Contents", "Resources"));
    names.push(path.join("workdaddy-cn-5.2.0.21", "WorkDaddy.app", "Contents", "Resources"));
  }
  for (const root of roots) {
    for (const name of names) out.push(path.join(root, name));
  }
  if (IS_MAC) {
    const home = os.homedir();
    out.push("/Applications/WorkDaddy.app/Contents/Resources");
    out.push(path.join(home, "Applications", "WorkDaddy.app", "Contents", "Resources"));
  } else if (IS_LINUX) {
    const home = os.homedir();
    out.push("/opt/WorkDaddy");
    out.push("/opt/workdaddy");
    out.push("/usr/lib/workdaddy");
    out.push("/usr/share/WorkDaddy");
    out.push(path.join(home, ".local", "share", "WorkDaddy"));
    out.push(path.join(home, ".local", "share", "workdaddy"));
  }
  const seen = new Set();
  const result = [];
  for (const p of out) {
    if (!p) continue;
    const normalized = path.normalize(p);
    const key = IS_WIN ? normalized.toLowerCase() : normalized;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(normalized);
  }
  return result;
}

export function findWorkDaddyDir() {
  let mismatch = null;
  for (const cand of candidateWorkDaddyDirs()) {
    const ok = validateWorkDaddyDir(cand);
    if (!ok) continue;
    const ver = daemonVersionOf(ok);
    if (ver === EXPECTED_VERSION) return { dir: ok, version: ver };
    mismatch = { dir: ok, version: ver };
  }
  const expected = IS_WIN
    ? `poc-frida-inject\\workdaddy-cn-${EXPECTED_VERSION}`
    : `poc-frida-inject/workdaddy-cn-${EXPECTED_VERSION} 或已安装的 WorkDaddy`;
  return mismatch
    ? { error: `检测到 WorkDaddy ${mismatch.version || "未知版本"}（${mismatch.dir}），本工具只适配 v${EXPECTED_VERSION}` }
    : { error: `未在项目目录内找到 WorkDaddy v${EXPECTED_VERSION}（期望位置：${expected}；也可用 --workdaddy <目录> 指定）` };
}

// ---------------------------------------------------------------- processes

function firstToken(command) {
  const text = String(command || "").trim();
  if (!text) return "";
  if (text[0] === '"') {
    const end = text.indexOf('"', 1);
    return end > 0 ? text.slice(1, end) : text.slice(1);
  }
  return text.split(/\s+/)[0];
}

function listProcessesUnix() {
  const out = run("ps", ["-axo", "pid=,ppid=,command="], { timeout: 5000 });
  const list = [];
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) list.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] });
  }
  return list;
}

function linuxProcessExe(pid) {
  try {
    return fs.readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, "");
  } catch {
    return "";
  }
}

function isWorkBuddyMainCommand(command, exePath = "") {
  const cmd = String(command || "");
  if (!cmd) return false;
  if (/--type=/.test(cmd)) return false;
  if (/--disable-warning=|--experimental-|main[\\/]daemon\.js|proxy-main\.mjs/.test(cmd)) return false;
  if (IS_MAC) {
    const exe = String(exePath || firstToken(cmd)).toLowerCase();
    return exe.includes("/workbuddy.app/contents/macos/") && !exe.includes("workbuddy ai.app");
  }
  if (IS_LINUX) {
    const exe = String(exePath || firstToken(cmd));
    const base = path.basename(exe).toLowerCase();
    return /^workbuddy(?:-app)?$/.test(base) || /\/workbuddy\/workbuddy$/i.test(exe);
  }
  return false;
}

export function getWorkBuddyMain() {
  if (IS_WIN) {
    const out = ps(`$p = @(Get-CimInstance Win32_Process -Filter "Name='WorkBuddy-app.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -notmatch '--type=' -and $_.CommandLine -notmatch '--disable-warning=' -and $_.CommandLine -notmatch 'main[\\\\/]daemon\\.js' })[0]; if($p){ @{pid=[int]$p.ProcessId; path=[string]$p.ExecutablePath} | ConvertTo-Json -Compress }`);
    if (!out) return null;
    try {
      const j = JSON.parse(out);
      return j && j.pid ? { pid: j.pid, path: j.path || "" } : null;
    } catch {
      return null;
    }
  }
  if (!IS_MAC && !IS_LINUX) return null;
  for (const p of listProcessesUnix()) {
    if (!isWorkBuddyMainCommand(p.command)) continue;
    const exe = IS_LINUX ? (linuxProcessExe(p.pid) || firstToken(p.command)) : firstToken(p.command);
    if (!isWorkBuddyMainCommand(p.command, exe)) continue;
    return { pid: p.pid, path: exe };
  }
  return null;
}

export function findWorkBuddyPid() {
  const wb = getWorkBuddyMain();
  return wb && wb.pid ? Number(wb.pid) : 0;
}

export function findListeningPids(port) {
  if (IS_WIN) return [];
  const pids = new Set();
  if (IS_LINUX) {
    const ss = run("ss", ["-ltnp", `sport = :${port}`]);
    for (const m of ss.matchAll(/\bpid=(\d+)\b/g)) pids.add(Number(m[1]));
  }
  const lsof = run("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]);
  for (const line of lsof.split(/\r?\n/)) {
    const n = Number(line.trim());
    if (Number.isInteger(n) && n > 0) pids.add(n);
  }
  return [...pids];
}

function getProcessInfoUnix(pid) {
  const procs = listProcessesUnix();
  return procs.find((p) => p.pid === Number(pid)) || null;
}

function killPid(pid) {
  try {
    process.kill(Number(pid), "SIGKILL");
    return true;
  } catch {
    try {
      process.kill(Number(pid), "SIGTERM");
      return true;
    } catch {
      return false;
    }
  }
}

export function killStaleProxyOwner(port) {
  if (IS_WIN) {
    const out = ps(`$conn = Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; if(-not $conn){ exit 0 }; $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$($conn.OwningProcess)" -ErrorAction SilentlyContinue; if($proc -and $proc.Name -eq 'node.exe' -and ($proc.CommandLine -match 'WorkDaddyFridaRuntime' -or $proc.CommandLine -match 'proxy-main\\.mjs')){ $pp = Get-CimInstance Win32_Process -Filter "ProcessId=$($proc.ParentProcessId)" -ErrorAction SilentlyContinue; if($pp -and $pp.Name -eq 'WorkDaddy-Frida.exe'){ Stop-Process -Id $pp.ProcessId -Force -ErrorAction SilentlyContinue }; Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue; Write-Output ('killed:' + $proc.ProcessId) }`);
    return out.startsWith("killed:");
  }
  const procs = listProcessesUnix();
  for (const pid of findListeningPids(port)) {
    const info = procs.find((p) => p.pid === pid);
    if (!info) continue;
    const cmd = info.command || "";
    if (!/WorkDaddyFridaRuntime/i.test(cmd) || !/proxy-main\.mjs/.test(cmd)) continue;
    const parent = procs.find((p) => p.pid === info.ppid);
    if (parent && path.basename(firstToken(parent.command)) === "WorkDaddy-Frida") {
      killPid(parent.pid);
    }
    killPid(info.pid);
    return true;
  }
  return false;
}

export function getRunningWorkDaddyDirs() {
  const dirs = [];
  if (IS_WIN) {
    const out = ps(`Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match 'WorkDaddy' } | ForEach-Object { $_.CommandLine }`);
    for (const line of out.split(/\r?\n/)) {
      const m = /([A-Za-z]:\\[^"]*?)\\scripts\\(?:daemon|watchdog)\.js/i.exec(line);
      if (m && !dirs.includes(m[1])) dirs.push(m[1]);
    }
    return dirs;
  }
  for (const p of listProcessesUnix()) {
    const m = /([^\s"']+)[\\/]scripts[\\/](?:daemon|watchdog)\.js/.exec(p.command || "");
    if (!m) continue;
    const root = path.dirname(path.dirname(m[1]));
    if (!dirs.includes(root)) dirs.push(root);
  }
  return dirs;
}

// -------------------------------------------------------------- tcp / launch

export function tcpOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect({ port: Number(port), host: "127.0.0.1" });
    const done = (v) => {
      try { s.destroy(); } catch {}
      resolve(v);
    };
    s.setTimeout(800);
    s.once("connect", () => done(true));
    s.once("timeout", () => done(false));
    s.once("error", () => done(false));
  });
}

function isExecutableFile(p) {
  try {
    if (!fs.statSync(p).isFile()) return false;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findWorkDaddyNode(wdDir) {
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const candidates = [
    path.join(wdDir, "scripts", "runtime", "node", "node"),
    path.join(wdDir, "scripts", "runtime", `node-${arch}`, "node"),
    path.join(wdDir, "scripts", "runtime", "node-x64", "node"),
    path.join(wdDir, "scripts", "runtime", "node-arm64", "node"),
    process.execPath,
  ];
  for (const c of candidates) {
    if (c && isExecutableFile(c)) return c;
  }
  return "";
}

function macWorkBuddyCandidates() {
  const home = os.homedir();
  const bundles = [];
  const push = (v) => {
    if (v && !bundles.includes(v)) bundles.push(v);
  };
  if (process.env.WORKBUDDY_APP) push(process.env.WORKBUDDY_APP);
  if (process.env.WBSWITCH_WORKBUDDY_APP) push(process.env.WBSWITCH_WORKBUDDY_APP);
  push("/Applications/WorkBuddy.app");
  push(path.join(home, "Applications", "WorkBuddy.app"));
  return bundles;
}

function linuxWorkBuddyCandidates() {
  const home = os.homedir();
  const dataHome = process.env.XDG_DATA_HOME && String(process.env.XDG_DATA_HOME).trim()
    ? String(process.env.XDG_DATA_HOME).trim()
    : path.join(home, ".local", "share");
  const list = [];
  const push = (v) => {
    if (v && !list.includes(v)) list.push(v);
  };
  if (process.env.WORKBUDDY_BIN) push(process.env.WORKBUDDY_BIN);
  if (process.env.WBSWITCH_WORKBUDDY_BIN) push(process.env.WBSWITCH_WORKBUDDY_BIN);
  const target = readJson(path.join(dataDir(), "workbuddy-target.json"));
  if (target && typeof target === "object") {
    if (target.binary) push(target.binary);
    if (target.appPath) push(target.appPath);
  }
  push("/opt/WorkBuddy/workbuddy");
  push("/opt/WorkBuddy/WorkBuddy");
  push("/usr/lib/workbuddy/workbuddy");
  push("/usr/bin/workbuddy");
  push("/usr/local/bin/workbuddy");
  push(path.join(dataHome, "workbuddy", "workbuddy"));
  const which = run("sh", ["-c", "command -v workbuddy 2>/dev/null || true"]);
  if (which) push(which.split(/\r?\n/)[0]);
  return list;
}

export function findWorkBuddyAppBinary() {
  if (IS_MAC) {
    for (const bundle of macWorkBuddyCandidates()) {
      for (const name of ["Electron", "WorkBuddy"]) {
        const bin = path.join(bundle, "Contents", "MacOS", name);
        if (isExecutableFile(bin)) return { kind: "mac-binary", binary: bin, bundle };
      }
      try {
        if (fs.statSync(bundle).isDirectory()) return { kind: "mac-bundle", binary: "", bundle };
      } catch {}
    }
    return null;
  }
  if (IS_LINUX) {
    for (const bin of linuxWorkBuddyCandidates()) {
      if (isExecutableFile(bin)) return { kind: "linux-binary", binary: bin };
    }
    return null;
  }
  return null;
}

function launchWorkBuddyUnix(log = () => {}) {
  const found = findWorkBuddyAppBinary();
  if (!found) {
    return { ok: false, error: IS_MAC
      ? "找不到 WorkBuddy.app（可放到 /Applications 或设置 WORKBUDDY_APP）"
      : "找不到 WorkBuddy 可执行文件（可设置 WORKBUDDY_BIN 或 WBSWITCH_WORKBUDDY_BIN）" };
  }
  try {
    if (IS_MAC) {
      if (found.kind === "mac-bundle") {
        const child = spawn("open", ["-na", found.bundle], { detached: true, stdio: "ignore" });
        child.unref();
        return { ok: true, target: found.bundle, how: "open -na" };
      }
      const child = spawn(found.binary, [], { cwd: path.dirname(found.binary), detached: true, stdio: "ignore" });
      child.unref();
      return { ok: true, target: found.binary, how: "spawn" };
    }
    const child = spawn(found.binary, [], {
      cwd: path.dirname(found.binary),
      detached: true,
      stdio: "ignore",
      env: { ...process.env },
    });
    child.unref();
    return { ok: true, target: found.binary, how: "spawn" };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

async function startDaemonUnix(wdDir, port, log = () => {}) {
  const node = findWorkDaddyNode(wdDir);
  if (!node) return { ok: false, error: "未找到可用于启动 WorkDaddy daemon 的 Node 运行时" };
  const dir = dataDir();
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  const logFile = path.join(dir, "daemon.log");
  let fd = "ignore";
  try { fd = fs.openSync(logFile, "a"); } catch {}
  let sqliteFlag = [];
  try {
    execFileSync(node, ["--experimental-sqlite", "-e", "0"], { stdio: "ignore", timeout: 3000 });
    sqliteFlag = ["--experimental-sqlite"];
  } catch {}
  const args = [...sqliteFlag, path.join(wdDir, "scripts", "daemon.js")];
  const env = {
    ...process.env,
    WBSWITCH_PROFILE: PROFILE_ID,
    WBSWITCH_DATA_DIR: dir,
    WBSWITCH_PORT: String(daemonPort()),
    WBSWITCH_CDP_PORT: String(port || 9222),
  };
  let spawnError = null;
  let child;
  try {
    child = spawn(node, args, {
      cwd: wdDir,
      detached: true,
      stdio: ["ignore", fd, fd],
      env,
    });
    child.once("error", (e) => { spawnError = e; });
    child.unref();
  } catch (e) {
    spawnError = e;
  } finally {
    if (typeof fd === "number") {
      try { fs.closeSync(fd); } catch {}
    }
  }
  if (spawnError) return { ok: false, error: String(spawnError.message || spawnError) };
  log(`      已派发 daemon 启动（node=${node}，日志 ${logFile}）`);
  return { ok: true };
}

export async function ensureWorkDaddyStarted(wdDir, opts = {}) {
  const log = opts.log || (() => {});
  const cdpPort = Number(opts.cdpPort || 9222);
  const sleepFn = opts.sleep || sleep;

  if (IS_WIN) {
    let wb = getWorkBuddyMain();
    if (wb && await tcpOpen(daemonPort())) {
      log(`[1/3] 已在运行: WorkBuddy PID=${wb.pid}, daemon 端口=${daemonPort()} —— 跳过启动`);
      return { ok: true, already: true, wb };
    }
    log("[1/3] 启动 WorkDaddyLauncher.exe ...");
    const launcher = path.join(wdDir, "WorkDaddyLauncher.exe");
    if (!fs.existsSync(launcher)) return { ok: false, error: "找不到 " + launcher };
    const child = spawn(launcher, [], { cwd: wdDir, detached: true, stdio: "ignore" });
    child.unref();
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      await sleepFn(800);
      wb = getWorkBuddyMain();
      if (wb && await tcpOpen(daemonPort())) {
        log(`      已启动: WorkBuddy PID=${wb.pid}, daemon 端口=${daemonPort()}`);
        await sleepFn(3000);
        return { ok: true, already: false, wb };
      }
    }
    return { ok: false, error: "等待超时（WorkBuddy 主进程或 daemon 端口未就绪；若 WorkDaddyLauncher 卡住，先结束它再重试）" };
  }

  let wb = getWorkBuddyMain();
  let daemonUp = await tcpOpen(daemonPort());
  if (wb && daemonUp) {
    log(`[1/3] 已在运行: WorkBuddy PID=${wb.pid}, daemon 端口=${daemonPort()} —— 跳过启动`);
    return { ok: true, already: true, wb };
  }
  if (!wb) {
    log("[1/3] 启动 WorkBuddy ...");
    const launched = launchWorkBuddyUnix(log);
    if (!launched.ok) return { ok: false, error: launched.error };
    log(`      已派发 WorkBuddy 启动（${launched.how}: ${launched.target}）`);
  }
  if (!daemonUp) {
    log("[1/3] 启动 WorkDaddy daemon ...");
    const started = await startDaemonUnix(wdDir, cdpPort, log);
    if (!started.ok) return { ok: false, error: started.error };
  }
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    await sleepFn(800);
    wb = getWorkBuddyMain();
    daemonUp = await tcpOpen(daemonPort());
    if (wb && daemonUp) {
      log(`      已启动: WorkBuddy PID=${wb.pid}, daemon 端口=${daemonPort()}`);
      await sleepFn(2500);
      return { ok: true, already: false, wb };
    }
  }
  return { ok: false, error: `等待超时（WorkBuddy ${wb ? "已" : "未"}检测到，daemon 端口 ${daemonPort()} ${daemonUp ? "已" : "未"}就绪）` };
}

export function findWorkBuddyInstallRoot(wb) {
  if (!wb || !wb.path) return "";
  const p = String(wb.path);
  if (IS_MAC) {
    const idx = p.indexOf(".app/Contents/MacOS/");
    if (idx >= 0) return path.join(p.slice(0, idx + 4), "Contents", "Resources");
  }
  return path.dirname(p);
}
