// Generic WorkDaddy v5.2.0.21 -> WorkBuddy 5.14.2 / Electron 37.x injector.
// Flow: detect WorkDaddy 5.2.0.21 -> start launcher if needed -> wait for
// WorkBuddy main process + daemon port -> build payload in memory (token is
// per-user, never shipped) -> retry frida-electron-bridge attach until
// Runtime.evaluate returns {"ok":true} -> print DOM verification.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import frida from "frida";
import {
  dataDir,
  ensureWorkDaddyStarted,
  findWorkBuddyInstallRoot,
  findWorkDaddyDir,
  getWorkBuddyMain,
} from "./platform.mjs";

const PROFILE_ID = "workbuddy-cn";
const MAX_ATTEMPTS = 120;

function log(s = "") { process.stdout.write(s + "\n"); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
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

  let started;
  try {
    started = await ensureWorkDaddyStarted(wdDir, { log, cdpPort: Number(process.env.CDP_PROXY_PORT || 9222) });
  } catch (e) {
    started = { ok: false, error: String((e && e.message) || e) };
  }
  if (!started || !started.ok) { log("ERROR: " + ((started && started.error) || "启动失败")); return 1; }
  const wb = getWorkBuddyMain();
  if (!wb) { log("ERROR: WorkBuddy 主进程未检测到"); return 1; }

  // ---- Step 2: build payload + retry injection ----
  const installRoot = findWorkBuddyInstallRoot(wb);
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
