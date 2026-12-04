#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."

echo "🔨 Building ghostty-vt.wasm..."

if ! command -v zig &> /dev/null; then
    echo "❌ Error: Zig not found. Install Zig 0.17.0 from https://ziglang.org/download/."
    exit 1
fi

echo "✓ Found Zig $(zig version)"

if [ ! -e ghostty/.git ]; then
    git submodule update --init --recursive
fi

echo "🔧 Applying the Ghostty Web WASM adapter..."
patch="$PWD/patches/ghostty-wasm-api.patch"
git -C ghostty apply "$patch"
trap 'git -C ghostty apply -R "$patch"' EXIT

echo "⚙️  Building WASM..."
(cd ghostty && zig build -Demit-lib-vt -Dtarget=wasm32-freestanding -Doptimize=ReleaseSmall -Dvt-features=+kitty_graphics)
cp ghostty/zig-out/bin/ghostty-vt.wasm ./

echo "✅ Built ghostty-vt.wasm ($(wc -c < ghostty-vt.wasm) bytes)"
