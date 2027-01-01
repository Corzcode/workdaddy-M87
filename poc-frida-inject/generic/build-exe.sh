#!/usr/bin/env bash
# Build generic/dist/WorkDaddy-Frida for the current Unix platform (macOS/Linux).
# Requirements: Go toolchain, Node.js 22+ (for frida-compile / as embedded runtime),
# and node_modules installed in .. (run `npm ci` in poc-frida-inject first).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
cd "$here"
poc_dir="$(cd .. && pwd)"

NODE_BIN="${NODE_BIN:-$(command -v node 2>/dev/null || true)}"
if [[ -z "$NODE_BIN" || ! -x "$NODE_BIN" ]]; then
  echo "ERROR: 找不到 node（可设置 NODE_BIN=/path/to/node）" >&2
  exit 1
fi
NODE_BIN="$(cd "$(dirname "$NODE_BIN")" && pwd)/$(basename "$NODE_BIN")"
STAGE_NODE_BIN="${STAGE_NODE_BIN:-$NODE_BIN}"
if [[ ! -x "$STAGE_NODE_BIN" ]]; then
  echo "ERROR: STAGE_NODE_BIN 不可执行: $STAGE_NODE_BIN" >&2
  exit 1
fi
STAGE_NODE_BIN="$(cd "$(dirname "$STAGE_NODE_BIN")" && pwd)/$(basename "$STAGE_NODE_BIN")"

FRIDA_BINDING="${FRIDA_BINDING_NODE:-$poc_dir/node_modules/frida/build/frida_binding.node}"
if [[ ! -f "$FRIDA_BINDING" ]]; then
  echo "ERROR: 缺少目标平台的 frida_binding.node: $FRIDA_BINDING（可设置 FRIDA_BINDING_NODE，交叉构建时也可先在目标架构/平台预下载）" >&2
  exit 1
fi
if ! command -v go >/dev/null 2>&1; then
  echo "ERROR: 找不到 go 工具链" >&2
  exit 1
fi
TARGET_GOOS="${TARGET_GOOS:-$(go env GOOS)}"
TARGET_GOARCH="${TARGET_GOARCH:-$(go env GOARCH)}"

compile_agent() {
  local src="$1" dst="$2"
  if [[ -f "$dst" && ! "$src" -nt "$dst" ]]; then return 0; fi
  echo "compiling $src -> $dst"
  ( cd "$poc_dir" && "$NODE_BIN" node_modules/frida-compile/dist/cli.js "$src" -o "$dst" )
}

# 0) patch frida-electron-bridge (isolate adoption reliability)
"$NODE_BIN" "$here/patch-frida-bridge.mjs"

# 1) compile runtime agents (only when sources changed)
compile_agent "generic/agent_runtime.mjs" "generic/lib/agent_runtime.bundle.js"
compile_agent "cdp-proxy/agent_cdp.mjs" "cdp-proxy/agent_cdp.bundle.js"

# 2) stage runtime files
stage="$here/stage"
rm -rf "$stage"
mkdir -p "$stage/node" "$stage/lib" "$stage/node_modules/frida/build/src"
cp "$STAGE_NODE_BIN" "$stage/node/node"
chmod 755 "$stage/node/node"
cp lib/inject.mjs lib/agent_runtime.bundle.js proxy-main.mjs "$stage/lib/"
cp "$poc_dir/cdp-proxy/cdp-server.mjs" "$poc_dir/cdp-proxy/platform.mjs" "$poc_dir/cdp-proxy/agent_cdp.bundle.js" "$stage/lib/"
cp "$poc_dir/node_modules/frida/package.json" "$stage/node_modules/frida/package.json"
cp "$FRIDA_BINDING" "$stage/node_modules/frida/build/frida_binding.node"
cp "$poc_dir/node_modules/frida/build/src/frida.js" "$stage/node_modules/frida/build/src/frida.js"
for d in bindings minimatch brace-expansion balanced-match file-uri-to-path ws; do
  cp -R "$poc_dir/node_modules/$d" "$stage/node_modules/$d"
done

# 3) zip into go/app.zip (embedded by go:embed)
rm -f "$here/go/app.zip"
if command -v zip >/dev/null 2>&1; then
  ( cd "$stage" && zip -qr "$here/go/app.zip" . )
else
  python3 - "$stage" "$here/go/app.zip" <<'PY'
import os, sys, zipfile
stage, out = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as z:
    for root, dirs, files in os.walk(stage):
        for name in files:
            full = os.path.join(root, name)
            rel = os.path.relpath(full, stage).replace(os.sep, "/")
            zi = zipfile.ZipInfo.from_file(full, rel)
            zi.compress_type = zipfile.ZIP_DEFLATED
            with open(full, "rb") as f:
                z.writestr(zi, f.read())
PY
fi

# 4) build single executable for the target platform (native or cross GOARCH)
mkdir -p "$here/dist"
( cd "$here/go" && CGO_ENABLED=0 GOOS="$TARGET_GOOS" GOARCH="$TARGET_GOARCH" go build -trimpath -ldflags "-s -w" -o "$here/dist/WorkDaddy-Frida" . )
chmod 755 "$here/dist/WorkDaddy-Frida"
ls -lh "$here/dist/WorkDaddy-Frida"
echo "target: ${TARGET_GOOS}/${TARGET_GOARCH}, stage node: ${STAGE_NODE_BIN}, frida binding: ${FRIDA_BINDING}"
