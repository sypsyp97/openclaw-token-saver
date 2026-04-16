#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

printf '[1/5] syntax check\n'
node --check index.js

printf '[2/5] manifest sanity\n'
node - <<'NODE'
const fs = require('fs');
for (const file of ['package.json', 'openclaw.plugin.json', 'marketplace.json']) {
  JSON.parse(fs.readFileSync(file, 'utf8'));
}
const manifest = JSON.parse(fs.readFileSync('marketplace.json', 'utf8'));
if (!Array.isArray(manifest.plugins) || manifest.plugins.length !== 1) {
  throw new Error('marketplace.json must expose exactly one plugin entry');
}
if (manifest.plugins[0].name !== 'token-saver') {
  throw new Error('marketplace plugin entry must be named token-saver');
}
NODE

if ! command -v openclaw >/dev/null 2>&1; then
  printf '[3/5] openclaw CLI not found, skipping install smoke test\n'
  exit 0
fi

TMP_BASE="$(mktemp -d)"
trap 'rm -rf "$TMP_BASE"' EXIT
export HOME="$TMP_BASE/home"
mkdir -p "$HOME"

printf '[3/5] marketplace list smoke test\n'
openclaw plugins marketplace list "$ROOT" >/tmp/token-saver-marketplace.txt
cat /tmp/token-saver-marketplace.txt | grep -q 'token-saver'

printf '[4/5] local install smoke test\n'
openclaw plugins install --dangerously-force-unsafe-install "$ROOT" --force >/tmp/token-saver-install.txt
cat /tmp/token-saver-install.txt | tail -n 20

printf '[5/5] inspect + doctor smoke test\n'
mkdir -p "$HOME/.openclaw"
node - <<'NODE'
const fs = require('fs');
const path = require('path');
const file = path.join(process.env.HOME, '.openclaw', 'openclaw.json');
let cfg = {};
try {
  cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch {
  cfg = {};
}
cfg.plugins = cfg.plugins || {};
cfg.plugins.allow = ['token-saver'];
fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n');
NODE
openclaw plugins inspect token-saver --json >/tmp/token-saver-inspect.json
cat /tmp/token-saver-inspect.json | grep -q '"id"'
openclaw plugins doctor >/tmp/token-saver-doctor.txt || {
  cat /tmp/token-saver-doctor.txt
  exit 1
}

echo 'OK'
