#!/usr/bin/env node
// Patch frida-electron-bridge@1.0.3 at build/install time to make isolate
// adoption reliable on Windows/Electron 37:
//   1. Hook only v8::Function::Call overloads (not uv_run), so adoption only
//      happens when Node has actually entered a V8 isolate/context.
//   2. Restore the libuv default-loop wakeup so an idle app still triggers
//      Function::Call promptly.
//   3. Verify the hook lands on the main process's default event loop, not a
//      worker/other thread's isolate.
// Idempotent; fails loudly if the installed package layout no longer matches.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pocDir = path.resolve(here, '..');
const bridgeDir = path.join(pocDir, 'node_modules', 'frida-electron-bridge', 'dist');
const apiPath = path.join(bridgeDir, 'api.js');
const runtimePath = path.join(bridgeDir, 'runtime.js');

if (!fs.existsSync(apiPath) || !fs.existsSync(runtimePath)) {
  console.error('ERROR: 未找到 node_modules/frida-electron-bridge/dist/{api,runtime}.js，请先在 poc-frida-inject 执行 npm ci');
  process.exit(1);
}

let api = fs.readFileSync(apiPath, 'utf8').replace(/\r\n/g, '\n');
const apiBefore = api;

// 1) Remove the old debug send in makeContextRegistrar (if present).
api = api.replace(/^\s*try \{ send\(\{ dbg: 'register'.*?\n\s*\}\s*$/m, '');

// 2) Restore wakeEventLoop if it was disabled.
if (api.includes('wakeEventLoop: () => {},')) {
  api = api.replace('wakeEventLoop: () => {},', 'wakeEventLoop: makeEventLoopWaker(runtime, defaultLoopSlot),');
}
if (!api.includes('wakeEventLoop: makeEventLoopWaker(runtime, defaultLoopSlot),')) {
  throw new Error('无法在 frida-electron-bridge/dist/api.js 中恢复 wakeEventLoop（包版本是否变化？）');
}

// 3) Hook only V8 Function::Call overloads; do NOT adopt from uv_run entry.
api = api.replace(
  /jsEntryPoints: \[symbols\.functionCall, symbols\.functionCallWithIsolate(?:, "uv_run")?\]/,
  'jsEntryPoints: [symbols.functionCall, symbols.functionCallWithIsolate]'
);
if (!api.includes('jsEntryPoints: [symbols.functionCall, symbols.functionCallWithIsolate]')) {
  throw new Error('无法在 frida-electron-bridge/dist/api.js 中调整 jsEntryPoints（包版本是否变化？）');
}

// 4) Expose main default loop pointer for validation.
if (!api.includes('getDefaultEventLoop:')) {
  const needle = '        getCurrentEventLoop: new NativeFunction(runtime.getExportByName(symbols.getCurrentEventLoop), "pointer", ["pointer"]),';
  if (!api.includes(needle)) {
    throw new Error('无法在 frida-electron-bridge/dist/api.js 中定位 getCurrentEventLoop');
  }
  api = api.replace(needle, needle + '\n        getDefaultEventLoop: () => defaultLoopSlot.readPointer(),');
}
if (api !== apiBefore) fs.writeFileSync(apiPath, api, 'utf8');

let runtime = fs.readFileSync(runtimePath, 'utf8').replace(/\r\n/g, '\n');
if (!runtime.includes('getDefaultEventLoop')) {
  const oldBlock = `    #tryAdoptCurrentIsolate() {
        const { isolateGetCurrent, getCurrentEventLoop } = this.#api;
        const isolate = isolateGetCurrent();
        if (isolate.isNull() || getCurrentEventLoop(isolate).isNull()) {
            return;
        }
        this.#stopBootstrap();
        this.#adoptIsolate(isolate);
        this.#state = "running";
        this.#dispatch();
    }`;
  const newBlock = `    #tryAdoptCurrentIsolate() {
        const { isolateGetCurrent, getCurrentEventLoop, getDefaultEventLoop } = this.#api;
        const isolate = isolateGetCurrent();
        if (isolate.isNull()) {
            return;
        }
        const loop = getCurrentEventLoop(isolate);
        if (loop.isNull()) {
            return;
        }
        if (typeof getDefaultEventLoop === "function") {
            const defaultLoop = getDefaultEventLoop();
            if (defaultLoop.isNull() || !loop.equals(defaultLoop)) {
                return;
            }
        }
        this.#stopBootstrap();
        this.#adoptIsolate(isolate);
        this.#state = "running";
        this.#dispatch();
    }`;
  if (!runtime.includes(oldBlock)) {
    throw new Error('无法在 frida-electron-bridge/dist/runtime.js 中定位 #tryAdoptCurrentIsolate（包版本是否变化？）');
  }
  runtime = runtime.replace(oldBlock, newBlock);
  fs.writeFileSync(runtimePath, runtime, 'utf8');
}

// Force build-exe's mtime-based skip check to rebuild the agent bundles.
const now = new Date();
for (const rel of ['generic/agent_runtime.mjs', 'cdp-proxy/agent_cdp.mjs']) {
  const p = path.join(pocDir, rel);
  if (fs.existsSync(p)) fs.utimesSync(p, now, now);
}
console.log('patched frida-electron-bridge: Function::Call hooks + loop wake + main-loop check');
