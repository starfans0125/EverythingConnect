#!/usr/bin/env bash
# Run in the directory containing the downloaded platform artifacts.
set -euo pipefail
version=${1:?expected a release version}
assets=(
  EverythingConnect-"$version"-macOS-{arm64,x64}.{dmg,zip}
  EverythingConnect-"$version"-win-x64-{portable.zip,setup.exe}
  EverythingConnect-"$version"-linux-x64.{AppImage,deb,tar.gz}
)
shopt -s nullglob dotglob
files=(*)
if (( ${#files[@]} != ${#assets[@]} )); then
  echo "Expected ${#assets[@]} installer files, found ${#files[@]}" >&2
  exit 1
fi
for asset in "${assets[@]}"; do
  if [[ ! -f "$asset" || ! -s "$asset" || -L "$asset" ]]; then
    echo "Missing or invalid installer: $asset" >&2
    exit 1
  fi
done
sha256sum "${assets[@]}" > SHA256SUMS.txt
