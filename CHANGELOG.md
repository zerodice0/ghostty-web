# Changelog

## 0.4.0-beardr.9

### Features

- Build the terminal core from the zerodice0/ghostty fork.

## 0.4.0-beardr.8

### Performance Improvements

- Export and decode only the rows that changed since the cells were last read, instead of the whole screen.
- Read a single row for `getLine()` and reuse scrollback cells while drawing.

## 0.4.0-beardr.7

### Features

- Added `Terminal.invalidate()`, which requests one repaint for changes the terminal cannot observe, and the optional `getNextFrameTime()` on external graphics sources. Sources without it are still drawn every frame.

### Performance Improvements

- Draw only when the screen, selection, hover, cursor or an animation changes instead of on every animation frame.
- Repaint only the rows whose selection or hyperlink highlight changed.
- Reuse the converted viewport until the next write or resize, and skip pointer moves within one cell.

### Bug Fixes

- Ignore link lookups that finish after the pointer has moved on.

## 0.4.0-beardr.6

### Performance Improvements

- Repaint only the clipped runs of dirty rows, and the Kitty images that overlap them, instead of the whole canvas while images are visible.
- Cache emoji measurements per font and text, and skip the emoji pattern for CJK text.

## 0.4.0-beardr.5

### Bug Fixes

- Preserve grapheme cluster width for joined emoji and flags after a full terminal reset.
- Fit overflowing two-cell emoji within their cell span without changing their proportions.

## 0.4.0-beardr.4

### Performance Improvements

- Reduce Canvas2D redraw work by coalescing ordinary terminal updates, batching cell backgrounds, and caching box drawing, block, and Powerline glyphs. Scrollbar fades no longer repaint the terminal contents.

### Bug Fixes

- Preserve immediate painting after a resize, font change, or input echo, and recover the animation loop after a failed draw.

## 0.4.0-beardr.3

### Breaking Changes

- A touch ending on the canvas no longer focuses the native terminal editor. To enable input on touch devices, applications must call `terminal.focus()` directly within the touch gesture that should open the keyboard. Mouse focus is unchanged.

## [0.4.0](https://github.com/coder/ghostty-web/compare/v0.3.0...v0.4.0) (2025-12-09)

### Features

- Added DSR response handling for better nushell compatibility.
- Added dynamic font resizing support.
- Added IME input support for languages such as Chinese and Japanese.
- Migrated rendering internals to RenderState.
- Unified the demo HTTP/WebSocket server for reverse proxy compatibility.

### Bug Fixes

- Corrected application cursor mode (DECCKM) handling for arrow keys.
- Fixed Unicode grapheme cluster rendering for complex scripts.
- Fixed selection overflow during auto-scroll and integrated selection highlighting into cell rendering.
- Added `contenteditable` to prevent browser extension conflicts.
- Enabled linefeed mode so newline moves the cursor back to column 0.

### Other Changes

- Added iOS support.
- Enabled alpha transparency in the canvas context.
- Simplified the publishing flow for new tags.
- Updated README badges, demo links, and project description.

## [0.3.0](https://github.com/coder/ghostty-web/compare/v0.2.1...v0.3.0) (2025-11-26)

### Features

- Added a one-line `npx @ghostty-web/demo@next` path for trying the library.
- Created and published the `@ghostty-web/demo` package.
- Implemented broader xterm.js-compatible API coverage.
- Simplified initialization with a module-level `init()` API.

### Bug Fixes

- Fixed demo package path resolution for installed and development builds.
- Improved demo terminal resizing to fit its container.
- Fixed multiple text highlighting and selection bugs.
- Persisted VT stream parser state across writes.
- Pinned the demo package to exact `ghostty-web` versions to avoid `npx` cache issues.
- Fixed terminal options not being passed to WASM.

### Documentation

- Updated README usage instructions and demo media.

## [0.2.1](https://github.com/coder/ghostty-web/compare/v0.2.0...v0.2.1) (2025-11-19)

### Other Changes

- Switched the package license to MIT.

## [0.2.0](https://github.com/coder/ghostty-web/compare/v0.1.1...v0.2.0) (2025-11-19)

### Features

- Improved xterm.js parity.
- Switched to Ghostty-native scrollback, alternate screen, and line wrapping support.
- Added scrolling support for the alternate screen.
- Implemented the buffer access API.
- Added hyperlink parsing, hyperlink rendering, and hover/clickable URL support.
- Added a right-click context menu.
- Added terminal modes API support.
- Improved scrollbar UX with auto-hide and interactive controls.
- Added smooth scrolling.

### Bug Fixes

- Fixed WASM build and Zig setup issues.
- Fixed duplicate paste behavior from the right-click context menu.
- Fixed copying text from scrollback and selected text ranges.
- Cleared text selection when clicking outside the canvas.
- Fixed npm publishing setup for main-branch and prepublish builds.

### Other Changes

- Redesigned the demo page and refreshed README documentation.

## [0.1.1](https://github.com/coder/ghostty-web/compare/v0.1.0...v0.1.1) (2025-11-13)

### Other Changes

- Bumped the package version to 0.1.1.

## [0.1.0](https://github.com/coder/ghostty-web/releases/tag/v0.1.0) (2025-11-13)

### Features

- Built the first Ghostty-backed WASM terminal prototype.
- Integrated Ghostty's VT parser and screen buffer with a Canvas renderer.
- Added keyboard input handling, terminal integration, FitAddon support, demos, and documentation.
- Added terminal text selection and paste support.
- Added optional WASM path auto-detection.
- Built WASM from the `ghostty-org/ghostty` submodule with repository patches.
- Added CI and npm trusted-publishing workflow setup.
