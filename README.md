# @zerodice0/ghostty-web

This fork of [coder/ghostty-web](https://github.com/coder/ghostty-web) uses [zerodice0/ghostty](https://github.com/zerodice0/ghostty) and adds Kitty graphics. Set `kittyImageStorageLimit`, `kittyBitmapMemoryLimit`, and `kittyPlacementLimit` on `Terminal` to tune the image storage, bitmap memory, and placement limits.

[Ghostty](https://github.com/ghostty-org/ghostty) for the web with [xterm.js](https://github.com/xtermjs/xterm.js) API compatibility — giving you a proper VT100 implementation in the browser.

- Migrate from xterm by changing your import: `@xterm/xterm` → `@zerodice0/ghostty-web`
- WASM-compiled parser from Ghostty—the same code that runs the native app
- Zero npm runtime dependencies

Originally created for [Mux](https://github.com/coder/mux) (a desktop app for isolated, parallel agentic development), but designed to be used anywhere.

## Try It

- [Live Demo](https://ghostty.ondis.co) on an ephemeral VM (thank you to Greg from [disco.cloud](https://disco.cloud) for hosting).

- On your computer:

  ```bash
  npx @ghostty-web/demo@next
  ```

  This starts a loopback-only HTTP server with a real shell on `http://127.0.0.1:8080`. The demo protects `/ws` with a per-run same-origin token and rejects cross-origin WebSocket handshakes. Works best on Linux and macOS.

  To intentionally bind somewhere else, set `HOST=<host>`. If you serve the demo through extra hostnames or a wildcard bind such as `HOST=0.0.0.0`, also set `GHOSTTY_ALLOWED_HOSTS=host1,host2`. Avoid remote exposure unless you understand the risk: the demo starts a real local shell.

![ghostty](https://github.com/user-attachments/assets/aceee7eb-d57b-4d89-ac3d-ee1885d0187a)

## Comparison with xterm.js

xterm.js is everywhere—VS Code, Hyper, countless web terminals. But it has fundamental issues:

| Issue                                    | xterm.js                                                         | ghostty-web                |
| ---------------------------------------- | ---------------------------------------------------------------- | -------------------------- |
| **Complex scripts** (Devanagari, Arabic) | Rendering issues                                                 | ✓ Proper grapheme handling |
| **XTPUSHSGR/XTPOPSGR**                   | [Not supported](https://github.com/xtermjs/xterm.js/issues/2570) | ✓ Full support             |

xterm.js reimplements terminal emulation in JavaScript. Every escape sequence, every edge case, every Unicode quirk—all hand-coded. Ghostty's emulator is the same battle-tested code that runs the native Ghostty app.

## Installation

```bash
npm install @zerodice0/ghostty-web
```

## Usage

ghostty-web aims to be API-compatible with the xterm.js API.

```javascript
import { init, Terminal } from '@zerodice0/ghostty-web';

await init();

const term = new Terminal({
  fontSize: 14,
  lineHeight: 1.2,
  minimumContrastRatio: 4.5,
  theme: {
    background: '#1a1b26',
    foreground: '#a9b1d6',
  },
});

term.open(document.getElementById('terminal'));
term.onData((data) => websocket.send(data));
websocket.onmessage = (e) => term.write(e.data);
```

**xterm.js compatibility change:** `lineHeight` scales the measured row height and defaults to `1.2`
(instead of xterm.js's `1.0`). Values below `1` are invalid in xterm.js and fall back to `1.2` in
this fork. Set `lineHeight: 1` explicitly to use the unexpanded font metrics.

`minimumContrastRatio` defaults to `1` (off) and accepts values from `1` to `21`. It adjusts text whose color
misses the target against its cell background. Faint text has half the target; box drawing, blocks,
and Powerline separators keep their original colors.

To serve the WASM as a separate asset in Vite, import
`@zerodice0/ghostty-web/ghostty-vt.wasm?url` and pass its URL to
`Ghostty.load(wasmUrl)`. Then pass the returned instance to `new Terminal({ ghostty })` instead of calling `init()`.

For a comprehensive client <-> server example, refer to the [upstream demo](https://github.com/coder/ghostty-web/blob/main/demo/index.html).

## IME input

The native textarea receives composition events. Provisional text appears over the terminal cursor and is never sent to the PTY until committed. Native IME keys (such as candidate-selection Enter or a Backspace inside a composition) stay in the editor. A terminal key, `input(data, true)`, or `paste()` commits any visible composition before sending its own data. Embedders sending keys through a separate transport can call `commitComposition()` before queuing the key.

Ordinary blur sends a native commit if the browser ended composition before blur; otherwise unfinished text is discarded. When switching panes, dispose of the old terminal before moving editor focus so the browser cannot commit unfinished text to the old pane on blur. Disposing or resetting drops any IME state that has not yet been sent. Normal composition events are supported; Safari's composition-free Hangul replacement sequences are deferred.

## Development

ghostty-web builds the `libghostty-vt` WASM target from [zerodice0/ghostty at `30902c22d0987030024d6895d5de2f22c2529c27`](https://github.com/zerodice0/ghostty/tree/30902c22d0987030024d6895d5de2f22c2529c27). A [compatibility patch](./patches/ghostty-wasm-api.patch) exposes the packed cell layout used by the Web renderer. Use the WASM file built alongside the library; the upstream WASM artifact exposes a different terminal and rendering API.

> Requires Zig 0.17.0 and Bun.

```bash
bun run build
```

Run `bun run test:zig` to apply the same patch temporarily and run the native Ghostty Web adapter tests (do not run it alongside the WASM build).

## License

[MIT](./LICENSE). See [third-party notices](./THIRD_PARTY_NOTICES.md) for the components distributed in the WASM binary.
