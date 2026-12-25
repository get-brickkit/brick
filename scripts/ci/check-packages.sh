#!/usr/bin/env bash
# Checks every npm tarball in the folder given: what it ships, and that it holds no secret.
set -euo pipefail

unpacked=$(mktemp -d)
for tarball in "$1"/*.tgz; do
  folder="$unpacked/$(basename "$tarball" .tgz)"
  mkdir "$folder"
  tar -xzf "$tarball" -C "$folder"
done
bun scripts/ci/check-package.ts "$unpacked"/*/package
# On the unpacked files: gitleaks passes a .tgz without reading it.
scripts/ci/install-tool.sh gitleaks
"$RUNNER_TEMP/tools/gitleaks/gitleaks" dir "$unpacked" --config .gitleaks.toml --redact --verbose --no-banner
