import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Ghostty, type GhosttyTerminal } from './ghostty';
import { CanvasRenderer } from './renderer';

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
});
