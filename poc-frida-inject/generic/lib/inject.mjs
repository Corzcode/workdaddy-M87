// Generic WorkDaddy v5.2.0.21 -> WorkBuddy 5.14.2 / Electron 37.x injector.
// Flow: detect WorkDaddy 5.2.0.21 -> start launcher if needed -> wait for
// WorkBuddy main process + daemon port -> build payload in memory (token is
// per-user, never shipped) -> retry frida-electron-bridge attach until
// Runtime.evaluate returns {"ok":true} -> print DOM verification.
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import os from "node:os";
import { createRequire } from "node:module";
import { execFileSync, spawn } from "node:child_process";
import frida from "frida";

const EXPECTED_VERSION = "5.2.0.21";
const PROFILE_ID = "workbuddy-cn";
const MAX_ATTEMPTS = 120;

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
  return mismatch ? { error: `检测到 WorkDaddy ${mismatch.version || "未知版本"}（${mismatch.dir}），本工具只适配 v${EXPECTED_VERSION}` } : { error: "未找到 WorkDaddy v5.2.0.21 安装目录（可用 --workdaddy <目录> 或环境变量 WBS_WORKDADDY_DIR 指定）" };
}

function getWorkBuddyMain() {
  const out = ps(`$p = @(Get-CimInstance Win32_Process -Filter "Name='WorkBuddy-app.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -notmatch '--type=' })[0]; if($p){ @{pid=[int]$p.ProcessId; path=[string]$p.ExecutablePath} | ConvertTo-Json -Compress }`);
  if (!out) return null;
  const j = readJsonText(out);
  if (j && j.pid) return { pid: j.pid, path: j.path || "" };
  return null;
}

function readJsonText(s) { try { return JSON.parse(s); } catch { return null; } }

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

function injectionTargetConfig(profile) {
  const domains = { "workbuddy-cn": ["workbuddy.cn"], "workbuddy-ai": ["workbuddy.ai"], "codebuddy-cn": ["codebuddy.cn"], "codebuddy-intl": ["codebuddy.ai"] };
  const allowedOrigins = profile.customTarget ? [profile.apiHost] : (domains[profile.id] || []).flatMap(d => ["https://" + d, "https://www." + d, "https://accounts." + d]);
  const installRoot = String(profile.installRoot || "").trim() || path.dirname(profile.appPath);
  return { profileId: profile.id, profileKind: profile.kind, installRoot, trustedDomains: profile.customTarget ? [] : (domains[profile.id] || []), allowedOrigins };
}

function buildPayload(wdDir, installRoot) {
  const scriptsDir = path.join(wdDir, "scripts");
  const data = dataDir();
  const req = createRequire(path.join(scriptsDir, "daemon.js"));
  const profiles = req(path.join(scriptsDir, "profiles.js"));
  const profileBase = profiles.getProfile(PROFILE_ID);
  if (!profileBase) throw new Error("profiles.js 中找不到 " + PROFILE_ID);
  const apiToken = fs.readFileSync(path.join(data, ".api-token"), "utf8").trim();
  const actualPort = JSON.parse(fs.readFileSync(path.join(data, "ui-port.json"), "utf8")).port;
  const daemonVersion = daemonVersionOf(wdDir);
  const host = "127.0.0.1";
  const profile = { ...profileBase, installRoot };
  let diagnostics = false;
  try { diagnostics = !!req(path.join(scriptsDir, "sentry-report.js")).telemetryEnabled(); } catch {}

  const rd = rel => fs.readFileSync(path.join(scriptsDir, rel), "utf8");
  const markdownScript = rd("markdown-preview.js");
  const toastScript = rd("toast-runtime.js");
  const compatScript = rd("workbuddy-compat.js");
  const daddyUiCss = rd("daddy-ui.css");
  let injectScript = rd("inject.js");
  const daddyUiPlaceholder = "(typeof __WBS_DADDY_UI_CSS__ === 'string' ? __WBS_DADDY_UI_CSS__ : '')";
  if (!injectScript.includes(daddyUiPlaceholder)) throw new Error("daddy UI 样式注入锚点不存在");
  injectScript = injectScript.replace(daddyUiPlaceholder, () => JSON.stringify(daddyUiCss));
  const anchor = "return { destroy: lifecycle.destroy, alive: lifecycle.alive };";
  if (!injectScript.includes(anchor)) throw new Error("自动化拾取器注入锚点不存在");
  injectScript = injectScript.replace(anchor, rd("automation-picker.js") + "\n" + anchor);
  const pickerPath = path.join(scriptsDir, "picker-internal.js");
  if (fs.existsSync(pickerPath)) injectScript = injectScript.replace(anchor, fs.readFileSync(pickerPath, "utf8") + "\n" + anchor);

  const tokenBinding = "__wbsApiToken";
  const source = toastScript + "\n" + compatScript + "\n" + injectScript;
  const programIcon = "data:image/x-icon;base64," + fs.readFileSync(path.join(scriptsDir, profileBase.fileBase + ".ico")).toString("base64");
  const built = (markdownScript + "\n" + "(function (" + tokenBinding + ") {\n" + source + "\n})(" + JSON.stringify(apiToken) + ");")
    .replace(/__WBS_API__/g, `http://${host}:${actualPort}`)
    .replace(/__WBS_VERSION__/g, daemonVersion)
    .replace(/'__WBS_API_TOKEN__'/g, tokenBinding)
    .replace(/__WBS_API_TOKEN__/g, tokenBinding)
    .replace(/__WBS_INJECTION_TARGET__/g, () => JSON.stringify(injectionTargetConfig(profile)).replace(/</g, "\\u003c"))
    .replace(/__WBS_DIAGNOSTICS_ENABLED__/g, diagnostics ? "true" : "false")
    .replace(/__WBS_PROFILE__/g, profile.id)
    .replace(/__WBS_CAPS__/g, () => JSON.stringify({ ...profile.capabilities, appName: profile.appName }))
    .replace(/__WBS_AVATAR_LOGO__/g, () => programIcon)
    .replace(/__WBS_LOGO__/g, "data:image/svg+xml;base64," + fs.readFileSync(path.join(scriptsDir, "assets", "workdaddy-logo.svg")).toString("base64"))
    .replace(/__WBS_BUDDY_MARK__/g, "data:image/svg+xml;base64," + fs.readFileSync(path.join(scriptsDir, "assets", "workbuddy-buddy-mark.svg")).toString("base64"))
    .replace(/__WBS_PLATFORM__/g, JSON.stringify(process.platform));
  const residue = built.match(/__WBS_[A-Z_]+__/g);
  if (residue) throw new Error("payload 仍有未替换占位符: " + [...new Set(residue)].join(","));
  return { built, actualPort, daemonVersion };
}

// frida-compile wraps its output in a "package" header (📦 ... ✄ code ✄ sourcemap).
// Its byte-length header breaks as soon as we swap the payload placeholder, so
// strip the wrapper and load the plain JS bundle instead.
function unwrapCompiledBundle(src) {
  if (!src.startsWith("\u{1F4E6}")) return src;
  const i1 = src.indexOf("\u2704");
  const i2 = src.lastIndexOf("\u2704");
  if (i1 < 0 || i2 <= i1) return src;
  return src.slice(i1 + "\u2704".length, i2).trim();
}

function attemptInject(pid, src) {
  return new Promise(async (resolve) => {
    let session = null, script = null, settled = false, timer = null, injectInfo = null;
    const finish = async (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (script) await script.unload(); } catch {}
      try { if (session) await session.detach(); } catch {}
      resolve(result);
    };
    timer = setTimeout(() => finish({ ok: false, err: "timeout" }), 30000);
    try {
      const device = await frida.getLocalDevice();
      session = await device.attach(pid);
      script = await session.createScript(src);
    } catch (e) {
      return finish({ ok: false, err: "attach: " + String((e && e.message) || e) });
    }
    script.message.connect((message) => {
      const p = message.payload ?? message;
      if (!p) return;
      if (p.type === "inject-result") {
        injectInfo = p;
        if (p.ok) {
          setTimeout(() => { if (!settled) finish({ ok: true, ms: p.ms, verify: null, verifyPending: true }); }, 7000);
        } else {
          finish({ ok: false, err: "inject failed: " + String(p.exception || p.resultValue || "ok=false") });
        }
      } else if (p.type === "verify") {
        finish({ ok: true, ms: injectInfo ? injectInfo.ms : 0, verify: p.out });
      } else if (p.type === "verify-error") {
        finish({ ok: true, ms: injectInfo ? injectInfo.ms : 0, verify: null });
      } else if (p.type === "fatal") {
        finish({ ok: false, err: String(p.msg || "fatal").split(/\r?\n/)[0] });
      }
    });
    script.load().catch(e => finish({ ok: false, err: "load: " + String((e && e.message) || e) }));
  });
}

async function main() {
  const appDir = path.resolve(path.dirname(process.argv[1]), "..");
  const agentPath = path.join(appDir, "lib", "agent_runtime.bundle.js");
  if (!fs.existsSync(agentPath)) throw new Error("缺少 " + agentPath);
  const agentTpl = unwrapCompiledBundle(fs.readFileSync(agentPath, "utf8"));
  if (!agentTpl.includes('"__WBS_PAYLOAD_PLACEHOLDER__"')) throw new Error("agent bundle 缺少 payload 占位符");

  log("============================================================");
  log(" WorkDaddy v5.2.0.21 注入工具 (frida-electron-bridge PoC)");
  log("============================================================");

  // ---- Step 1: locate & start WorkDaddy ----
  const found = findWorkDaddyDir();
  if (found.error) { log("ERROR: " + found.error); return 1; }
  const wdDir = found.dir;
  log(`WorkDaddy: ${wdDir} (v${found.version})`);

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

  // ---- Step 2: build payload + retry injection ----
  const installRoot = wb.path ? path.dirname(wb.path) : "";
  if (!installRoot || !fs.existsSync(path.join(installRoot, "resources", "app.asar"))) {
    log("ERROR: 无法确定 WorkBuddy 安装目录（" + (wb.path || "无路径") + "）");
    return 1;
  }
  log(`WorkBuddy 目录: ${installRoot}`);
  log("[2/3] 生成 payload 并注入（bridge 接管 isolate 是概率性的，失败自动重试）...");
  const { built, actualPort } = buildPayload(wdDir, installRoot);
  const agentSrc = agentTpl.replace('"__WBS_PAYLOAD_PLACEHOLDER__"', () => JSON.stringify(built));
  log(`      payload 大小=${built.length} 字节, daemon 端口=${actualPort}`);

  let success = null; let lastErr = "";
  for (let i = 1; i <= MAX_ATTEMPTS; i++) {
    const cur = getWorkBuddyMain();
    if (!cur) { log("WorkBuddy 进程已退出，中止"); return 1; }
    const r = await attemptInject(cur.pid, agentSrc);
    if (r.ok) { success = r; log(`      注入成功（第 ${i} 次尝试，${r.ms} ms）`); break; }
    lastErr = r.err || "unknown";
    log(`      第 ${i} 次失败: ${String(lastErr).slice(0, 140)}`);
    await sleep(300);
  }
  if (!success) { log("ERROR: 注入失败，最后一次错误: " + lastErr); return 1; }

  // ---- Step 3: verification ----
  log("[3/3] 校验结果:");
  if (success.verify) {
    let v = success.verify;
    try { v = JSON.stringify(JSON.parse(success.verify)); } catch {}
    log("      " + v);
  } else {
    log("      (注入已成功，但未在等待时间内拿到 DOM 校验结果)");
  }
  log("");
  log("完成：WorkDaddy v5.2.0.21 面板已注入 WorkBuddy（右下角悬浮机器人按钮）。");
  log(`daemon Web 界面: http://127.0.0.1:${actualPort}`);
  return 0;
}

main().then(code => { process.exitCode = code; }).catch(e => {
  log("ERROR: " + String((e && e.stack) || e));
  process.exitCode = 1;
});
