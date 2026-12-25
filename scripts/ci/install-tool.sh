#!/usr/bin/env bash
# Puts one scanner on the PATH of a GitHub runner (Linux x64), only when its checksum is the one written here.
set -euo pipefail

case "${1:-}" in
  actionlint)
    url=https://github.com/rhysd/actionlint/releases/download/v1.7.12/actionlint_1.7.12_linux_amd64.tar.gz
    sha256=8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8
    ;;
  gitleaks)
    url=https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz
    sha256=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
    ;;
  zizmor)
    url=https://github.com/zizmorcore/zizmor/releases/download/v1.33.1/zizmor-x86_64-unknown-linux-gnu.tar.gz
    sha256=3e6a301c7a820a2501915f5a9de8c0486da82bdec7965f068477538a98743d43
    ;;
  *)
    echo "Usage: install-tool.sh actionlint|gitleaks|zizmor" >&2
    exit 1
    ;;
esac

dir="$RUNNER_TEMP/tools/$1"
mkdir -p "$dir"
curl -sSfL --retry 3 -o "$dir.tar.gz" "$url"
echo "$sha256  $dir.tar.gz" | sha256sum -c -
tar -xzf "$dir.tar.gz" -C "$dir"
test -x "$dir/$1"
echo "$dir" >> "$GITHUB_PATH"
