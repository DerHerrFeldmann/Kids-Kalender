#!/bin/sh
# Renders the app icon PNGs from icons/icon.svg and icons/icon-maskable.svg.
# Needs rsvg-convert (librsvg) and ImageMagick. The PNGs are written opaque
# (RGB, no alpha channel): iOS fills transparent pixels black.
set -e
cd "$(dirname "$0")/../icons"
render() { # <svg> <size> <out.png>
  rsvg-convert -w "$2" -h "$2" "$1" |
    magick - -background "#ffffff" -alpha remove -alpha off -strip \
      -define png:color-type=2 -define png:compression-level=9 "$3"
}
for size in 180 192 512 1024; do render icon.svg "$size" "icon-$size.png"; done
render icon-maskable.svg 512 icon-maskable-512.png
