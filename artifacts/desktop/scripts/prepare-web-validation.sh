#!/usr/bin/env bash
# Linux validation jobs use the same browser for all six web regressions.
set -euo pipefail
browser=""
for candidate in google-chrome chromium chromium-browser; do
  if path="$(command -v "$candidate")" && "$path" --version; then
    browser="$path"
    break
  fi
done
test -n "$browser" || { echo "No working Chrome or Chromium on this runner" >&2; exit 1; }
echo "CHROMIUM_PATH=$browser" >> "$GITHUB_ENV"
sudo apt-get update
sudo apt-get install -y poppler-utils ripgrep unzip
