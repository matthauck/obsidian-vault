#!/usr/bin/env bash
# Builds vault-starter.zip: an empty vault with the Vault Sync plugin
# installed and turned on. Unzip it on the iPhone in Files under
# On My iPhone > Obsidian, then open it in Obsidian (see docs/INSTALL.md).
#
#   scripts/make-starter-vault.sh https://vault.example.com [VaultName]
set -euo pipefail
url="${1:?usage: $0 SERVER_URL [VAULT_NAME]}"
name="${2:-Notes}"
root="$(cd "$(dirname "$0")/.." && pwd)"
(cd "$root/plugin" && npm ci --silent && npm run build --silent)
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
p="$tmp/$name/.obsidian/plugins/vaultsync"
mkdir -p "$p"
cp "$root/plugin/main.js" "$root/manifest.json" "$p/"
# Server URL only; the device token is pasted in on the phone.
printf '{"serverUrl":"%s","token":""}\n' "$url" > "$p/data.json"
printf '["vaultsync"]\n' > "$tmp/$name/.obsidian/community-plugins.json"
rm -f "$root/vault-starter.zip"
(cd "$tmp" && zip -qr "$root/vault-starter.zip" "$name")
echo "Wrote $root/vault-starter.zip"
