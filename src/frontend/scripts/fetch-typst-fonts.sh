#!/usr/bin/env bash
#
# Fetch the font files the browser-side Typst preview compiler needs.
#
# The preview compiles in the browser through `@myriaddreamin/typst.ts` (a WASM
# build of Typst), so it never reads system fonts - it only sees what the font
# loader is handed. `typst.ts` defaults to fetching those from a CDN, which means
# the fetch happens in the user's browser: on an intranet or air-gapped
# deployment every request fails and the templates silently fall back to the
# wrong faces. Serving the files from the frontend itself is the only
# arrangement that renders without outbound internet access.
#
# They are not committed to the repository: large binaries would live in git
# history forever, and every file is already pinned to an upstream tag. The
# download happens at build time instead, and each file is verified against the
# checksum recorded below so a changed or corrupted asset fails the build rather
# than shipping a preview that renders wrong glyphs.
#
# The script is idempotent. Files already present with the expected checksum are
# left alone, and Docker builds can provide TYPST_FONT_CACHE_DIR to reuse verified
# downloads even when the image layer itself needs to be rebuilt.
#
# Usage: bash scripts/fetch-typst-fonts.sh   (also available as `bun run fonts`)
#
set -euo pipefail

DEST="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/public/typst-fonts"
CACHE_DIR="${TYPST_FONT_CACHE_DIR:-}"

TYPST_ASSETS="https://cdn.jsdelivr.net/gh/typst/typst-assets@v0.13.1/files/fonts"
TYPST_DEV_ASSETS="https://cdn.jsdelivr.net/gh/typst/typst-dev-assets@v0.13.1/files/fonts"
TEX_GYRE_ASSETS="${TYPST_TEX_GYRE_BASE_URL:-https://mirrors.tuna.tsinghua.edu.cn/CTAN/fonts/tex-gyre/opentype}"
INCONSOLATA_ASSETS="${TYPST_INCONSOLATA_BASE_URL:-https://cdn.jsdelivr.net/gh/googlefonts/Inconsolata@39212f90dae56b526abc65121a7039a542eb11f9/fonts/ttf}"

# Full SC faces from Noto Serif CJK 2.003. The Typst development subsets
# omit common research vocabulary and can emit .notdef without a warning.
NOTO_SERIF="${TYPST_NOTO_SERIF_BASE_URL:-https://raw.githubusercontent.com/notofonts/noto-cjk/9b0f1436e455d902de067a2501422e5dc71ad16b/Serif}"

# Entries are <file name>:<source>:<sha256>. Conference templates
# use GUST TeX Gyre 2.501 static fonts; source identity and checksums matter.
FONTS=(
  "DejaVuSansMono-Bold.ttf:assets:bce60f1b4421acd9ea51ba6623d7024ecbe6817a953e3654df62a5e6bdf8f769"
  "DejaVuSansMono-BoldOblique.ttf:assets:91713a71d550bba22c2a6b2bb2a9ad8f9a159e12e4e9f0a5b2677998ba21213e"
  "DejaVuSansMono-Oblique.ttf:assets:742097840c541870e8d6dc5c9b37bb1ceeea6c0dedd1d475faf903ef9df734b0"
  "DejaVuSansMono.ttf:assets:b4a6c3e4faab8773f4ff761d56451646409f29abedd68f05d38c2df667d3c582"
  "LibertinusSerif-Bold.otf:assets:0264914210ed51b3231ebc92ce529e9f2e166ba9eebf0cd4a579558690a27b64"
  "LibertinusSerif-BoldItalic.otf:assets:47a665259f09f554f5d133d7718cdad43ff462c6a6b2328f38023465e62d57ce"
  "LibertinusSerif-Italic.otf:assets:9a393d63d6e05f620d3dc0190dfd35a8ede58c0808cf0fc9de7fcb9c723e4c24"
  "LibertinusSerif-Regular.otf:assets:fcf06307a77367394fcb0ccb241e59eea70dba3d732be309647611224679c733"
  "LibertinusSerif-Semibold.otf:assets:a4b3f28e85881db34695c1f005e4c79233a6caf3a2bd286c9b418c025fb99308"
  "LibertinusSerif-SemiboldItalic.otf:assets:397f0d7aba35ae6a988948ae046c14c6b1e0d270fcc6e292b8bc29fd625c6101"
  "NewCM10-Bold.otf:assets:947931c42ca3a87c369b81d6de98533e0d5e4b2d713950781664644fb7d59724"
  "NewCM10-BoldItalic.otf:assets:0ddd9bab5b7d524602a27604f43e3be5f7c0968f7956b73733f7095f2036f1d2"
  "NewCM10-Italic.otf:assets:70c9c811bb0e4bcb36d1f18e364cd770cc5b781f36f127506e2bd46be19376d1"
  "NewCM10-Regular.otf:assets:2f751e3082cee78652f6f07f1614e653d2b395b33a0834b324990e354e31d077"
  "NewCMMath-Bold.otf:assets:8956f7ef6c212ea647fe689abb66a3f3359126abcbb673fb58f3ecf033c7d1a7"
  "NewCMMath-Book.otf:assets:b2e655d5cae5ab9569fa6f5d94e929156fe70bd3548d916b4b23d1a1c1a55693"
  "NewCMMath-Regular.otf:assets:bfd2f9b22caacd41b8b29cfe3f6d72f976f221a65362e07eda35cbae863721b7"
  "IBMPlexSans-Regular.ttf:dev:852def7e24f7b71bab6e8a5c9b02b203e45b0ef59697feaf116e7e8091ad7a2a"
  "IBMPlexSerif-Regular.ttf:dev:29f1b4fbda490747553b47780feb1b73832c48581894ebf1caa98959a024fdc9"
  "InriaSerif-Bold.ttf:dev:ac09cfde8d529b2cd63bd7f417556aa2c42ca17f5df6a022faf91cff43570609"
  "InriaSerif-BoldItalic.ttf:dev:d7c140cdb61a4c1edca17abed1d9d57fe5b345d0195d58129c98e61e8cc30f9b"
  "InriaSerif-Italic.ttf:dev:98422fd7b83cdfe3f9d23dabd60defa56f37e34cd39d7fceaf129bb200d1fb53"
  "InriaSerif-Regular.ttf:dev:907c200e38899bad5668d81b4c0fd3e880d7da051142405c3ccd7b1c2f45edb5"
  "NotoSerifCJKsc-Bold.otf:noto:8af07d4b6c2e82bcc72a30e066eaf295f11b9424f4aad2eaa9fe0e9c3b38fc73"
  "NotoSerifCJKsc-Regular.otf:noto:2a2eae2628df83556c54018c41e20fa532c1b862c5256ae8b3f23feb918d12ca"
  "NotoSerifCJK-LICENSE.txt:noto-license:6a73f9541c2de74158c0e7cf6b0a58ef774f5a780bf191f2d7ec9cc53efe2bf2"
  "NotoSerifCJKtc-Bold.otf:dev:4eaeac4ff55e0a23e70a04154870d07729dfea07f8ef195fdd6cf023fe184361"
  "NotoSerifCJKtc-Regular.otf:dev:9bfeda3cf71ff41ebdcfe0b61ca8284564b8d23fe458ff151eb8739236d5dd7a"
  "Roboto-Regular.ttf:dev:797e35f7f5d6020a5c6ea13b42ecd668bcfb3bbc4baa0e74773527e5b6cb3174"
  "Ubuntu-Regular.ttf:dev:66fea9c00091f25eb8a526548023b6154785876a900af2d8f472922689698163"
  "texgyretermes-regular.otf:tex-gyre:cc3fe7c707b81428d23d54df3eadd9228a2bf6a4d43125d94df56f5f63134659"
  "texgyretermes-bold.otf:tex-gyre:2fb3e952065fa153c7e4e64e04b98b9d79225739b6025aa3f0f0782d299ff61e"
  "texgyretermes-italic.otf:tex-gyre:6dd103a1672e50568cd2f8a706ccd48443d44d7d073a59d2286f4e6f746575d6"
  "texgyretermes-bolditalic.otf:tex-gyre:1bf6af99cb0e26c12951317032d79b96ae009551e59ccf02a5b24f325ecfec87"
  "texgyreheros-regular.otf:tex-gyre:6ae1a09d5a940367b7aaaa91ee8bd8a2c333bfe193e7096e23f931357d62081f"
  "texgyreheros-bold.otf:tex-gyre:b170162835f4efc288886dd4231406dc47e19b614cf4416836635599d44a7d60"
  "texgyreheros-italic.otf:tex-gyre:6473df7fa107b3fb4be38973710afe22b0640c2ac076d5337cf126bed9aa108c"
  "texgyreheros-bolditalic.otf:tex-gyre:166fc6d068d9c9974281555cb3d730365537a9b676ab269bb5163f5a75496505"
  "texgyrecursor-regular.otf:tex-gyre:0667deb48aa0e88be8f499c4d308e8b9116f290e7f969b0f5a34ee15c9644272"
  "texgyrecursor-bold.otf:tex-gyre:95e9755bfa05759e8d1f8fba21a919ba46091e1275aeb5bf831dffd9c93b041e"
  "texgyrecursor-italic.otf:tex-gyre:545f24a2a9e5dd5ace865fe5e80134f55a37794b36e26abae5424aebff600056"
  "texgyrecursor-bolditalic.otf:tex-gyre:6aa5c41f489b898aa890c543e7dcd5e732c63894babc65569e01ee7e46533d82"
  "Inconsolata-Regular.ttf:inconsolata:ab56ea18c5c24d2b909261f0c63a14f9576dfabaf2e9ebd353062aa4149cefc7"
  "Inconsolata-Bold.ttf:inconsolata:a33bab199e02c06da55d8136746659686f1974c6a390c3bd1ada6361c607ee9a"
)

mkdir -p "$DEST"
if [ -n "$CACHE_DIR" ]; then
  mkdir -p "$CACHE_DIR"
fi

# The build image (oven/bun) ships neither curl nor wget, so fall back to bun's
# own fetch when neither is around. Everything else the script needs -
# `sha256sum` for the checksum and `bash` for the script itself - is present in
# both that image and a normal developer machine.
download() {
  local url="$1" out="$2" attempt

  for attempt in 1 2 3; do
    if command -v curl >/dev/null 2>&1; then
      curl -fsSL --max-time 180 -o "$out" "$url" && return 0
    elif command -v wget >/dev/null 2>&1; then
      wget -q -T 180 -O "$out" "$url" && return 0
    else
      DF_FONT_URL="$url" DF_FONT_OUT="$out" bun -e \
        'const r = await fetch(process.env.DF_FONT_URL);
         if (!r.ok) throw new Error(`HTTP ${r.status} for ${process.env.DF_FONT_URL}`);
         await Bun.write(process.env.DF_FONT_OUT, await r.arrayBuffer());' && return 0
    fi
    echo "retrying $url ($attempt/3)" >&2
    sleep 2
  done

  return 1
}

for entry in "${FONTS[@]}"; do
  IFS=":" read -r name repo want <<<"$entry"

  base="$TYPST_ASSETS"
  source_name="$name"
  if [ "$repo" = "dev" ]; then
    base="$TYPST_DEV_ASSETS"
  elif [ "$repo" = "noto" ]; then
    base="$NOTO_SERIF/OTF/SimplifiedChinese"
  elif [ "$repo" = "noto-license" ]; then
    base="$NOTO_SERIF"
    source_name=LICENSE
  elif [ "$repo" = "tex-gyre" ]; then
    base="$TEX_GYRE_ASSETS"
  elif [ "$repo" = "inconsolata" ]; then
    base="$INCONSOLATA_ASSETS"
  fi

  target="$DEST/$name"
  if [ -f "$target" ] && [ "$(sha256sum "$target" | cut -d" " -f1)" = "$want" ]; then
    continue
  fi

  artifact="$target"
  if [ -n "$CACHE_DIR" ]; then
    artifact="$CACHE_DIR/$name"
    if [ -f "$artifact" ] && [ "$(sha256sum "$artifact" | cut -d" " -f1)" = "$want" ]; then
      cp -p "$artifact" "$target"
      continue
    fi
  fi

  echo "fetching $name"
  download "$base/$source_name" "$artifact.partial"

  got="$(sha256sum "$artifact.partial" | cut -d" " -f1)"
  if [ "$got" != "$want" ]; then
    rm -f "$artifact.partial"
    echo "checksum mismatch for $name: expected $want, got $got" >&2
    exit 1
  fi
  mv "$artifact.partial" "$artifact"
  if [ "$artifact" != "$target" ]; then
    cp -p "$artifact" "$target"
  fi
done

echo "typst fonts ready in $DEST"
