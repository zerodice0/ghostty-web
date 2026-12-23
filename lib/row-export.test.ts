import { beforeAll, expect, test } from 'bun:test';
import { DirtyState, GhosttyTerminal } from './ghostty';
import {
  type GhosttyCell,
  type GhosttyWasmExports,
  type TerminalHandle,
  readScrollbackLineInto,
} from './types';

let module: WebAssembly.Module;

beforeAll(async () => {
  module = await WebAssembly.compile(
    await Bun.file(new URL('../ghostty-vt.wasm', import.meta.url)).arrayBuffer()
  );
});

async function createTerminal(cols: number, rows: number) {
  const instance = await WebAssembly.instantiate(module, { env: { log() {} } });
  const wasm = instance.exports as GhosttyWasmExports;
  const stats = { updates: 0, full: 0, ranges: [] as number[][] };
  let handle: TerminalHandle;
  const term = new GhosttyTerminal(
    {
      ...wasm,
      ghostty_web_terminal_new(cols, rows) {
        handle = wasm.ghostty_web_terminal_new(cols, rows);
        return handle;
      },
      ghostty_web_render_state_update(...args) {
        stats.updates++;
        return wasm.ghostty_web_render_state_update(...args);
      },
      ghostty_web_render_state_get_viewport(...args) {
        const count = wasm.ghostty_web_render_state_get_viewport(...args);
        stats.full += count;
        return count;
      },
      ghostty_web_render_state_get_row_range(...args) {
        const count = wasm.ghostty_web_render_state_get_row_range(...args);
        stats.ranges.push([args[1], args[2], count]);
        return count;
      },
    },
    wasm.memory,
    cols,
    rows
  );

  function fullViewport(): Uint8Array {
    const cells = term.cols * term.rows;
    const bytes = cells * 16;
    const ptr = wasm.ghostty_wasm_alloc_u8_array(bytes);
    try {
      expect(wasm.ghostty_web_render_state_get_viewport(handle, ptr, cells)).toBe(cells);
      return new Uint8Array(wasm.memory.buffer, ptr, bytes).slice();
    } finally {
      wasm.ghostty_wasm_free_u8_array(ptr, bytes);
    }
  }

  return { term, stats, fullViewport };
}

function pack(cells: GhosttyCell[]): Uint8Array {
  const bytes = new Uint8Array(cells.length * 16);
  const view = new DataView(bytes.buffer);
  for (const [i, cell] of cells.entries()) {
    const offset = i * 16;
    view.setUint32(offset, cell.codepoint, true);
    bytes.set(
      [cell.fg_r, cell.fg_g, cell.fg_b, cell.bg_r, cell.bg_g, cell.bg_b, cell.flags, cell.width],
      offset + 4
    );
    view.setUint16(offset + 12, cell.hyperlink_id, true);
    bytes[offset + 14] = cell.grapheme_len;
    bytes[offset + 15] = Number(cell.explicit_bg);
  }
  return bytes;
}

test('a 120×50 viewport exports one changed row even after markClean', async () => {
  const { term, stats, fullViewport } = await createTerminal(120, 50);
  try {
    term.write('\x1b[12;4H');
    const view = term.getViewport();
    term.markClean();
    expect(stats.full).toBe(6_000);
    stats.full = 0;

    term.write('한');
    expect(term.update()).toBe(DirtyState.PARTIAL);
    expect(term.isRowDirty(11)).toBe(true);
    expect(term.isRowDirty(12)).toBe(false);
    term.markClean();
    expect(term.isRowDirty(11)).toBe(false);
    expect(term.getViewport()).toBe(view);
    expect(view[11 * 120 + 3].codepoint).toBe('한'.codePointAt(0)!);
    expect(view[11 * 120 + 4].width).toBe(0);
    expect(pack(view)).toEqual(fullViewport());
    expect(stats.ranges).toEqual([[11, 1, 120]]);
    expect(stats.full).toBe(0);
  } finally {
    term.free();
  }
});

test('reading one row does not consume unread rows or borrow their cells', async () => {
  const { term, stats, fullViewport } = await createTerminal(24, 8);
  try {
    term.write('\x1b[2;1H');
    term.getViewport();
    term.markClean();
    stats.full = 0;

    term.write('A\x1b[4;1HB');
    const snapshot = term.getLine(1)!;
    expect(snapshot[0].codepoint).toBe(65);
    expect(stats.ranges).toEqual([[1, 1, 24]]);
    expect(term.isRowDirty(3)).toBe(true);
    term.markClean();

    term.write('\x1b[2;1HC\x1b[7;1HD');
    term.update();
    term.markClean();
    term.write('\x1b[8;1HE');
    term.markClean(); // No update has yet consumed this write.
    expect(pack(term.getViewport())).toEqual(fullViewport());
    expect(snapshot[0].codepoint).toBe(65);
    expect(stats.ranges).toEqual([
      [1, 1, 24],
      [1, 1, 24],
      [3, 1, 24],
      [6, 2, 48],
    ]);
    expect(stats.full).toBe(0);
  } finally {
    term.free();
  }
});

test('full invalidations use a single full export', async () => {
  const { term, stats, fullViewport } = await createTerminal(24, 8);
  try {
    term.write('\x1b[31mred');
    term.getViewport();
    for (const invalidate of [
      () => term.write('\x1b]4;1;#102030\x07'),
      () => term.write('\x1b]10;#123456\x07'),
      () => term.write('\x1b[?1049h'),
      () => term.write('\x1b[?1049l'),
      () => term.resize(27, 9),
      () => term.resize(21, 7),
      () => term.write('\x1b[2J'),
      () => term.write('\x1bc'),
    ]) {
      stats.full = 0;
      term.markClean();
      invalidate();
      expect(term.update()).toBe(DirtyState.FULL);
      term.markClean();
      expect(pack(term.getViewport())).toEqual(fullViewport());
      expect(stats.full).toBe(term.cols * term.rows);
      expect(stats.ranges).toEqual([]);
    }
  } finally {
    term.free();
  }
});

test('incremental cells match a full native export after shuffled writes and reads', async () => {
  const { term, fullViewport } = await createTerminal(25, 9);
  let seed = 0x6fe72d21;
  function pick(max: number): number {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 16) % max;
  }

  function at(text: string): void {
    term.write(`\x1b[${1 + pick(term.rows)};${1 + pick(term.cols)}H${text}`);
  }

  const actions = [
    () => at('\x1b[1;38;2;8;90;240;48;2;0;0;0mTrue\x1b[0m'),
    () => at('\x1b[31;44mPalette\x1b[0m'),
    () => at('한글 e\u0301 👩‍💻'),
    () => at('\x1b]8;;https://example.test/\x1b\\link\x1b]8;;\x1b\\'),
    () => at('\x1b[K'),
    () => term.write('\x1b[2J'),
    () => term.write('\x1b[2;6r\x1b[6;1Hone\r\ntwo\r\n\x1b[2T\x1b[r'),
    () => term.write(`\x1b[${term.rows};1Hscroll\r\n`),
    () => term.write(term.isAlternateScreen() ? '\x1b[?1049l' : '\x1b[?1049h'),
    () => term.write(`\x1b]4;1;#12${pick(256).toString(16).padStart(2, '0')}34\x07`),
    () => term.write('\x1b]11;#116699\x07\x1b[?5h'),
    () => term.write('\x1b[?5l\x1b]104;1\x07\x1b]111\x07'),
    () => term.resize(16 + pick(14), 7 + pick(5)),
    () => term.write('\x1bc'),
  ];

  try {
    term.getViewport();
    for (let round = 0; round < 15; round++) {
      const shuffled = actions.slice();
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = pick(i + 1);
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      for (const action of shuffled) {
        if (pick(2)) term.markClean();
        action();
        if (pick(2)) term.update();
        if (pick(2)) term.markClean();
        if (pick(2)) {
          const row = pick(term.rows);
          const snapshot = term.getLine(row)!;
          const expected = fullViewport();
          expect(pack(snapshot)).toEqual(
            expected.slice(row * term.cols * 16, (row + 1) * term.cols * 16)
          );
        }
        const viewport = term.getViewport();
        expect(pack(viewport)).toEqual(fullViewport());
      }
    }
  } finally {
    term.free();
  }
});

test('scrollback resolves colors once per write and only reuses renderer-owned cells', async () => {
  const { term, stats } = await createTerminal(12, 4);
  try {
    term.write('\x1b[31mfirst\r\nsecond\r\n\x1b[0m3\r\n4\r\n5\r\n6');
    const snapshot = term.getScrollbackLine(0)!;
    expect(snapshot[0].codepoint).toBe(102);
    const cells: GhosttyCell[] = [];
    expect(term[readScrollbackLineInto](0, cells)).toEqual(snapshot);
    const pooledCell = cells[0];
    expect(pooledCell).not.toBe(snapshot[0]);
    expect(term[readScrollbackLineInto](1, cells)?.[0]).toBe(pooledCell);
    expect(pooledCell.codepoint).toBe(115);
    expect(stats.updates).toBe(1);

    term.write('\x1b]4;1;#123456\x07');
    expect(term[readScrollbackLineInto](0, cells)?.[0]).toBe(pooledCell);
    expect(pooledCell.fg_r).toBe(0x12);
    expect(snapshot[0].fg_r).not.toBe(pooledCell.fg_r);
    expect(snapshot[0].codepoint).toBe(102);
    expect(stats.updates).toBe(2);
  } finally {
    term.free();
  }
});
