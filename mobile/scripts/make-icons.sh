#!/bin/sh
# Regenerate the Android launcher, notification and splash images from SVG.
# Needs rsvg-convert and ImageMagick.
set -e
cd "$(dirname "$0")/.."
RES=android/app/src/main/res
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

# The glyph: a prompt chevron and cursor, in brand colors.
cat > "$TMP/glyph.svg" <<'SVG'
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><path d="M136 176l96 80-96 80" fill="none" stroke="#7dd3fc" stroke-width="40" stroke-linecap="round" stroke-linejoin="round"/><path d="M264 336h112" stroke="#a78bfa" stroke-width="40" stroke-linecap="round"/></svg>
SVG
# Adaptive foreground: the glyph inside the 66% safe zone of a 108dp canvas.
cat > "$TMP/foreground.svg" <<'SVG'
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><g transform="translate(88 88) scale(0.656)"><path d="M136 176l96 80-96 80" fill="none" stroke="#7dd3fc" stroke-width="40" stroke-linecap="round" stroke-linejoin="round"/><path d="M264 336h112" stroke="#a78bfa" stroke-width="40" stroke-linecap="round"/></g></svg>
SVG
# Status bar icons must be white on transparent.
sed 's/#7dd3fc/#ffffff/; s/#a78bfa/#ffffff/' "$TMP/glyph.svg" > "$TMP/notify.svg"
cat > "$TMP/round.svg" <<'SVG'
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><circle cx="256" cy="256" r="256" fill="#0f1115"/><path d="M136 176l96 80-96 80" fill="none" stroke="#7dd3fc" stroke-width="40" stroke-linecap="round" stroke-linejoin="round"/><path d="M264 336h112" stroke="#a78bfa" stroke-width="40" stroke-linecap="round"/></svg>
SVG

for pair in mdpi:1 hdpi:1.5 xhdpi:2 xxhdpi:3 xxxhdpi:4; do
  d=${pair%%:*}; s=${pair##*:}
  px() { awk "BEGIN { printf \"%d\", $1 * $s }"; }
  rsvg-convert -w "$(px 48)" -h "$(px 48)" ../web/public/icon.svg -o "$RES/mipmap-$d/ic_launcher.png"
  rsvg-convert -w "$(px 48)" -h "$(px 48)" "$TMP/round.svg" -o "$RES/mipmap-$d/ic_launcher_round.png"
  rsvg-convert -w "$(px 108)" -h "$(px 108)" "$TMP/foreground.svg" -o "$RES/mipmap-$d/ic_launcher_foreground.png"
  mkdir -p "$RES/drawable-$d"
  rsvg-convert -w "$(px 24)" -h "$(px 24)" "$TMP/notify.svg" -o "$RES/drawable-$d/ic_stat_icon.png"
done
printf '<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">#0F1115</color>\n</resources>\n' \
  > "$RES/values/ic_launcher_background.xml"

# Splash screens: dark, with the glyph in the middle, at each file's existing size.
for f in "$RES"/drawable*/splash.png; do
  size=$(magick identify -format '%wx%h' "$f")
  w=${size%x*}; h=${size#*x}; g=$(( (w < h ? w : h) / 3 ))
  rsvg-convert -w "$g" -h "$g" "$TMP/glyph.svg" -o "$TMP/g.png"
  magick -size "$size" xc:'#0f1115' "$TMP/g.png" -gravity center -composite "$f"
done
echo "icons written to $RES"
