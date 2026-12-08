#!/bin/sh
# Rebuild the checked-in macOS icon after changing the master artwork or icon.json.
set -eu
desktop_dir=$(CDPATH= cd "$(dirname "$0")/.." && pwd)
stage_dir=$(mktemp -d)
trap 'rm -rf "$stage_dir"' EXIT
icon_tool=${ICTOOL:-/Applications/Xcode.app/Contents/Applications/Icon Composer.app/Contents/Executables/ictool}
mkdir -p "$stage_dir/Pabumo.icon/Assets" "$stage_dir/Pabumo.iconset"
cp "$desktop_dir/assets/icon.json" "$stage_dir/Pabumo.icon/icon.json"
cp "$desktop_dir/../web/public/pabumo-mascot.png" "$stage_dir/Pabumo.icon/Assets/"

"$icon_tool" "$stage_dir/Pabumo.icon" --export-image --output-file "$stage_dir/tile.png" \
  --platform macOS --rendition Default --width 1024 --height 1024 --scale 1

# Match the macOS icon grid, with a transparent margin around the tile.
sips -z 824 824 "$stage_dir/tile.png" --out "$stage_dir/inset.png" >/dev/null
sips -p 1024 1024 "$stage_dir/inset.png" --out "$stage_dir/canvas.png" >/dev/null
for points in 16 32 128 256 512; do
  pixels=$((points * 2))
  sips -z "$points" "$points" "$stage_dir/canvas.png" --out "$stage_dir/Pabumo.iconset/icon_${points}x${points}.png" >/dev/null
  sips -z "$pixels" "$pixels" "$stage_dir/canvas.png" --out "$stage_dir/Pabumo.iconset/icon_${points}x${points}@2x.png" >/dev/null
done
iconutil --convert icns "$stage_dir/Pabumo.iconset" --output "$stage_dir/pabumo.icns"
cp "$stage_dir/pabumo.icns" "$desktop_dir/assets/pabumo.icns"
