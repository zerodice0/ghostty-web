/**
 * Tests for Canvas Renderer
 *
 * Note: Most renderer tests are visual and require a browser environment.
 * These tests verify non-visual aspects like theme configuration.
 * Full visual tests are in examples/renderer-demo.html
 */

import { describe, expect, mock, spyOn, test } from 'bun:test';
import { rgbCss } from './render-colors';
import { CanvasRenderer, DEFAULT_THEME, mayBeEmojiPresentation } from './renderer';
import type { SelectionManager } from './selection-manager';
import { CellFlags, type GhosttyCell } from './types';

describe('CanvasRenderer', () => {
  describe('Default Theme', () => {
    test('has all required ANSI colors', () => {
      expect(DEFAULT_THEME.black).toBe('#000000');
      expect(DEFAULT_THEME.red).toBe('#cd3131');
      expect(DEFAULT_THEME.green).toBe('#0dbc79');
      expect(DEFAULT_THEME.yellow).toBe('#e5e510');
      expect(DEFAULT_THEME.blue).toBe('#2472c8');
      expect(DEFAULT_THEME.magenta).toBe('#bc3fbc');
      expect(DEFAULT_THEME.cyan).toBe('#11a8cd');
      expect(DEFAULT_THEME.white).toBe('#e5e5e5');
    });

    test('has all bright ANSI colors', () => {
      expect(DEFAULT_THEME.brightBlack).toBe('#666666');
      expect(DEFAULT_THEME.brightRed).toBe('#f14c4c');
      expect(DEFAULT_THEME.brightGreen).toBe('#23d18b');
      expect(DEFAULT_THEME.brightYellow).toBe('#f5f543');
      expect(DEFAULT_THEME.brightBlue).toBe('#3b8eea');
      expect(DEFAULT_THEME.brightMagenta).toBe('#d670d6');
      expect(DEFAULT_THEME.brightCyan).toBe('#29b8db');
      expect(DEFAULT_THEME.brightWhite).toBe('#ffffff');
    });

    test('has foreground and background colors', () => {
      expect(DEFAULT_THEME.foreground).toBe('#d4d4d4');
      expect(DEFAULT_THEME.background).toBe('#1e1e1e');
    });

    test('has cursor colors', () => {
      expect(DEFAULT_THEME.cursor).toBe('#ffffff');
      expect(DEFAULT_THEME.cursorAccent).toBe('#1e1e1e');
    });

    test('has selection colors', () => {
      // Selection colors are now solid (not semi-transparent overlay)
      // Ghostty-style: selection bg = foreground color, selection fg = background color
      expect(DEFAULT_THEME.selectionBackground).toBe('#d4d4d4');
      expect(DEFAULT_THEME.selectionForeground).toBe('#1e1e1e');
    });
  });

  describe('Theme Color Format', () => {
    test('all colors are valid hex strings', () => {
      const hexPattern = /^#[0-9a-f]{6}$/i;

      expect(DEFAULT_THEME.black).toMatch(hexPattern);
      expect(DEFAULT_THEME.foreground).toMatch(hexPattern);
      expect(DEFAULT_THEME.background).toMatch(hexPattern);
      expect(DEFAULT_THEME.cursor).toMatch(hexPattern);
    });
  });
});

function cell(values: Partial<GhosttyCell> = {}): GhosttyCell {
  return {
    codepoint: 0,
    fg_r: 123,
    fg_g: 0,
    fg_b: 0,
    bg_r: 0,
    bg_g: 0,
    bg_b: 0,
    flags: 0,
    width: 1,
    hyperlink_id: 0,
    grapheme_len: 0,
    ...values,
  };
}

function setup(lines: GhosttyCell[][], overlay?: HTMLElement) {
  const canvas = document.createElement('canvas');
  const renderer = new CanvasRenderer(canvas, { devicePixelRatio: 1 }, overlay);
  const ctx = canvas.getContext('2d')!;
  const cursor = { x: 0, y: 0, visible: false };
  const getLine = mock((y: number) => lines[y]);
  const buffer = {
    getLine,
    getCursor: () => cursor,
    getDimensions: () => ({ rows: lines.length, cols: lines[0].length }),
    isRowDirty: () => false,
    clearDirty() {},
  };
  return { ctx, cursor, renderer, buffer, getLine };
}

test('merges matching backgrounds across a wide cell, but not across color, selection or default gaps', () => {
  const red = { bg_r: 200 };
  const { renderer, ctx, buffer } = setup([
    [
      cell({ ...red, width: 2 }),
      cell({ width: 0 }),
      cell(red),
      cell({ bg_b: 200 }),
      cell(red),
      cell(red),
      cell(),
      cell(red),
    ],
  ]);
  renderer.setSelectionManager({
    hasSelection: () => true,
    getSelectionCoords: () => ({ startRow: 0, endRow: 0, startCol: 5, endCol: 5 }),
    getDirtySelectionRows: () => new Set<number>(),
  } as SelectionManager);
  const rects: [string | CanvasGradient | CanvasPattern, number, number][] = [];
  spyOn(ctx, 'fillRect').mockImplementation((x, _y, w) => rects.push([ctx.fillStyle, x, w]));
  renderer.render(buffer);
  const w = renderer.charWidth;
  expect(rects.slice(2)).toEqual([
    [rgbCss(200 << 16), 0, 3 * w],
    [rgbCss(200), 3 * w, w],
    [rgbCss(200 << 16), 4 * w, w],
    [DEFAULT_THEME.selectionBackground, 5 * w, w],
    [rgbCss(200 << 16), 7 * w, w],
  ]);
});

test('redraws both old and new cursor rows and adjacent overflow rows, then idles', () => {
  const { renderer, cursor, buffer, getLine } = setup(Array.from({ length: 10 }, () => [cell()]));
  cursor.y = 2;
  cursor.visible = true;
  renderer.render(buffer);
  getLine.mockClear();
  cursor.y = 7;
  renderer.render(buffer);
  expect(getLine.mock.calls.map(([y]) => y)).toEqual([1, 2, 3, 6, 7, 8, 7]);
  getLine.mockClear();
  renderer.render(buffer);
  expect(getLine).not.toHaveBeenCalled();
});

test('repaints only the rows whose selection changed', () => {
  const { renderer, buffer, getLine } = setup(Array.from({ length: 10 }, () => [cell()]));
  let endRow = 3;
  renderer.setSelectionManager({
    hasSelection: () => true,
    getSelectionCoords: () => ({ startRow: 2, endRow, startCol: 0, endCol: 0 }),
    getDirtySelectionRows: () => new Set<number>(),
  } as SelectionManager);
  renderer.render(buffer);
  getLine.mockClear();
  renderer.render(buffer);
  expect(getLine).not.toHaveBeenCalled();
  endRow = 5;
  renderer.render(buffer);
  // Row 2 kept its highlight; rows 3 to 5 changed and bring their neighbors.
  expect(getLine.mock.calls.map(([y]) => y)).toEqual([2, 3, 4, 5, 6]);
});

test.each([true, false])(
  'fits only overflowing emoji while leaving neighboring text alone (%s)',
  (overflow) => {
    const emoji = '✈️';
    const { ctx, renderer, buffer } = setup([
      [
        cell({ codepoint: emoji.codePointAt(0), grapheme_len: 2, width: 2 }),
        cell({ width: 0 }),
        cell({ codepoint: 'R'.codePointAt(0) }),
        cell({ codepoint: '한'.codePointAt(0), width: 2 }),
        cell({ width: 0 }),
      ],
    ]);
    const { width, baseline } = renderer.getMetrics();
    const measures = spyOn(ctx, 'measureText').mockReturnValue({
      actualBoundingBoxLeft: 0,
      actualBoundingBoxRight: (overflow ? 2.5 : 1.5) * width,
      actualBoundingBoxAscent: 12,
      actualBoundingBoxDescent: 2,
    } as TextMetrics);
    const calls: unknown[][] = [];
    spyOn(ctx, 'save').mockImplementation(() => calls.push(['save']));
    spyOn(ctx, 'translate').mockImplementation((x, y) => calls.push(['translate', x, y]));
    spyOn(ctx, 'scale').mockImplementation((x, y) => calls.push(['scale', x, y]));
    spyOn(ctx, 'fillText').mockImplementation((...args) => calls.push(args));
    spyOn(ctx, 'restore').mockImplementation(() => calls.push(['restore']));
    renderer.render({ ...buffer, getGraphemeString: () => emoji });
    expect(measures.mock.calls).toEqual([[emoji]]);
    expect(calls).toEqual([
      ['scale', 1, 1], // Device-pixel transform set at the start of the render.
      ...(overflow
        ? [
            ['save'],
            ['translate', 0, baseline - 1],
            ['scale', 0.8, 0.8],
            [emoji, 0, 0],
            ['restore'],
          ]
        : [[emoji, 0, baseline]]),
      ['R', 2 * width, baseline],
      ['한', 3 * width, baseline],
    ]);
  }
);

test('restores cached Canvas2D styles after the cursor, bitmap reset and theme change', () => {
  const { renderer, ctx, cursor, buffer } = setup([
    [cell({ codepoint: 65, flags: CellFlags.BOLD })],
  ]);
  const seen: unknown[][] = [];
  spyOn(ctx, 'fillText').mockImplementation((text) => seen.push([text, ctx.font, ctx.fillStyle]));
  const normal = ['A', 'bold 15px monospace', rgbCss(123 << 16)];
  let savedFont = '';
  let savedFill: typeof ctx.fillStyle = '';
  spyOn(ctx, 'save').mockImplementation(() => {
    savedFont = ctx.font;
    savedFill = ctx.fillStyle;
  });
  spyOn(ctx, 'restore').mockImplementation(() => {
    ctx.font = savedFont;
    ctx.fillStyle = savedFill;
  });
  cursor.visible = true;
  renderer.render(buffer);
  expect(seen).toEqual([normal, ['A', 'bold 15px monospace', DEFAULT_THEME.cursorAccent]]);
  seen.length = 0;
  cursor.visible = false;
  renderer.render(buffer);
  expect(seen).toEqual([normal]);
  seen.length = 0;
  renderer.resize(1, 1);
  ctx.font = '10px sans-serif'; // Simulate the browser's canvas reset.
  renderer.render(buffer);
  expect(seen).toEqual([normal]);
  renderer.setTheme({ background: '#112233' });
  const rect = spyOn(ctx, 'fillRect').mockImplementation(() =>
    expect(ctx.fillStyle).toBe('#112233')
  );
  renderer.render(buffer);
  expect(rect).toHaveBeenCalledTimes(1);
});

test('updates overlay fade and scrollback length without repainting clean terminal rows', () => {
  const overlay = document.createElement('div');
  const { renderer, buffer, getLine } = setup([[cell()], [cell()]], overlay);
  let length = 30;
  const history = { getScrollbackLength: () => length, getScrollbackLine: () => null };
  renderer.render(buffer, false, 0, history, 1);
  getLine.mockClear();
  const oldTop = overlay.firstElementChild?.getAttribute('style');
  length = 60;
  renderer.render(buffer, false, 0, history, 0.5);
  expect(overlay.firstElementChild?.getAttribute('style')).not.toBe(oldTop);
  renderer.render(buffer, false, 0, history, 0);
  expect(overlay.style.display).toBe('none');
  expect(getLine).not.toHaveBeenCalled();
});

const emojiCacheOf = (renderer: CanvasRenderer) =>
  (renderer as unknown as { emojiInkCache: Map<string, unknown> }).emojiInkCache;

describe('emoji measurement cache', () => {
  const emoji = '✈️';
  const inkOf = (width: number) =>
    ({
      actualBoundingBoxLeft: 0,
      actualBoundingBoxRight: width,
      actualBoundingBoxAscent: 12,
      actualBoundingBoxDescent: 2,
    }) as TextMetrics;
  const emojiCell = (flags = 0) =>
    cell({ codepoint: emoji.codePointAt(0), grapheme_len: 2, width: 2, flags });
  const emojiLine = (flags = 0) => [
    emojiCell(flags),
    cell({ width: 0 }),
    emojiCell(flags),
    cell({ width: 0 }),
  ];

  test('measures each emoji once per font and keeps the fitted result stable', () => {
    const { ctx, renderer, buffer } = setup([emojiLine(), emojiLine(CellFlags.BOLD)]);
    const { width } = renderer.getMetrics();
    const measures = spyOn(ctx, 'measureText').mockReturnValue(inkOf(2.5 * width));
    const scales: number[] = [];
    spyOn(ctx, 'scale').mockImplementation((x) => scales.push(x));
    const source = { ...buffer, getGraphemeString: () => emoji };
    renderer.render(source, true);
    renderer.render(source, true);
    expect(measures.mock.calls).toEqual([[emoji], [emoji]]); // Regular and bold fonts.
    // The first scale call is the device-pixel transform; each emoji then fits at 0.8.
    expect(scales.slice(1).every((scale) => scale === 0.8)).toBe(true);
    expect(scales.length).toBeGreaterThan(4);
  });

  test('remeasures after font changes, remeasureFont() and loaded fonts, and unsubscribes', () => {
    const fonts = new EventTarget();
    Object.defineProperty(document, 'fonts', { value: fonts, configurable: true });
    try {
      const { ctx, renderer, buffer } = setup([emojiLine()]);
      const measures = spyOn(ctx, 'measureText').mockReturnValue(inkOf(1));
      const source = { ...buffer, getGraphemeString: () => emoji };
      renderer.render(source, true);
      expect(measures).toHaveBeenCalledTimes(1);
      renderer.setFontSize(16);
      renderer.render(source, true);
      expect(measures).toHaveBeenCalledTimes(2);
      renderer.setFontFamily('serif');
      renderer.render(source, true);
      expect(measures).toHaveBeenCalledTimes(3);
      renderer.remeasureFont();
      renderer.render(source, true);
      expect(measures).toHaveBeenCalledTimes(4);
      fonts.dispatchEvent(new Event('loadingdone'));
      renderer.render(source, true);
      expect(measures).toHaveBeenCalledTimes(5);
      renderer.render(source, true);
      expect(measures).toHaveBeenCalledTimes(5);
      renderer.dispose();
      expect(emojiCacheOf(renderer).size).toBe(0);
      fonts.dispatchEvent(new Event('loadingdone'));
      renderer.render(source, true);
      expect(measures).toHaveBeenCalledTimes(5 + 1); // Not cleared by a disposed renderer.
    } finally {
      Reflect.deleteProperty(document, 'fonts');
    }
  });

  test('bounds the number of cached emoji', () => {
    const count = 600;
    const line = Array.from({ length: count }, () => [emojiCell(), cell({ width: 0 })]).flat();
    const { ctx, renderer, buffer } = setup([line]);
    const measures = spyOn(ctx, 'measureText').mockReturnValue(inkOf(1));
    let n = 0;
    renderer.render({ ...buffer, getGraphemeString: () => `😀\u200d${n++ % count}` }, true);
    expect(measures).toHaveBeenCalledTimes(count);
    expect(emojiCacheOf(renderer).size).toBeLessThanOrEqual(512);
  });

  test('the code point pre-check never rejects text the emoji pattern accepts', () => {
    const pattern = /^(?:\p{Emoji_Presentation}|\p{Emoji}\uFE0F)/u;
    for (let code = 0; code <= 0x10ffff; code++) {
      if (code >= 0xd800 && code <= 0xdfff) continue;
      const char = String.fromCodePoint(code);
      if (pattern.test(char) || pattern.test(`${char}\uFE0F`)) {
        expect(mayBeEmojiPresentation(char)).toBe(true);
      }
    }
    expect(mayBeEmojiPresentation('한')).toBe(false);
    expect(mayBeEmojiPresentation('漢')).toBe(false);
    expect(mayBeEmojiPresentation('😀')).toBe(true);
  });
});
