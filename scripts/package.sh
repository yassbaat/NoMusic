#!/usr/bin/env bash
# Package the extension for release: dist/musicless-<version>.zip, the archive
# to upload to the Chrome Web Store (and Edge Add-ons) or to share for "Load
# unpacked", and dist/musicless-<version>-firefox.zip for Firefox Add-ons: the
# same files with Firefox's manifest (tools/firefox-manifest.mjs).
# Run ./setup.sh first; all three models (including the pinned TIGER-DnR
# conversion) and the WASM/WebGPU runtime are required. dist/SHA256SUMS
# covers both archives.
# The zip holds the files git tracks in extension/ plus the built files,
# so nothing else in the folder can slip in. In a source archive (git
# archive, as submitted to Mozilla) the files in extension/ are the tracked
# ones. Test diagnostics live under tests/. Sorted entries and fixed
# timestamps make the archive reproducible.
set -euo pipefail
cd "$(dirname "$0")/.."

# Always rebuild: source changes cannot leave a stale content script in the ZIP.
npm run build

python3 - <<'PY'
import hashlib, json, os, subprocess, sys, zipfile
from pathlib import Path

root = Path("extension")
pins = json.loads(Path("tools/dependencies.json").read_text())
verified = {f"model/{name}": sha for name, sha in pins["extension_models"].items()}
for group in ("ort_files", "ort_webgpu_files"):
    verified.update({f"vendor/{name}": sha for name, sha in pins[group].items()})
for name, expected in verified.items():
    if not (root / name).is_file():
        sys.exit(f"Missing extension/{name}: run ./setup.sh (provide TIGER_URL for TIGER-DnR).")
    actual = hashlib.sha256((root / name).read_bytes()).hexdigest()
    if actual != expected:
        sys.exit(f"Wrong SHA-256 for extension/{name}: expected {expected}, got {actual}.")

if os.path.exists(".git"):
    listed = subprocess.run(["git", "ls-files", "-z", "extension"], check=True, capture_output=True, text=True).stdout
    tracked = {os.path.relpath(path, "extension") for path in listed.split("\0") if path}
else:
    tracked = {os.path.relpath(os.path.join(folder, name), "extension")
               for folder, _, names in os.walk("extension") for name in names}
    tracked = {name for name in tracked if not name.startswith(("model/", "vendor/", ".")) and "/." not in name}
# Only verified dependencies may enter the archive, even if someone tracked an old model.
tracked = {name for name in tracked if not name.startswith(("model/", "vendor/"))}
files = sorted(tracked | {"content.bundle.js", "licenses/Apache-2.0.txt"} | set(verified))
manifest = json.loads((root / "manifest.json").read_text())
if "musicless_test" in manifest:
    sys.exit("extension/manifest.json has the test harness's musicless_test key.")

def package(out, manifest_json=None):
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for name in files:
            info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            info.external_attr = 0o644 << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            if name == "manifest.json" and manifest_json:
                data = manifest_json
            else:
                with open(os.path.join("extension", name), "rb") as source:
                    data = source.read()
            archive.writestr(info, data, compresslevel=9)
    digest = hashlib.sha256(open(out, "rb").read()).hexdigest()
    size = os.path.getsize(out) / 2**20
    print(f"{out}: {len(files)} files, {size:.1f} MiB\nsha256 {digest}")
    return f"{digest}  {os.path.basename(out)}\n"

version = manifest["version"]
os.makedirs("dist", exist_ok=True)
unpacked = sum(os.path.getsize(os.path.join("extension", name)) for name in files) / 2**20
print(f"{len(files)} files, {unpacked:.1f} MiB unpacked")
sums = package(f"dist/musicless-{version}.zip")
# Firefox's manifest comes from tools/firefox-manifest.mjs, which the browser
# tests use too.
sums += package(f"dist/musicless-{version}-firefox.zip", subprocess.run(
    ["node", "tools/firefox-manifest.mjs", "extension/manifest.json"], check=True, capture_output=True).stdout)
Path("dist/SHA256SUMS").write_text(sums, encoding="ascii")
PY
