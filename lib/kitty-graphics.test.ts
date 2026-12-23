import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { deflateSync } from 'node:zlib';
import { Ghostty, type GhosttyTerminal } from './ghostty';
import { CanvasRenderer } from './renderer';
import { Terminal } from './terminal';
import { readScrollbackLineInto } from './types';

const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z/D/PwAG/gL+DHWJ3gAAAABJRU5ErkJggg==';
const RGBA = 'AP8A/w==';
const apc = (command: string, payload = '') => `\x1b_G${command};${payload}\x1b\\`;
const place = (id: number, z = 0) => apc(`a=T,f=32,s=1,v=1,i=${id},c=1,r=1,C=1,z=${z}`, RGBA);

describe('Kitty graphics', () => {
  let term: GhosttyTerminal;
  let renderer: CanvasRenderer;
  let ctx: CanvasRenderingContext2D;

  beforeEach(async () => {
    term = (await Ghostty.load()).createTerminal(8, 4);
    const canvas = document.createElement('canvas');
    ctx = canvas.getContext('2d')!;
    const context = spyOn(canvas, 'getContext').mockReturnValue(ctx);
    try {
      renderer = new CanvasRenderer(canvas, { cursorBlink: false });
    } finally {
      context.mockRestore();
    }
    term.write('\x1b[?25l');
    renderer.render(term, true);
  });

  afterEach(() => {
    renderer.dispose();
    term.free();
  });

  function placements(history = 0) {
    const { width, height } = renderer.getMetrics();
    term.graphics.prepare(width, height);
    term.update();
    return term.graphics.getPlacements(history);
  }

  test('decodes PNG and direct RGBA, answers queries, and rejects non-direct transfers', () => {
    term.write(apc('a=q,i=99,f=32,s=1,v=1', RGBA));
    expect(term.readResponse()).toBe('\x1b_Gi=99;OK\x1b\\');
    for (const medium of ['f', 't', 's']) {
      term.write(apc(`a=T,t=${medium},i=98,f=32,s=1,v=1`, 'bm90LWEtZmlsZQ=='));
      expect(term.readResponse()).toBe('\x1b_Gi=98;EINVAL: unsupported medium\x1b\\');
    }
    term.write(apc('a=T,f=100,i=11,c=1,r=1,C=1', PNG) + '\x1b[2;2H' + place(12));
    expect(
      [...placements()].sort((a, b) => a.id - b.id).map(({ id, col, row }) => [id, col, row])
    ).toEqual([
      [11, 0, 0],
      [12, 1, 1],
    ]);
    expect(Array.from(term.graphics.getPixels(11)?.bytes ?? [])).toEqual([255, 0, 255, 255]);
    expect(Array.from(term.graphics.getPixels(12)?.bytes ?? [])).toEqual([0, 255, 0, 255]);
  });

  test('keeps fixed placements on text overwrite, scrolls through history, deletes and clears', () => {
    term.write('\x1b[2;1H' + place(21) + '\x1b[2;1HX');
    expect(placements()[0]).toMatchObject({ id: 21, row: 1 });
    term.write('\x1b[4;1H\r\n');
    expect(placements()[0]).toMatchObject({ id: 21, row: 0 });
    term.write('\r\n');
    expect(placements()).toHaveLength(0);
    expect(placements(1)[0]).toMatchObject({ id: 21, row: 0 });
    expect(placements(2)[0]).toMatchObject({ id: 21, row: 1 });
    term.write(apc('a=d,d=I,i=21'));
    expect(placements(2)).toHaveLength(0);
    expect(term.graphics.getPixels(21)).toBeUndefined();
    term.write('\x1b[1;1H' + place(22) + '\x1b[2J');
    expect(placements()).toHaveLength(0);
  });

  test('honors source crop, cell offsets and resized geometry', () => {
    term.write(
      '\x1b[2;3H' + apc('a=T,f=32,s=2,v=1,i=31,c=2,r=1,C=1,x=1,w=1,X=2,Y=3', 'AAAA/wD/AP8=')
    );
    const before = placements()[0];
    expect(before).toMatchObject({
      col: 2,
      row: 1,
      offsetX: 2,
      offsetY: 3,
      sourceX: 1,
      sourceWidth: 1,
    });
    term.resize(10, 5);
    term.graphics.prepare(10, 20);
    term.update();
    expect(term.graphics.getPlacements(0)[0]).toMatchObject({
      col: 2,
      row: 1,
      offsetX: 2,
      offsetY: 3,
      width: 18,
      height: 17,
      sourceX: 1,
      sourceWidth: 1,
    });
  });

  test('resolves virtual and relative placements when the placeholder changes in a scrolled viewport', () => {
    term.write('\x1b[4;1H\r\n\x1b[1;1H');
    term.write(apc('a=T,f=32,s=1,v=1,i=51,p=1,c=1,r=1,U=1', RGBA));
    term.write(apc('a=t,f=32,s=1,v=1,i=52', RGBA));
    term.write(apc('a=p,i=52,p=1,P=51,Q=1,H=2,V=1,c=1,r=1,C=1'));
    term.write('\x1b[38;5;51m\u{10eeee}\u{0305}\u{0305}\x1b[0m');
    expect(placements(1).find((p) => p.id === 51)).toMatchObject({ col: 0, row: 1 });
    expect(placements(1).find((p) => p.id === 52)).toMatchObject({ col: 2, row: 2 });
    term.clearDirty();
    term.write('\x1b[1;1HX');
    expect(placements(1)).toHaveLength(0);
  });

  test('advances animations on monotonic ticks and refreshes the image generation', () => {
    let now = 1000;
    const clock = spyOn(performance, 'now').mockImplementation(() => now);
    try {
      term.write(place(61));
      term.write(apc('a=f,i=61,f=32,s=1,v=1,z=40', '/wAA/w=='));
      term.write(apc('a=a,i=61,r=1,z=40,s=3'));
      const before = placements()[0].generation;
      expect(Array.from(term.graphics.getPixels(61)?.bytes ?? [])).toEqual([0, 255, 0, 255]);
      now += 40;
      expect(placements()[0].generation).not.toBe(before);
      expect(Array.from(term.graphics.getPixels(61)?.bytes ?? [])).toEqual([255, 0, 0, 255]);
    } finally {
      clock.mockRestore();
    }
  });

  test('renders scrollback placements against the same floored viewport as text', () => {
    const draw = spyOn(ctx, 'drawImage');
    try {
      term.write('old ' + place(71) + '\x1b[4;1H\r\n');
      renderer.render(term, true, 0, term);
      expect(draw).not.toHaveBeenCalled();
      renderer.render(term, true, 1.75, term);
      const { width, height } = renderer.getMetrics();
      expect(draw.mock.calls[0]?.slice(5)).toEqual([4 * width, 0, width, height]);
      const list = term.graphics.getPlacements(1);
      renderer.render(term, false, 1.75, term);
      expect(term.graphics.getPlacements(1)).toBe(list);
      expect(draw).toHaveBeenCalledTimes(1); // A stationary, clean viewport need not composite again.
      term.write('\r\n');
      renderer.render(term, true, 1.75, term);
      expect(draw).toHaveBeenCalledTimes(1);
      renderer.render(term, true, 2, term);
      expect(draw.mock.calls[1]?.slice(5)).toEqual([4 * width, 0, width, height]);
    } finally {
      draw.mockRestore();
    }
  });

  test('hover repaint reads the same rows as text at a fractional scroll position', () => {
    term.write('\x1b[4;1H\r\n\x1b[1;1H\x1b]8;;https://example.test\x1b\\X\x1b]8;;\x1b\\');
    const linkId = term.getLine(0)?.[0].hyperlink_id ?? 0;
    expect(linkId).toBeGreaterThan(0);
    renderer.render(term, true, 1.5, term);
    const line = spyOn(term, 'getLine');
    const viewport = spyOn(term, 'getViewport');
    const history = spyOn(term, readScrollbackLineInto);
    const underline = spyOn(ctx, 'stroke');
    try {
      renderer.setHoveredHyperlinkId(linkId);
      renderer.render(term, false, 1.5, term);
      expect(underline).toHaveBeenCalledTimes(1);
      expect(history.mock.calls.map(([offset]) => offset)).toEqual([0]);
      expect(line).not.toHaveBeenCalled();
      expect(viewport).toHaveBeenCalledTimes(1);
    } finally {
      underline.mockRestore();
      history.mockRestore();
      line.mockRestore();
      viewport.mockRestore();
    }
  });

  test('reflows a pinned image with wrapped text when columns shrink', () => {
    const draw = spyOn(ctx, 'drawImage');
    try {
      term.write('123456' + place(72) + '7');
      renderer.render(term, true);
      const { width, height } = renderer.getMetrics();
      expect(draw.mock.calls[0]?.slice(5)).toEqual([6 * width, 0, width, height]);
      term.resize(4, 4);
      renderer.render(term, true, 1, term);
      expect(draw.mock.calls[1]?.slice(5)).toEqual([2 * width, height, width, height]);
    } finally {
      draw.mockRestore();
    }
  });

  test('isolates alternate screen images and clears both screens on RIS', () => {
    const draw = spyOn(ctx, 'drawImage');
    try {
      term.write(place(73));
      renderer.render(term, true);
      const primary = term.graphics.getPlacements(0)[0];
      const bitmap = draw.mock.calls[0][0] as HTMLCanvasElement;
      term.write('\x1b[?1049h');
      renderer.render(term);
      expect(bitmap.width).toBe(0);
      expect(term.graphics.getPlacements(0)).toHaveLength(0);
      term.write(place(73));
      renderer.render(term);
      expect(term.graphics.getPlacements(0)[0]?.generation).not.toBe(primary.generation);
      term.write('\x1b[?1049l');
      renderer.render(term);
      expect(term.graphics.getPlacements(0)[0]?.generation).toBe(primary.generation);
      term.write('\x1b[?1049h\x1bc');
      renderer.render(term);
      expect(term.graphics.getPlacements(0)).toHaveLength(0);
      expect(term.graphics.getPixels(73)).toBeUndefined();
      expect(draw).toHaveBeenCalledTimes(3);
    } finally {
      draw.mockRestore();
    }
  });

  test('uses device pixel geometry for placement offsets and native image size at DPR 2', () => {
    const canvas = document.createElement('canvas');
    const hiDpiCtx = canvas.getContext('2d')!;
    const getContext = spyOn(canvas, 'getContext').mockReturnValue(hiDpiCtx);
    const draw = spyOn(hiDpiCtx, 'drawImage');
    const prepare = spyOn(term.graphics, 'prepare');
    const hiDpi = new CanvasRenderer(canvas, { devicePixelRatio: 2 });
    try {
      const { width, height } = hiDpi.getMetrics();
      term.write('\x1b[2;2H' + apc('a=T,f=32,s=1,v=1,i=74,C=1,X=2,Y=4', RGBA));
      hiDpi.render(term, true);
      expect(prepare).toHaveBeenLastCalledWith(width * 2, height * 2);
      expect(canvas.width).toBe(term.cols * width * 2);
      expect(draw.mock.calls[0]?.slice(1)).toEqual([0, 0, 1, 1, width + 1, height + 2, 0.5, 0.5]);
    } finally {
      hiDpi.dispose();
      prepare.mockRestore();
      draw.mockRestore();
      getContext.mockRestore();
    }
  });

  test.each([1.25, 1.5])('aligns Kitty placements to the CSS cell grid at DPR %f', (dpr) => {
    const canvas = document.createElement('canvas');
    const hiDpiCtx = canvas.getContext('2d')!;
    const measure = spyOn(hiDpiCtx, 'measureText').mockReturnValue({
      width: 9,
      actualBoundingBoxAscent: 12,
      actualBoundingBoxDescent: 3,
    } as TextMetrics);
    const getContext = spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValueOnce(hiDpiCtx)
      .mockReturnValueOnce(hiDpiCtx);
    const hiDpi = new CanvasRenderer(canvas, { devicePixelRatio: dpr });
    getContext.mockRestore();
    measure.mockRestore();
    const draw = spyOn(hiDpiCtx, 'drawImage');
    try {
      term.write('\x1b[2;2H' + apc('a=T,f=32,s=1,v=1,i=74,c=2,r=2,C=1,X=2,Y=4', RGBA));
      hiDpi.render(term, true);

      expect(draw).toHaveBeenCalledTimes(1);
      const [x, y, width, height] = draw.mock.calls[0].slice(5) as number[];
      const cellWidthPx = Math.ceil(9 * dpr);
      const cellHeightPx = Math.round(17 * 1.2 * dpr);
      expect(x * dpr).toBeCloseTo(cellWidthPx + 2, 8);
      expect(y * dpr).toBeCloseTo(cellHeightPx + 4, 8);
      expect((x + width) * dpr).toBeCloseTo(3 * cellWidthPx, 8);
      expect((y + height) * dpr).toBeCloseTo(3 * cellHeightPx, 8);
    } finally {
      hiDpi.dispose();
      draw.mockRestore();
    }
  });

  test('keeps rendering after bitmap allocation fails and retries only a new generation', () => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    let allocations = 0;
    const contexts = spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
      this: HTMLCanvasElement,
      ...args: Parameters<typeof getContext>
    ) {
      const context = getContext.apply(this, args) as CanvasRenderingContext2D | null;
      if (context) {
        context.createImageData = () => {
          allocations++;
          throw new RangeError('bitmap allocation failed');
        };
      }
      return context;
    });
    const text = spyOn(ctx, 'fillText');
    try {
      term.write(place(75) + 'X');
      renderer.render(term, true);
      renderer.render(term, true);
      expect(allocations).toBe(1);
      expect(text.mock.calls.some(([glyph]) => glyph === 'X')).toBe(true);
      term.write('\x1b[?1049h');
      renderer.render(term, true);
      term.write('\x1b[?1049l\x1b[4;1H\r\n');
      renderer.render(term, true, 0, term);
      renderer.render(term, true, 1, term);
      expect(allocations).toBe(1);
      term.write(place(75));
      renderer.render(term, true);
      expect(allocations).toBe(2);
    } finally {
      text.mockRestore();
      contexts.mockRestore();
    }
  });

  test('rejects dimensions above Ghostty’s maximum before allocating a bitmap', () => {
    const max = term.graphics.getMaxDimension();
    expect(max).toBeGreaterThan(0);
    term.write(apc(`a=T,f=32,s=${max + 1},v=1,i=76,C=1`, RGBA));
    expect(term.readResponse()).toContain('EINVAL: dimensions too large');

    const read = spyOn(term.graphics, 'getPixels').mockReturnValue({
      width: 1,
      height: max + 1,
      format: 1,
      bytes: new Uint8Array(4),
    });
    const contexts = spyOn(HTMLCanvasElement.prototype, 'getContext');
    try {
      term.write(place(77));
      renderer.render(term, true);
      renderer.render(term, true);
      expect(read).toHaveBeenCalledTimes(1);
      expect(contexts).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
      contexts.mockRestore();
    }
  });

  test.each([
    { width: 4000, height: 2000, allocations: 1 }, // Exactly 64,000,000 bytes for both copies.
    { width: 4000, height: 2001, allocations: 0 }, // Each copy fits; both together do not.
    { width: 8000, height: 8000, allocations: 0 },
  ])('checks the default budget before allocating a $width × $height bitmap', (size) => {
    const read = spyOn(term.graphics, 'getPixels').mockReturnValue({
      width: size.width,
      height: size.height,
      format: 4,
      bytes: new Uint8Array(1),
    });
    const allocate = spyOn(ctx, 'createImageData').mockImplementation(() => {
      throw new RangeError('avoid allocating a large buffer in this test');
    });
    const contexts = spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx);
    const text = spyOn(ctx, 'fillText');
    try {
      term.write(place(79) + 'X');
      renderer.render(term, true);
      renderer.render(term, true);
      expect(contexts).toHaveBeenCalledTimes(size.allocations);
      expect(allocate).toHaveBeenCalledTimes(size.allocations);
      expect(read).toHaveBeenCalledTimes(1);
      expect(text.mock.calls.some(([glyph]) => glyph === 'X')).toBe(true);
    } finally {
      text.mockRestore();
      contexts.mockRestore();
      allocate.mockRestore();
      read.mockRestore();
    }
  });

  test('draws images with a WASM build that has no maximum-dimension export', () => {
    const exportsKey = 'wasm';
    term.graphics[exportsKey] = {
      ...term.graphics[exportsKey],
      ghostty_web_graphics_max_dimension: undefined,
    };
    const draw = spyOn(ctx, 'drawImage');
    try {
      term.write(place(76));
      renderer.render(term, true);
      expect(draw).toHaveBeenCalledTimes(1);
    } finally {
      draw.mockRestore();
    }
  });

  test.each(['null context', 'bad pixel copy'])('caches a bitmap failure: %s', (failure) => {
    const read = spyOn(term.graphics, 'getPixels');
    const contexts = spyOn(HTMLCanvasElement.prototype, 'getContext');
    if (failure === 'null context') contexts.mockReturnValue(null);
    else read.mockReturnValue({ width: 1, height: 1, format: 1, bytes: new Uint8Array(3) });
    try {
      term.write(place(78));
      renderer.render(term, true);
      renderer.render(term, true);
      expect(read).toHaveBeenCalledTimes(1);
      expect(contexts).toHaveBeenCalledTimes(1);
    } finally {
      read.mockRestore();
      contexts.mockRestore();
    }
  });

  test('keeps the text-only render path and does no image work beyond probing storage', () => {
    // WASM exports are immutable; copy them before spying on the calls.
    const exportsKey = 'wasm';
    const wasm = { ...term.graphics[exportsKey] };
    const storage = spyOn(wasm, 'ghostty_web_graphics_storage');
    const begin = spyOn(wasm, 'ghostty_web_graphics_begin');
    const tick = spyOn(wasm, 'ghostty_kitty_graphics_animation_tick');
    const size = spyOn(wasm, 'ghostty_web_terminal_set_cell_size');
    const allocate = spyOn(wasm, 'ghostty_wasm_alloc_u8_array');
    term.graphics[exportsKey] = wasm;
    const line = spyOn(term, 'getLine');
    const viewport = spyOn(term, 'getViewport');
    const draw = spyOn(ctx, 'drawImage');
    try {
      term.write('Text');
      renderer.render(term, true);
      expect(line).not.toHaveBeenCalled();
      expect(viewport).toHaveBeenCalledTimes(1);
      renderer.render(term);
      expect(line).not.toHaveBeenCalled();
      expect(viewport).toHaveBeenCalledTimes(1);
      expect(storage).toHaveBeenCalledTimes(2);
      for (const operation of [begin, tick, size, allocate, draw]) {
        expect(operation).not.toHaveBeenCalled();
      }
    } finally {
      line.mockRestore();
      viewport.mockRestore();
      draw.mockRestore();
    }
  });

  test('composites images in z order around text, reuses pixels and releases deleted bitmaps', () => {
    const events: string[] = [];
    const draw = spyOn(ctx, 'drawImage').mockImplementation((_source, ...args) => {
      events.push(`image:${args[4]}`);
    });
    const text = spyOn(ctx, 'fillText').mockImplementation((glyph) => {
      if (glyph === 'X') events.push('glyph');
    });
    const read = spyOn(term.graphics, 'getPixels');
    try {
      term.write(
        'X\x1b[1;3H' + place(41, 5) + '\x1b[1;2H' + place(42, -1) + '\x1b[1;1H' + place(43, -2)
      );
      renderer.render(term, true);
      const { width } = renderer.getMetrics();
      expect(events).toEqual(['image:0', `image:${width}`, 'glyph', `image:${2 * width}`]);
      expect(read).toHaveBeenCalledTimes(3);
      const deletedBitmap = draw.mock.calls[0][0] as HTMLCanvasElement;
      renderer.render(term, true);
      expect(read).toHaveBeenCalledTimes(3);
      term.write(apc('a=d,d=I,i=43'));
      events.length = 0;
      renderer.render(term);
      expect(events).toEqual([`image:${width}`, 'glyph', `image:${2 * width}`]);
      expect(deletedBitmap.width).toBe(0);
    } finally {
      read.mockRestore();
      text.mockRestore();
      draw.mockRestore();
    }
  });

  test('repaints only clipped runs of dirty rows and the images that overlap them', () => {
    term.resize(8, 10);
    term.write(place(81) + '\x1b[5;1H');
    renderer.render(term, true);
    const { width, height } = renderer.getMetrics();
    const draw = spyOn(ctx, 'drawImage');
    const rect = spyOn(ctx, 'rect');
    const clip = spyOn(ctx, 'clip');
    const save = spyOn(ctx, 'save');
    const restore = spyOn(ctx, 'restore');
    try {
      // Moving the cursor dirties its old and new rows (4 and 9) and their neighbors.
      term.write('\x1b[10;1Hhi');
      renderer.render(term);
      expect(draw).not.toHaveBeenCalled(); // The distant image is left in place.
      expect(rect.mock.calls).toEqual([
        [0, 3 * height, 8 * width, 3 * height],
        [0, 8 * height, 8 * width, 2 * height],
      ]);
      expect(clip).toHaveBeenCalledTimes(2);
      expect(save).toHaveBeenCalledTimes(2);
      expect(restore).toHaveBeenCalledTimes(2);

      rect.mockClear();
      term.write('\x1b[1;1Hhi');
      renderer.render(term);
      expect(rect.mock.calls).toEqual([
        [0, 0, 8 * width, 2 * height],
        [0, 8 * height, 8 * width, 2 * height],
      ]);
      expect(draw).toHaveBeenCalledTimes(1);
      expect(draw.mock.calls[0]?.slice(5)).toEqual([0, 0, width, height]);

      rect.mockClear();
      draw.mockClear();
      renderer.render(term, true);
      expect(rect).not.toHaveBeenCalled(); // A full repaint needs no clip.
      expect(draw).toHaveBeenCalledTimes(1);
    } finally {
      draw.mockRestore();
      rect.mockRestore();
      clip.mockRestore();
      save.mockRestore();
      restore.mockRestore();
    }
  });

  test('keeps overhanging text of rows beside a repainted run and skips farther rows', () => {
    term.write(place(82) + '\x1b[1;1HA\r\nB\r\nC\r\nD');
    renderer.render(term, true);
    const text = spyOn(ctx, 'fillText');
    const clear = spyOn(ctx, 'clearRect');
    try {
      term.write('\x1b[4;1Hd');
      renderer.render(term);
      // Rows 2 and 3 repaint; row 1 only contributes glyphs overhanging into them.
      expect(text.mock.calls.map(([glyph]) => glyph)).toEqual(['B', 'C', 'd']);
      const { height } = renderer.getMetrics();
      for (const [, y, , h] of clear.mock.calls) {
        expect(y).toBeGreaterThanOrEqual(2 * height);
        expect(y + h).toBeLessThanOrEqual(4 * height);
      }
    } finally {
      text.mockRestore();
      clear.mockRestore();
    }
  });

  test('keeps cached bitmaps of images outside the repainted rows within the memory limit', () => {
    const canvas = document.createElement('canvas');
    const limited = new CanvasRenderer(canvas, { cursorBlink: false, kittyBitmapMemoryLimit: 16 });
    const limitedCtx = canvas.getContext('2d')!;
    const draw = spyOn(limitedCtx, 'drawImage');
    const read = spyOn(term.graphics, 'getPixels');
    try {
      term.write(place(83) + '\x1b[4;1H' + place(84));
      limited.render(term, true);
      expect(draw).toHaveBeenCalledTimes(2);
      const { height } = limited.getMetrics();
      const bitmaps = draw.mock.calls.map(([source]) => source as HTMLCanvasElement);
      const lowerIndex = draw.mock.calls.findIndex((call) => call[6] === 3 * height);
      const [first, second] = [bitmaps[1 - lowerIndex], bitmaps[lowerIndex]];
      expect(read).toHaveBeenCalledTimes(2);

      draw.mockClear();
      term.write('\x1b[4;2Hx');
      limited.render(term);
      expect(draw).toHaveBeenCalledTimes(1);
      expect(draw.mock.calls[0]?.[0]).toBe(second);
      expect(read).toHaveBeenCalledTimes(2); // Neither bitmap was released or uploaded again.
      expect(first.width).toBe(1);
      expect(second.width).toBe(1);

      term.write(apc('a=d,d=i,i=84'));
      limited.render(term);
      expect(second.width).toBe(1); // Pixels stay cached until storage drops them.
      term.write(apc('a=d,d=I,i=84'));
      limited.render(term);
      expect(second.width).toBe(0);
      expect(first.width).toBe(1);
    } finally {
      read.mockRestore();
      draw.mockRestore();
      limited.dispose();
    }
  });
});

describe('Kitty graphics terminal configuration', () => {
  const rendererContext = 'ctx';

  test('uses native Kitty graphics defaults when no WASM config is needed', async () => {
    const ghostty = await Ghostty.load();
    const createTerminal = spyOn(ghostty, 'createTerminal');
    const terminal = new Terminal({ ghostty });
    try {
      // Terminal initializes theme to an empty object. Unset it to take the no-config path.
      terminal.options.theme = undefined;
      terminal.open(document.createElement('div'));
      expect(createTerminal.mock.calls).toEqual([[terminal.cols, terminal.rows, undefined]]);

      const term = terminal.wasmTerm!;
      term.write(apc('a=q,i=79,f=32,s=1,v=1', RGBA));
      expect(term.readResponse()).toBe('\x1b_Gi=79;OK\x1b\\');
    } finally {
      createTerminal.mockRestore();
      terminal.dispose();
    }
  });

  test.each([0, 7, 8])('uses the Terminal bitmap budget of %i bytes', async (limit) => {
    const terminal = new Terminal({ ghostty: await Ghostty.load(), kittyBitmapMemoryLimit: limit });
    try {
      terminal.open(document.createElement('div'));
      const { renderer, wasmTerm: term } = terminal;
      const draw = spyOn(renderer![rendererContext], 'drawImage');
      const contexts = spyOn(HTMLCanvasElement.prototype, 'getContext');
      try {
        terminal.write(place(80));
        renderer!.render(term!, true);
        const expected = limit === 8 ? 1 : 0;
        expect(contexts).toHaveBeenCalledTimes(expected);
        expect(draw).toHaveBeenCalledTimes(expected);
      } finally {
        contexts.mockRestore();
        draw.mockRestore();
      }
    } finally {
      terminal.dispose();
    }
  });

  test('evicts the least recently drawn offscreen bitmap only when a new one needs room', async () => {
    const terminal = new Terminal({ ghostty: await Ghostty.load(), kittyBitmapMemoryLimit: 16 });
    try {
      terminal.open(document.createElement('div'));
      const { renderer, wasmTerm: term } = terminal;
      const draw = spyOn(renderer![rendererContext], 'drawImage');
      try {
        terminal.write(place(101, 1) + place(102, 2));
        renderer!.render(term!);
        expect(draw).toHaveBeenCalledTimes(2);
        const [first, second] = draw.mock.calls.map(([canvas]) => canvas as HTMLCanvasElement);

        // Remove only placements, leaving the pixels available in WASM storage.
        terminal.write(apc('a=d,d=i,i=102'));
        renderer!.render(term!);
        expect(draw.mock.calls.at(-1)?.[0]).toBe(first);
        terminal.write(apc('a=d,d=i,i=101'));
        renderer!.render(term!);
        expect([first.width, second.width]).toEqual([1, 1]);

        terminal.write(place(103));
        renderer!.render(term!);
        expect([first.width, second.width, second.height]).toEqual([1, 0, 0]);
        const third = draw.mock.calls.at(-1)?.[0] as HTMLCanvasElement;
        expect(third).not.toBe(first);
        expect(third.width).toBe(1);

        terminal.write(apc('a=p,i=101,c=1,r=1,C=1,z=-1'));
        renderer!.render(term!);
        expect(draw.mock.calls.at(-2)?.[0]).toBe(first);
        expect(draw.mock.calls.at(-1)?.[0]).toBe(third);
      } finally {
        draw.mockRestore();
      }
    } finally {
      terminal.dispose();
    }
  });

  test('pins visible bitmaps across layers and draws a deferred image once room opens', async () => {
    const terminal = new Terminal({ ghostty: await Ghostty.load(), kittyBitmapMemoryLimit: 16 });
    try {
      terminal.open(document.createElement('div'));
      const { renderer, wasmTerm: term } = terminal;
      const ctx = renderer![rendererContext];
      const draw = spyOn(ctx, 'drawImage');
      const text = spyOn(ctx, 'fillText');
      const failures = spyOn(term!.graphics, 'rememberBitmapFailure');
      const contexts = spyOn(HTMLCanvasElement.prototype, 'getContext');
      try {
        terminal.write(place(104, 1) + place(105, 2));
        renderer!.render(term!);
        expect(contexts).toHaveBeenCalledTimes(2);
        expect(draw).toHaveBeenCalledTimes(2);
        const [first, second] = draw.mock.calls.map(([canvas]) => canvas as HTMLCanvasElement);

        terminal.write(place(106, -1073741825) + 'X');
        renderer!.render(term!);
        expect(contexts).toHaveBeenCalledTimes(2);
        expect(draw.mock.calls.slice(2).map(([canvas]) => canvas)).toEqual([first, second]);
        expect(text.mock.calls.some(([glyph]) => glyph === 'X')).toBe(true);
        expect([first.width, second.width]).toEqual([1, 1]);

        terminal.write(apc('a=d,d=i,i=104') + 'Y');
        renderer!.render(term!);
        expect(contexts).toHaveBeenCalledTimes(3);
        expect(draw).toHaveBeenCalledTimes(6);
        const deferred = draw.mock.calls[4][0] as HTMLCanvasElement;
        expect(deferred).not.toBe(first);
        expect(draw.mock.calls[5][0]).toBe(second);
        expect([first.width, second.width, deferred.width]).toEqual([0, 1, 1]);
        expect(text.mock.calls.some(([glyph]) => glyph === 'Y')).toBe(true);
        expect(failures).not.toHaveBeenCalled();
      } finally {
        contexts.mockRestore();
        failures.mockRestore();
        text.mockRestore();
        draw.mockRestore();
      }
    } finally {
      terminal.dispose();
    }
  });

  test('does not retry a deferred bitmap on unchanged frames', async () => {
    const terminal = new Terminal({ ghostty: await Ghostty.load(), kittyBitmapMemoryLimit: 8 });
    try {
      terminal.open(document.createElement('div'));
      const { renderer, wasmTerm: term } = terminal;
      const draw = spyOn(renderer![rendererContext], 'drawImage');
      const read = spyOn(term!.graphics, 'getPixels');
      try {
        terminal.write('\x1b[?25l' + place(109, 1));
        renderer!.render(term!);
        const [bitmap] = draw.mock.calls[0];

        // The single cached, visible bitmap leaves no room for the new placement.
        terminal.write(place(110, -1073741825));
        renderer!.render(term!);
        expect(read.mock.calls.map(([id]) => id)).toEqual([109, 110]);
        expect(draw.mock.calls.map(([canvas]) => canvas)).toEqual([bitmap, bitmap]);

        for (let frame = 0; frame < 2; frame++) {
          renderer!.render(term!);
          expect(read).toHaveBeenCalledTimes(2);
          expect(draw).toHaveBeenCalledTimes(2);
        }
      } finally {
        read.mockRestore();
        draw.mockRestore();
      }
    } finally {
      terminal.dispose();
    }
  });

  test('retries on a clean frame when a later layer frees bitmap budget by failing to draw', async () => {
    const terminal = new Terminal({ ghostty: await Ghostty.load(), kittyBitmapMemoryLimit: 8 });
    try {
      terminal.open(document.createElement('div'));
      const { renderer, wasmTerm: term } = terminal;
      const draw = spyOn(renderer![rendererContext], 'drawImage');
      try {
        terminal.write(place(107, 1));
        renderer!.render(term!);
        expect(draw).toHaveBeenCalledTimes(1);
        const old = draw.mock.calls[0][0] as HTMLCanvasElement;
        draw.mockImplementation((source) => {
          if (source === old) throw new Error('backing canvas failed');
        });

        terminal.write(place(108, -1073741825));
        renderer!.render(term!);
        expect(draw).toHaveBeenCalledTimes(2);
        expect(old.width).toBe(0);
        renderer!.render(term!);
        expect(draw).toHaveBeenCalledTimes(3);
        expect(draw.mock.calls[2][0]).not.toBe(old);
      } finally {
        draw.mockRestore();
      }
    } finally {
      terminal.dispose();
    }
  });

  test('limits the encoded APC payload across writes before Base64 decoding', async () => {
    const term = (await Ghostty.load()).createTerminal(8, 4, { kittyImageStorageLimit: 8 });
    try {
      term.write(apc('a=q,i=80,f=32,s=1,v=1', RGBA));
      expect(term.readResponse()).toBe('\x1b_Gi=80;OK\x1b\\');

      // The decoded eight bytes would fit; only the encoded payload exceeds the limit.
      const payload = Buffer.alloc(8).toString('base64');
      term.write(`\x1b_Ga=q,i=81,f=32,s=2,v=1;${payload.slice(0, 8)}`);
      term.write(`${payload.slice(8)}\x1b\\`);
      expect(term.readResponse()).toBeNull();

      term.write(apc('a=q,i=82,f=32,s=1,v=1', RGBA));
      expect(term.readResponse()).toBe('\x1b_Gi=82;OK\x1b\\');
    } finally {
      term.free();
    }
  });

  test('bounds stored images, a chunked transmission, and decompression output', async () => {
    const terminal = new Terminal({ ghostty: await Ghostty.load(), kittyImageStorageLimit: 16 });
    const responses: string[] = [];
    terminal.onData((data) => responses.push(data));
    try {
      terminal.open(document.createElement('div'));
      const term = terminal.wasmTerm!;
      const chunk = Buffer.alloc(9).toString('base64');
      terminal.write(apc('a=t,f=32,s=5,v=1,i=81,m=1', chunk));
      expect(responses).toHaveLength(0);
      terminal.write(apc('m=1', chunk));
      expect(responses.pop()).toContain('i=81;EINVAL');
      // A bad continuation must release the in-progress load and not swallow the next command.
      terminal.write(apc('a=q,i=82,f=32,s=1,v=1', RGBA));
      expect(responses.pop()).toBe('\x1b_Gi=82;OK\x1b\\');

      const compressed = deflateSync(Buffer.alloc(256)).toString('base64');
      expect(compressed.length).toBeLessThanOrEqual(16);
      terminal.write(apc('a=T,i=83,f=32,s=64,v=1,o=z', compressed));
      expect(responses.pop()).toContain('i=83;EINVAL: decompression failed');

      for (const id of [84, 85]) {
        terminal.write(
          apc(`a=T,i=${id},f=32,s=3,v=1,C=1`, Buffer.alloc(12, 255).toString('base64'))
        );
        expect(responses.pop()).toBe(`\x1b_Gi=${id};OK\x1b\\`);
      }
      term.graphics.prepare(8, 17);
      expect(term.graphics.getPixels(84)).toBeUndefined();
      expect(term.graphics.getPixels(85)?.bytes.length).toBe(12);
    } finally {
      terminal.dispose();
    }
  });

  test('enforces a per-screen placement cap while allowing replacement and reuse', async () => {
    const terminal = new Terminal({
      ghostty: await Ghostty.load(),
      kittyPlacementLimit: 1,
      kittyImageStorageLimit: 8,
    });
    const responses: string[] = [];
    terminal.onData((data) => responses.push(data));
    try {
      terminal.open(document.createElement('div'));
      const term = terminal.wasmTerm!;
      terminal.write(apc('a=t,i=91,f=32,s=1,v=1', RGBA));
      terminal.write(apc('a=p,i=91,p=1,c=1,r=1,C=1'));
      terminal.write('\x1b[2;2H' + apc('a=p,i=91,p=1,c=1,r=1,C=1'));
      expect(responses.pop()).toBe('\x1b_Gi=91,p=1;OK\x1b\\');
      terminal.write(apc('a=p,i=91,p=2,c=1,r=1,C=1'));
      expect(responses.pop()).toBe('\x1b_Gi=91,p=2;ENOSPC: placement storage full\x1b\\');
      term.graphics.prepare(8, 17);
      term.update();
      expect(term.graphics.getPlacements(0)).toMatchObject([{ id: 91, col: 1, row: 1 }]);

      terminal.write('\x1b[?1049h' + place(92));
      expect(responses.pop()).toBe('\x1b_Gi=92;OK\x1b\\');
      terminal.write(apc('a=p,i=92,p=2,c=1,r=1,C=1'));
      expect(responses.pop()).toContain('ENOSPC');
      const chunk = Buffer.alloc(6).toString('base64');
      terminal.write(apc('a=t,i=93,f=32,s=3,v=1,m=1', chunk));
      terminal.write(apc('m=0', chunk));
      expect(responses.pop()).toContain('i=93;EINVAL');

      terminal.write('\x1b[?1049l' + apc('a=d,d=i,i=91,p=1'));
      terminal.write(apc('a=p,i=91,p=2,c=1,r=1,C=1'));
      expect(responses.pop()).toBe('\x1b_Gi=91,p=2;OK\x1b\\');
      terminal.write('\x1bc' + place(94) + apc('a=p,i=94,p=1,c=1,r=1,C=1'));
      expect(responses.pop()).toContain('ENOSPC');
    } finally {
      terminal.dispose();
    }
  });

  test('preserves synchronized output on font changes and emits size reports immediately', async () => {
    const terminal = new Terminal({ cols: 8, rows: 4, ghostty: await Ghostty.load() });
    const responses: string[] = [];
    terminal.onData((data) => responses.push(data));
    try {
      terminal.open(document.createElement('div'));
      terminal.write('\x1b[?2048h\x1b[?2026h');
      expect(responses).toEqual(['\x1b[48;4;8;80;64t']);
      expect(terminal.getMode(2026)).toBe(true);
      terminal.options.fontSize = 19;
      expect(terminal.getMode(2026)).toBe(true);
      expect(responses).toEqual(['\x1b[48;4;8;80;64t', '\x1b[48;4;8;100;64t']);
      terminal.resize(10, 5);
      expect(terminal.getMode(2026)).toBe(false);
      expect(responses).toEqual([
        '\x1b[48;4;8;80;64t',
        '\x1b[48;4;8;100;64t',
        '\x1b[48;5;10;125;80t',
      ]);
    } finally {
      terminal.dispose();
    }
  });
});
