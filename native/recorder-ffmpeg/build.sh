#!/usr/bin/env bash
# build.sh — build the ffmpeg yCal records with, and drop it at
# build/native/ycal-ffmpeg (bundled into Resources/native/ like the other
# helpers, and committed for the same reason).
#
# Why yCal carries its own: up to 9.0, ffmpeg's avfoundation input keeps ONE
# microphone buffer and overwrites it when it has not been read yet. Its
# reader sleeps 10 ms at a time and a buffer lasts 10.7 ms, so every
# recording lost 10-20 % of the sound in 10.7 ms holes (system audio too:
# `join` advances with the mic). Fixed upstream in 9.1 (ddf8f40301). The
# patch beside this file is a later upstream commit (a0058c20cb, not in a
# release yet): without it ffmpeg cannot be stopped once the mic is gone.
#
# Only what record-meet.sh uses is compiled in; everything else in yCal
# (post-meet.sh, probes) keeps using the ffmpeg on PATH. LGPL build.
# Drop the patch, or this whole directory, once a release has both fixes.
set -euo pipefail

VERSION=9.1
SHA256=1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433
SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SRC_DIR/../.." && pwd)"
OUT_DIR="$REPO_ROOT/build/native"
OUT="$OUT_DIR/ycal-ffmpeg"
MIN=12.0
mkdir -p "$OUT_DIR"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
curl -fL --retry 3 -o "$tmp/src.tar.xz" "https://ffmpeg.org/releases/ffmpeg-${VERSION}.tar.xz"
echo "${SHA256}  $tmp/src.tar.xz" | shasum -a 256 -c -

build_slice() {
  local arch="$1" dir="$tmp/$1" extra=()
  mkdir -p "$dir"
  tar xf "$tmp/src.tar.xz" -C "$dir" --strip-components 1
  local p
  for p in "$SRC_DIR"/*.patch; do patch -d "$dir" -p1 < "$p"; done
  [[ "$arch" == "$(uname -m)" ]] || extra=(--enable-cross-compile --target-os=darwin --disable-x86asm)
  ( cd "$dir"
    ./configure --arch="$arch" --cc="clang -arch $arch" \
      --extra-cflags="-mmacosx-version-min=$MIN" --extra-ldflags="-mmacosx-version-min=$MIN" \
      --extra-version=ycal1 \
      --disable-everything --disable-autodetect --disable-network --disable-doc --disable-debug \
      --disable-ffplay --disable-ffprobe \
      --enable-avfoundation --enable-indev=avfoundation \
      --enable-protocol=file,pipe \
      --enable-demuxer=pcm_f32le \
      --enable-decoder=pcm_f32le,pcm_s16le,pcm_s24le,pcm_s32le \
      --enable-encoder=aac,pcm_f32le \
      --enable-muxer=ipod,mp4,pcm_f32le,framecrc \
      --enable-filter=aresample,aformat,join,anull,atrim \
      ${extra[@]+"${extra[@]}"}
    make -j"$(sysctl -n hw.ncpu)" ffmpeg ) > "$tmp/$arch.log" 2>&1 || { tail -30 "$tmp/$arch.log" >&2; return 1; }
  cp "$dir/ffmpeg" "$tmp/ycal-ffmpeg-$arch"
}

build_slice arm64 & a=$!
build_slice x86_64 & x=$!
wait "$a"; wait "$x"
lipo -create -output "$OUT" "$tmp/ycal-ffmpeg-arm64" "$tmp/ycal-ffmpeg-x86_64"
chmod +x "$OUT"
cp "$tmp/arm64/COPYING.LGPLv2.1" "$OUT_DIR/LICENSE.FFmpeg.txt"
echo "→ $OUT"
lipo -info "$OUT"
"$OUT" -version | head -1
