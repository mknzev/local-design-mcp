#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
output=${1:?Usage: desktop/build.sh /absolute/output/directory}
mkdir -p "$output"
output=$(cd "$output" && pwd)
app="$output/Figma MCP Desktop.app"
if [[ -e "$app" ]]; then
  echo "Choose an empty output directory." >&2
  exit 1
fi
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
resources="$app/Contents/Resources"
server="$resources/server"
mkdir -p "$server"
cp desktop/AppIcon.icns "$resources/"
cp -L "$(command -v node)" "$resources/node"
node_root=$(dirname "$(dirname "$(node -p 'require("fs").realpathSync(process.execPath)')")")
cp "$node_root/LICENSE" "$resources/Node-LICENSE.txt"
npm run build:local
cp -R dist figma-desktop-bridge package.json LICENSE "$server/"
# The Figma plugin iframe does not expose crypto.subtle.
desktop_crypto=$(node_modules/.bin/esbuild --bundle --format=iife --global-name=figmaDesktopCrypto --minify <<'JS'
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
export const hmacSha256 = (key, message) => hmac(sha256, key, message);
JS
)
node --input-type=module - "$server/figma-desktop-bridge/ui.html" "$desktop_crypto" <<'JS'
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const [file, bundle] = process.argv.slice(2);
const html = readFileSync(file, 'utf8');
const marker = '<!-- DESKTOP_CRYPTO_BUNDLE -->';
assert.ok(html.includes(marker));

const { hmacSha256 } = runInNewContext(bundle + '; figmaDesktopCrypto', { Uint8Array });
const key = new Uint8Array(32).fill(42);
const message = new TextEncoder().encode('figma-desktop-v1:client:1794066417466.00000000000000000000000000000000');
assert.equal(Buffer.from(hmacSha256(key, message)).toString('hex'),
  createHmac('sha256', key).update(message).digest('hex'));
writeFileSync(file, html.replace(marker, () => '<script>' + bundle + '</script>'));
JS
cp node_modules/@noble/hashes/LICENSE "$resources/Noble-Hashes-LICENSE.txt"
# Bundled: the MCP SDK it uses is a dev dependency and is not copied into the app.
node_modules/.bin/esbuild desktop/codex-client.mjs --bundle --platform=node --format=esm --log-level=warning \
  --banner:js="import{createRequire as __cr}from'node:module';const require=__cr(import.meta.url);" \
  --outfile="$server/codex-client.mjs"
npm ls --omit=dev --parseable --all > "$output/production-dependencies.txt"
python3 - "$server" "$output/production-dependencies.txt" <<'PY'
from pathlib import Path
from shutil import copytree
import sys
server, inventory = map(Path, sys.argv[1:])
root = Path.cwd()
for path in map(Path, inventory.read_text().splitlines()):
    relative = path.relative_to(root)
    if not relative.parts or relative.parts[0] != "node_modules":
        continue
    copytree(path, server / relative, dirs_exist_ok=True)
PY
rm "$output/production-dependencies.txt"
"$resources/node" --input-type=module - "$server" <<'JS'
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const directory = process.argv[2];
const client = new Client({ name: 'desktop-catalog', version: '1' });
const transport = new StdioClientTransport({
  command: process.execPath, args: [resolve(directory, 'dist/local.js'), '--local-pairing'],
  env: { FIGMA_ACCESS_TOKEN: '', FIGMA_PAIRING_IN_MCP: '0', FIGMA_WS_PORT: '49233', FIGMA_TOOLSETS: 'all' },
  stderr: 'pipe'
});
transport.stderr.resume();
await client.connect(transport);
try {
  writeFileSync(resolve(directory, 'tools.json'), JSON.stringify(await client.listTools()));
} finally {
  await client.close();
}
JS
cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>Figma MCP Desktop</string>
<key>CFBundleIdentifier</key><string>local.figma-mcp.desktop</string>
<key>CFBundleName</key><string>Figma MCP Desktop</string>
<key>CFBundleIconFile</key><string>AppIcon.icns</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleShortVersionString</key><string>0.1.0</string>
<key>LSMinimumSystemVersion</key><string>14.0</string>
</dict></plist>
PLIST
swiftc -target "$(uname -m)-apple-macosx14.0" -parse-as-library -module-cache-path "$output/swift-cache" -o "$app/Contents/MacOS/Figma MCP Desktop" desktop/FigmaDesktop.swift
# A stable identity keeps Keychain's "Always Allow" across rebuilds: an ad-hoc
# signature changes with every build, so macOS asks again each time.
# Create one once with scripts/desktop-signing-cert.sh, or set FIGMA_DESKTOP_SIGN_IDENTITY.
identity=${FIGMA_DESKTOP_SIGN_IDENTITY:-}
if [ -z "$identity" ] && security find-certificate -c "Figma MCP Desktop Local" >/dev/null 2>&1; then
  identity="Figma MCP Desktop Local"
fi
if [ -n "$identity" ]; then
  codesign --force --sign "$identity" "$app"
else
  echo "Signing ad-hoc: Keychain will ask again after this build (see scripts/desktop-signing-cert.sh)." >&2
  codesign --force --sign - "$app"
fi
ditto -c -k --keepParent "$app" "$output/Figma MCP Desktop.zip"
