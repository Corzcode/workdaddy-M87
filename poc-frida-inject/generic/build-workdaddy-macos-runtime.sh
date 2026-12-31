#!/usr/bin/env bash
# Assemble a flat WorkDaddy v5.2.0.21 runtime for macOS (x64 or arm64) on
# Linux/Ubuntu CI without needing macOS-only tools (hdiutil/sips/ditto).
#
# Layout matches what WorkDaddy-Frida expects:
#   poc-frida-inject/workdaddy-cn-5.2.0.21/
#     scripts/{daemon.js,inject.js,profiles.js,...}
#     scripts/runtime/node-<arch>/node
#     scripts/node_modules/ws/
#     scripts/profile-id.txt
#
# Inputs:
#   ci-assets/node-darwin-<arch>/bin/node   (extracted official Node tarball)
#   poc-frida-inject/node_modules/ws        (from npm ci in poc-frida-inject)
# Environment:
#   TARGET_ARCH=x64|arm64 (required; defaults to host uname mapping)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
POC="$ROOT/poc-frida-inject"
OUT="$POC/workdaddy-cn-5.2.0.21"

case "${TARGET_ARCH:-}" in
  x64|arm64) ARCH="$TARGET_ARCH" ;;
  "")
    case "$(uname -m)" in
      arm64|aarch64) ARCH=arm64 ;;
      *) ARCH=x64 ;;
    esac
    ;;
  *) echo "ERROR: 不支持的 TARGET_ARCH=${TARGET_ARCH}（仅 x64/arm64）" >&2; exit 2 ;;
esac

NODE_SRC="$ROOT/ci-assets/node-darwin-${ARCH}/bin/node"
NODE_LICENSE="$ROOT/ci-assets/node-darwin-${ARCH}/LICENSE"
WS_SRC="$POC/node_modules/ws"

if [[ ! -x "$NODE_SRC" ]]; then
  echo "ERROR: 缺少已解压的 macOS Node 运行时: $NODE_SRC" >&2
  exit 1
fi
if [[ ! -d "$WS_SRC" ]]; then
  echo "ERROR: 缺少 $WS_SRC（请先在 poc-frida-inject 执行 npm ci）" >&2
  exit 1
fi

rm -rf "$OUT"
mkdir -p "$OUT/scripts/runtime/node-${ARCH}" "$OUT/scripts/node_modules" "$OUT/scripts/assets"

# Runtime top-level files listed by profiles.js
while IFS= read -r f; do
  [[ -n "$f" ]] || continue
  mkdir -p "$OUT/scripts/$(dirname "$f")"
  cp "scripts/$f" "$OUT/scripts/$f"
done < <(node -e "console.log(require('./scripts/profiles.js').BUILD_RUNTIME_FILES.join('\n'))")

# Runtime directories
for d in builtin builtin-overrides codebuddy-cli-plugin; do
  if [[ -d "scripts/$d" ]]; then
    cp -R "scripts/$d" "$OUT/scripts/$d"
  fi
done
if [[ -d "scripts/assets" ]]; then
  cp -R scripts/assets/. "$OUT/scripts/assets/"
fi
chmod 755 "$OUT/scripts/"*.sh 2>/dev/null || true

# ws dependency (DevTools proxy)
cp -R "$WS_SRC" "$OUT/scripts/node_modules/ws"

# Embedded macOS Node runtime (only the architecture matching this artifact)
cp "$NODE_SRC" "$OUT/scripts/runtime/node-${ARCH}/node"
chmod 755 "$OUT/scripts/runtime/node-${ARCH}/node"
if [[ -f "$NODE_LICENSE" ]]; then
  cp "$NODE_LICENSE" "$OUT/scripts/runtime/node-${ARCH}/LICENSE"
fi

# Profile + licenses
printf '%s\n' "workbuddy-cn" > "$OUT/scripts/profile-id.txt"
for f in NOTICE LICENSE LICENSE.AGPL-3.0.txt; do
  if [[ -f "$ROOT/$f" ]]; then cp "$ROOT/$f" "$OUT/$f"; fi
done

node --check "$OUT/scripts/daemon.js"
echo "macOS WorkDaddy runtime ready: $OUT (arch=${ARCH})"
