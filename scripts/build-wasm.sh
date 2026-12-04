#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."

case "${1:-}" in
    "") echo "🔨 Building ghostty-vt.wasm..." ;;
    --test) echo "🧪 Running the native Ghostty Web adapter tests..." ;;
    *) echo "Usage: $0 [--test]" >&2; exit 1 ;;
esac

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

if [[ "${1:-}" == --test ]]; then
    # Only the native C API test binary imports the Web adapter's tests.
    # Run it directly so the names and results of those tests are shown.
    (cd ghostty && zig build test-lib-vt-build -Demit-lib-vt -Demit-test-exe \
        -Dvt-features=+kitty_graphics -Dtest-filter='Ghostty Web ' && ./zig-out/bin/ghostty-vt-c-test)
    exit 0
fi

echo "⚙️  Building WASM..."
(cd ghostty && zig build -Demit-lib-vt -Dtarget=wasm32-freestanding -Doptimize=ReleaseSmall -Dvt-features=+kitty_graphics)
cp ghostty/zig-out/bin/ghostty-vt.wasm ./

echo "✅ Built ghostty-vt.wasm ($(wc -c < ghostty-vt.wasm) bytes)"
