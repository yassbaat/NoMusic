#!/usr/bin/env bash
# Build the large files the extension needs (they are not committed), checking
# every download against a pinned SHA-256:
#   extension/model/spleeter-2stems.int8.onnx Spleeter 2-stem (Deezer, MIT, ~19 MB INT8, dynamic windows)
#   extension/model/bandsplit-hq.onnx         Band-Split Recurrent HQ (47.3 MB full-band stereo, read from landing/audio/config.js)
#   extension/model/tiger-dnr.int8.onnx       TIGER-DnR 3-stem (dialogue/music/effects, Apache-2.0, 7.3 MB INT8)
#                                             pass TIGER_URL=<url> or place tiger-dnr.int8.onnx in extension/model/
#   extension/vendor/                         ONNX Runtime Web (Microsoft, MIT), WebGPU + WebAssembly build
#
# Usage:
#   ./setup.sh                # builds content script, ORT WebGPU+WASM, Spleeter INT8, and Band-Split HQ
#   ./setup.sh --dev          # also installs test tools
set -euo pipefail
cd "$(dirname "$0")"

DEV=0
for arg in "$@"; do
  [[ "$arg" == "--dev" ]] && DEV=1
done

npm ci --no-audit --no-fund
npm run build

read -r SPLEETER_URL SPLEETER_SHA256 ORT_VERSION ORT_SHA256 INT8_SHA256 TIGER_SHA256 < <(python3 - <<'PY'
import json
with open("tools/dependencies.json") as source:
    pins = json.load(source)
print(*(pins[key] for key in ("spleeter_url", "spleeter_sha256", "ort_version", "ort_sha256")),
      pins["extension_models"]["spleeter-2stems.int8.onnx"], pins["extension_models"]["tiger-dnr.int8.onnx"])
PY
)
ORT_URL="https://registry.npmjs.org/onnxruntime-web/-/onnxruntime-web-$ORT_VERSION.tgz"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

sha256() {
  if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

fetch() { # url, output file, expected sha256
  curl -fsSL --retry 3 -o "$2" "$1"
  if [[ "$(sha256 "$2")" != "$3" ]]; then
    echo "Checksum mismatch for $1" >&2
    exit 1
  fi
}

mkdir -p extension/model

if [[ -n "${TIGER_URL:-}" ]]; then
  echo "Downloading TIGER-DnR 3-stem INT8 model (dialogue / music / effects, Apache-2.0, 7.3 MB)..."
  fetch "$TIGER_URL" extension/model/tiger-dnr.int8.onnx "$TIGER_SHA256"
elif [[ -f extension/model/tiger-dnr.int8.onnx ]]; then
  echo "Verifying existing extension/model/tiger-dnr.int8.onnx..."
  if [[ "$(sha256 extension/model/tiger-dnr.int8.onnx)" != "$TIGER_SHA256" ]]; then
    echo "Checksum mismatch for extension/model/tiger-dnr.int8.onnx" >&2
    exit 1
  fi
else
  echo "Note: extension/model/tiger-dnr.int8.onnx not found. Re-run with TIGER_URL set to download the 7.3 MB 3-stem model."
fi

echo "Downloading Spleeter 2-stem (sherpa-onnx's export of Deezer's MIT-licensed weights)..."
fetch "$SPLEETER_URL" "$work/spleeter.tar.bz2" "$SPLEETER_SHA256"
mkdir "$work/spleeter"
tar -xjf "$work/spleeter.tar.bz2" -C "$work/spleeter" --strip-components=1
python3 -m venv "$work/venv"
"$work/venv/bin/pip" install --quiet --disable-pip-version-check -r tools/model-requirements.txt
"$work/venv/bin/python" tools/build_model.py "$work/spleeter" extension/model/spleeter-2stems.int8.onnx --quant int8

if [[ "$(sha256 extension/model/spleeter-2stems.int8.onnx)" != "$INT8_SHA256" ]]; then
  echo "Built Spleeter INT8 model does not match its pinned checksum." >&2
  exit 1
fi

read -r BANDSPLIT_SHA256 BANDSPLIT_URL < <(python3 - <<'PY'
import re
text = open("landing/audio/config.js").read()
sha = re.search(r"MODEL_SHA256\s*=\s*'([0-9a-f]+)'", text).group(1)
bt = chr(96)
url_tpl = re.search(rf"MODEL_URL\s*=\s*{bt}([^{bt}]+){bt}", text).group(1)
url = url_tpl.replace("${MODEL_SHA256}", sha)
print(sha, url)
PY
)
echo "Downloading Band-Split HQ stereo model (47.3 MB)..."
fetch "$BANDSPLIT_URL" extension/model/bandsplit-hq.onnx "$BANDSPLIT_SHA256"

echo "Downloading ONNX Runtime Web $ORT_VERSION (WebGPU + WASM)..."
fetch "$ORT_URL" "$work/ort.tgz" "$ORT_SHA256"
tar -xzf "$work/ort.tgz" -C "$work" package/dist
rm -rf extension/vendor
mkdir -p extension/vendor
for file in \
  ort.webgpu.min.mjs \
  ort.wasm.min.mjs \
  ort-wasm-simd-threaded.mjs \
  ort-wasm-simd-threaded.wasm \
  ort-wasm-simd-threaded.asyncify.mjs \
  ort-wasm-simd-threaded.asyncify.wasm; do
  cp "$work/package/dist/$file" extension/vendor/
done

if [[ $DEV == 1 ]]; then
  echo "Installing test tools..."
  (cd tests && npm ci --no-audit --no-fund)
  python3 -m venv tests/.venv
  tests/.venv/bin/pip install --quiet --disable-pip-version-check -r tests/requirements.txt
fi
echo "Done. Load the extension folder as an unpacked extension (chrome://extensions, Developer mode)."
