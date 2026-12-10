import { describe, expect, spyOn, test } from 'bun:test';
import { CustomGlyphAtlas, drawCustomGlyph, isCustomGlyph } from './custom-glyphs';

function drawing(codepoint: number, dpr: number, col = 0, row = 0) {
  const width = Math.round(7.5 * dpr);
  const height = Math.round(18 * dpr);
  const boxes: number[][] = [];
  const points: number[][] = [];
  const opacity: number[] = [];
  const ctx = {
    globalAlpha: 1,
    beginPath() {},
    closePath() {},
    save() {},
    restore() {},
    clip() {},
    stroke() {},
    fill() {},
    rect: (...rect: number[]) => boxes.push(rect.map((value) => value * dpr)),
    moveTo: (...point: number[]) => points.push(point.map((value) => value * dpr)),
    lineTo: (...point: number[]) => points.push(point.map((value) => value * dpr)),
    quadraticCurveTo: (...point: number[]) => points.push(point.map((value) => value * dpr)),
    fillRect() {
      opacity.push(this.globalAlpha);
    },
  };
  drawCustomGlyph(
    ctx as unknown as CanvasRenderingContext2D,
    codepoint,
    width * col,
    height * row,
    width,
    height,
    dpr
  );
  return { width, height, boxes, points, opacity, alpha: ctx.globalAlpha };
}

function inkAt(boxes: number[][], x: number, y: number) {
  return boxes.some(
    ([left, top, width, height]) => x >= left && x < left + width && y >= top && y < top + height
  );
}

describe('custom cell glyphs', () => {
  for (const dpr of [1, 1.5, 2, 2.625, 3]) {
    test(`light, heavy and double horizontals have no seams or soft edges at DPR ${dpr}`, () => {
      for (const codepoint of [0x2500, 0x2501, 0x2550]) {
        const a = drawing(codepoint, dpr);
        const b = drawing(codepoint, dpr, 1);
        for (const coord of [...a.boxes, ...b.boxes].flat()) {
          expect(coord).toBeCloseTo(Math.round(coord), 8);
        }
        const profile = Array.from({ length: a.height }, (_, y) => inkAt(a.boxes, 0.5, y + 0.5));
        expect(profile.filter(Boolean)).toHaveLength(
          Math.round(dpr) * (codepoint === 0x2500 ? 1 : 2)
        );
        for (let x = 0; x < 2 * a.width; x++) {
          expect(
            profile.every((ink, y) => inkAt([...a.boxes, ...b.boxes], x + 0.5, y + 0.5) === ink)
          ).toBe(true);
        }
      }
    });
  }

  for (const dpr of [1, 2, 3]) {
    test(`corners, junctions and arcs meet straight strokes at DPR ${dpr}`, () => {
      for (const [codepoint, horizontal, vertical] of [
        [0x250c, 0x2500, 0x2502],
        [0x2554, 0x2550, 0x2551],
      ]) {
        const corner = drawing(codepoint, dpr);
        const row = drawing(horizontal, dpr);
        const col = drawing(vertical, dpr);
        for (let y = 0; y < corner.height; y++) {
          expect(inkAt(corner.boxes, corner.width - 0.5, y + 0.5)).toBe(
            inkAt(row.boxes, 0.5, y + 0.5)
          );
        }
        for (let x = 0; x < corner.width; x++) {
          expect(inkAt(corner.boxes, x + 0.5, corner.height - 0.5)).toBe(
            inkAt(col.boxes, x + 0.5, 0.5)
          );
        }
      }
      const arc = drawing(0x256d, dpr);
      expect(arc.points.at(0)?.[0]).toBe(arc.width);
      expect(arc.points.at(-1)?.[1]).toBe(arc.height);
      const junction = drawing(0x256c, dpr);
      expect(
        inkAt(junction.boxes, Math.floor(junction.width / 2) + 0.5, junction.height / 2 + 0.5)
      ).toBe(false);
    });

    test(`blocks, shades and Powerline cover their own cell geometry at DPR ${dpr}`, () => {
      const block = drawing(0x2588, dpr, 1, 2);
      expect(block.boxes).toEqual([[block.width, 2 * block.height, block.width, block.height]]);
      expect(drawing(0x2591, dpr).opacity).toEqual([0.25]);
      expect(drawing(0x2592, dpr).opacity).toEqual([0.5]);
      expect(drawing(0x2593, dpr).opacity).toEqual([0.75]);
      expect(drawing(0x2593, dpr).alpha).toBe(1);
      const powerline = drawing(0xe0b0, dpr, 1);
      expect(powerline.points).toEqual([
        [powerline.width, 0],
        [powerline.width * 2, powerline.height / 2],
        [powerline.width, powerline.height],
      ]);
    });
  }

  for (const dpr of [1, 1.5, 2, 2.625, 3]) {
    test(`heavy and mixed joins fill their outer corners at DPR ${dpr}`, () => {
      for (const [codepoint, railX, railY, xSign, ySign] of [
        [0x250f, 0x2503, 0x2501, 1, 1], // ┏
        [0x2513, 0x2503, 0x2501, -1, 1], // ┓
        [0x2517, 0x2503, 0x2501, 1, -1], // ┗
        [0x251b, 0x2503, 0x2501, -1, -1], // ┛
        [0x2532, 0x2503, 0x2501, 1, 1], // ┲
        [0x2522, 0x2503, 0x2501, 1, 1], // ┢
        [0x250d, 0x2502, 0x2501, 1, 1], // ┍
        [0x250e, 0x2503, 0x2500, 1, 1], // ┎
      ]) {
        const [left, , width] = drawing(railX, dpr).boxes[0];
        const [, top, , height] = drawing(railY, dpr).boxes[0];
        const x = xSign === 1 ? left + 0.5 : left + width - 0.5;
        const y = ySign === 1 ? top + 0.5 : top + height - 0.5;
        expect(inkAt(drawing(codepoint, dpr).boxes, x, y)).toBe(true);
      }
    });

    test(`single strokes cross both double rails and tees stop at the near rail at DPR ${dpr}`, () => {
      for (const [cross, tee, single, double, vertical] of [
        [0x256a, 0x2564, 0x2502, 0x2550, true], // ╪ ╤
        [0x256b, 0x255f, 0x2500, 0x2551, false], // ╫ ╟
      ] as const) {
        const full = drawing(cross, dpr);
        const branch = drawing(tee, dpr);
        const singleLine = drawing(single, dpr);
        const doubleLine = drawing(double, dpr);
        for (let y = 0; y < full.height; y++) {
          for (let x = 0; x < full.width; x++) {
            const px = x + 0.5;
            const py = y + 0.5;
            const rail = inkAt(doubleLine.boxes, px, py);
            const axis = vertical ? py : px;
            const farEdge = vertical ? doubleLine.boxes[1][1] : doubleLine.boxes[1][0];
            const stroke = inkAt(singleLine.boxes, px, py);
            expect(inkAt(full.boxes, px, py)).toBe(rail || stroke);
            expect(inkAt(branch.boxes, px, py)).toBe(rail || (stroke && axis >= farEdge));
          }
        }
      }
    });

    test(`dashes leave a deliberate gap at cell boundaries at DPR ${dpr}`, () => {
      for (const [codepoint, dashCount, vertical] of [
        [0x254c, 2, false], // ╌
        [0x2505, 3, false], // ┅
        [0x250a, 4, true], // ┊
      ] as const) {
        const a = drawing(codepoint, dpr);
        const b = drawing(codepoint, dpr, vertical ? 0 : 1, vertical ? 1 : 0);
        expect(a.boxes).toHaveLength(dashCount);
        expect(b.boxes).toHaveLength(dashCount);
        const boxes = [...a.boxes, ...b.boxes];
        for (const coord of boxes.flat()) {
          expect(coord).toBeCloseTo(Math.round(coord), 8);
        }
        const boundary = vertical ? a.height : a.width;
        const crossPixel = a.boxes[0][vertical ? 0 : 1] + 0.5;
        const ink = (axis: number) =>
          vertical ? inkAt(boxes, crossPixel, axis) : inkAt(boxes, axis, crossPixel);
        const pixelRuns = Array.from({ length: boundary * 2 }, (_, i) => ink(i + 0.5));
        expect(pixelRuns.filter((filled, i) => filled && !pixelRuns[i - 1])).toHaveLength(
          dashCount * 2
        );
        expect(ink(boundary - 0.5)).toBe(false);
        expect(ink(boundary + 0.5)).toBe(true);
      }
    });
  }

  test('all supported codepoints produce geometry', () => {
    for (const [start, end] of [
      [0x2500, 0x259f],
      [0xe0b0, 0xe0b3],
    ]) {
      for (let codepoint = start; codepoint <= end; codepoint++) {
        expect(isCustomGlyph(codepoint)).toBe(true);
        const { boxes, points, opacity } = drawing(codepoint, 1);
        expect(boxes.length + points.length + opacity.length).toBeGreaterThan(0);
      }
    }
    expect(isCustomGlyph(0xe0a0)).toBe(false);
  });
});

describe('custom glyph atlas', () => {
  test('reuses a color page at backing-store cell boundaries and bounds page count', () => {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d')!;
    const blit = spyOn(ctx, 'drawImage');
    const atlas = new CustomGlyphAtlas(21, 21, 2.625);

    expect(atlas.draw(ctx, 0x2500, 21, 21, '#000000')).toBe(true);
    expect(atlas.draw(ctx, 0xe0b0, 42, 42, '#000000')).toBe(true);
    const page = blit.mock.calls[0][0] as HTMLCanvasElement;
    expect(blit.mock.calls[0]).toEqual([page, 0, 0, 21, 21, 8, 8, 8, 8]);
    expect(blit.mock.calls[1]).toEqual([page, 0, 210, 21, 21, 16, 16, 8, 8]);
    for (const color of ['#111111', '#222222', '#333333']) {
      expect(atlas.draw(ctx, 0x2500, 0, 0, color)).toBe(true);
    }
    const oldest = blit.mock.calls[2][0] as HTMLCanvasElement;
    expect(atlas.draw(ctx, 0x2500, 0, 0, '#000000')).toBe(true);
    expect(atlas.draw(ctx, 0x2500, 0, 0, '#444444')).toBe(true);
    expect(oldest.width).toBe(0);
    expect(page.width).toBeGreaterThan(0);
    expect(atlas.draw(ctx, 0x2500, 0, 0, '#555555')).toBe(false);
    expect(blit).toHaveBeenCalledTimes(7);

    atlas.clear();
    expect(page.width).toBe(0);
    expect(page.height).toBe(0);
    expect(atlas.draw(ctx, 0x2500, 0, 0, '#444444')).toBe(true);
  });
});
