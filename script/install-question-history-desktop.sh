#!/usr/bin/env bash
set -euo pipefail

# Install the Question History Desktop AppImage for Linux x86-64.
# Future updates are handled automatically inside OpenCode Desktop via GitHub Releases.
repo=igorch-dev/opencode
[[ $(uname -s) == Linux && $(uname -m) == x86_64 ]] || {
  echo 'This installer targets Linux x86-64.' >&2
  exit 1
}

target=${1:-"$HOME/.local/bin/OpenCode.AppImage"}
target=$(realpath -m -- "$target")
dir=$(dirname -- "$target")
mkdir -p -- "$dir"
if [[ ! -w "$dir" ]]; then
  echo "Choose a user-writable destination path as the first argument." >&2
  exit 1
fi

tmp=$(mktemp -d "$dir/.opencode-desktop-install.XXXXXXXX")
trap 'rm -rf -- "$tmp"' EXIT

tag=$(curl --retry 3 -fsSL "https://api.github.com/repos/$repo/releases/latest" | python3 -c 'import json,sys;print(json.load(sys.stdin)["tag_name"])')
[[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+-question\.[0-9]+$ ]]
asset=opencode-desktop-linux-x86_64.AppImage
base="https://github.com/$repo/releases/download/$tag"
cd "$tmp"
curl --retry 3 -fsSLO "$base/$asset"
curl --retry 3 -fsSL "$base/SHA256SUMS" | awk -v file="$asset" '$2 == file' | sha256sum --strict -c -
chmod +x -- "$asset"

if [[ -f "$target" ]]; then
  backup="$target.before-question-$(sha256sum "$target" | cut -c1-12)"
  [[ -f "$backup" ]] || ln -- "$target" "$backup"
fi
mv -fT -- "$asset" "$target"
echo "Installed OpenCode Desktop $tag at $target. Automatic in-app updates use igorch-dev/opencode."
