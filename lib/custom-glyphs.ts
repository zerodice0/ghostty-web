// U+2500–257F, in codepoint order. Each entry is left/up/right/down stroke
// weight (0 = none, 1 = light/single, 2 = heavy, 3 = double), then dash count.
const BOX_STROKES = [
  // U+2500–2507
  '10100',
  '20200',
  '01010',
  '02020',
  '10103',
  '20203',
  '01013',
  '02023',
  // U+2508–250F
  '10104',
  '20204',
  '01014',
  '02024',
  '00110',
  '00210',
  '00120',
  '00220',
  // U+2510–2517
  '10010',
  '20010',
  '10020',
  '20020',
  '01100',
  '01200',
  '02100',
  '02200',
  // U+2518–251F
  '11000',
  '21000',
  '12000',
  '22000',
  '01110',
  '01210',
  '02110',
  '01120',
  // U+2520–2527
  '02120',
  '02210',
  '01220',
  '02220',
  '11010',
  '21010',
  '12010',
  '11020',
  // U+2528–252F
  '12020',
  '22010',
  '21020',
  '22020',
  '10110',
  '20110',
  '10210',
  '20210',
  // U+2530–2537
  '10120',
  '20120',
  '10220',
  '20220',
  '11100',
  '21100',
  '11200',
  '21200',
  // U+2538–253F
  '12100',
  '22100',
  '12200',
  '22200',
  '11110',
  '21110',
  '11210',
  '21210',
  // U+2540–2547
  '12110',
  '11120',
  '12120',
  '22110',
  '12210',
  '21120',
  '11220',
  '22210',
  // U+2548–254F
  '21220',
  '22120',
  '12220',
  '22220',
  '10102',
  '20202',
  '01012',
  '02022',
  // U+2550–2557
  '30300',
  '03030',
  '00310',
  '00130',
  '00330',
  '30010',
  '10030',
  '30030',
  // U+2558–255F
  '01300',
  '03100',
  '03300',
  '31000',
  '13000',
  '33000',
  '01310',
  '03130',
  // U+2560–2567
  '03330',
  '31010',
  '13030',
  '33030',
  '30310',
  '10130',
  '30330',
  '31300',
  // U+2568–256F
  '13100',
  '33300',
  '31310',
  '13130',
  '33330',
  '00110',
  '10010',
  '11000',
  // U+2570–2577
  '01100',
  '00000',
  '00000',
  '00000',
  '10000',
  '01000',
  '00100',
  '00010',
  // U+2578–257F
  '20000',
  '02000',
  '00200',
  '00020',
  '10200',
  '01020',
  '20100',
  '02010',
];

export function isCustomGlyph(codepoint: number): boolean {
  return (
    (codepoint >= 0x2500 && codepoint <= 0x259f) || (codepoint >= 0xe0b0 && codepoint <= 0xe0b3)
  );
}

// Quadrants of U+2596–259F: bits are upper left, upper right, lower left, lower right.
const QUADRANTS = [4, 8, 1, 13, 9, 7, 11, 2, 6, 14];

/** Draw a cell glyph with integer backing-store boundaries, independent of the font. */
export function drawCustomGlyph(
  ctx: CanvasRenderingContext2D,
  codepoint: number,
  x: number,
  y: number,
  width: number,
  height: number,
  dpr: number
): void {
  const px = (n: number) => (x + n) / dpr;
  const py = (n: number) => (y + n) / dpr;
  const rect = (left: number, top: number, right: number, bottom: number) => {
    if (right > left && bottom > top) {
      ctx.rect(px(left), py(top), (right - left) / dpr, (bottom - top) / dpr);
    }
  };
  const move = (a: number, b: number) => ctx.moveTo(px(a), py(b));
  const line = (a: number, b: number) => ctx.lineTo(px(a), py(b));
  const middleX = Math.round(width / 2);
  const middleY = Math.round(height / 2);
  // Leave a pixel of space between the two rails at normal font sizes.
  const light = Math.max(1, Math.min(Math.round(dpr), Math.floor(Math.min(width, height) / 3)));
  const centerX = Math.round((width - light) / 2) + light / 2;
  const centerY = Math.round((height - light) / 2) + light / 2;

  ctx.beginPath();
  if (codepoint >= 0xe0b0) {
    const right = codepoint <= 0xe0b1;
    const start = right ? 0 : width;
    const tip = right ? width : 0;
    move(start, 0);
    line(tip, middleY);
    line(start, height);
    if ((codepoint & 1) === 0) {
      ctx.closePath();
      ctx.fill();
    } else {
      // Use a filled chevron so the stroke stays inside its cell at both ends.
      const inset = right ? Math.min(light, width) : -Math.min(light, width);
      line(start, Math.max(0, height - light));
      line(tip - inset, middleY);
      line(start, Math.min(light, height));
      ctx.closePath();
      ctx.fill();
    }
    return;
  }

  if (codepoint >= 0x2580) {
    if (codepoint === 0x2580) rect(0, 0, width, middleY);
    else if (codepoint <= 0x2588) {
      rect(0, Math.round((height * (0x2588 - codepoint)) / 8), width, height);
    } else if (codepoint <= 0x258f) {
      rect(0, 0, Math.round((width * (0x2590 - codepoint)) / 8), height);
    } else if (codepoint === 0x2590) rect(middleX, 0, width, height);
    else if (codepoint <= 0x2593) {
      const alpha = ctx.globalAlpha;
      ctx.globalAlpha = alpha * ((codepoint - 0x2590) / 4);
      ctx.fillRect(px(0), py(0), width / dpr, height / dpr);
      ctx.globalAlpha = alpha;
      return;
    } else if (codepoint === 0x2594) rect(0, 0, width, Math.round(height / 8));
    else if (codepoint === 0x2595) rect(Math.round((7 * width) / 8), 0, width, height);
    else {
      const mask = QUADRANTS[codepoint - 0x2596];
      if (mask & 1) rect(0, 0, middleX, middleY);
      if (mask & 2) rect(middleX, 0, width, middleY);
      if (mask & 4) rect(0, middleY, middleX, height);
      if (mask & 8) rect(middleX, middleY, width, height);
    }
    ctx.fill();
    return;
  }

  const strokes = BOX_STROKES[codepoint - 0x2500];
  if (codepoint >= 0x256d && codepoint <= 0x2573) {
    ctx.save();
    ctx.rect(px(0), py(0), width / dpr, height / dpr);
    ctx.clip();
    ctx.beginPath();
    if (codepoint <= 0x2570) {
      const edgeX = strokes[0] === '1' ? 0 : width;
      const edgeY = strokes[1] === '1' ? 0 : height;
      const radius = Math.min(centerX, width - centerX, centerY, height - centerY);
      const bendX = centerX + Math.sign(edgeX - centerX) * radius;
      const bendY = centerY + Math.sign(edgeY - centerY) * radius;
      move(edgeX, centerY);
      line(bendX, centerY);
      ctx.quadraticCurveTo(px(centerX), py(centerY), px(centerX), py(bendY));
      line(centerX, edgeY);
    } else {
      // Extend diagonals beyond the clip so adjacent diagonal cells meet at a corner.
      if (codepoint !== 0x2572) {
        move(width * 2, -height);
        line(-width, height * 2);
      }
      if (codepoint !== 0x2571) {
        move(-width, -height);
        line(width * 2, height * 2);
      }
    }
    ctx.lineWidth = light / dpr;
    ctx.strokeStyle = ctx.fillStyle;
    ctx.stroke();
    ctx.restore();
    return;
  }

  const dashCount = Number(strokes[4]);
  if (dashCount) {
    const horizontal = strokes[0] !== '0';
    const length = horizontal ? width : height;
    const center = horizontal ? centerY : centerX;
    const thickness = strokes[horizontal ? 0 : 1] === '2' ? light * 2 : light;
    const start = Math.floor(center - thickness / 2);
    const gap = Math.max(1, Math.floor(length / (dashCount * 3)));
    for (let i = 0; i < dashCount; i++) {
      const a = Math.round((length * i) / dashCount);
      const end = Math.round((length * (i + 1)) / dashCount);
      if (end === a) continue;
      const b = Math.max(a + 1, end - gap);
      if (horizontal) rect(a, start, b, start + thickness);
      else rect(start, a, start + thickness, b);
    }
    ctx.fill();
    return;
  }

  // Each arm starts at the outside edge. Opposite arms share a center; double
  // arms turn into the perpendicular rails of their own quadrants at junctions.
  const laneGap = Math.max(
    1,
    Math.min(light + Math.round(dpr), Math.floor((Math.min(width, height) - light) / 2))
  );
  for (let arm = 0; arm < 4; arm++) {
    const weight = Number(strokes[arm]);
    if (!weight) continue;
    const horizontal = arm % 2 === 0;
    const positive = arm >= 2;
    const axis = horizontal ? centerX : centerY;
    const cross = horizontal ? centerY : centerX;
    const length = horizontal ? width : height;
    const perpendicular = horizontal ? 1 : 0;
    const opposite = (arm + 2) % 4;
    const perpendicularWeight = Math.max(
      Number(strokes[perpendicular]),
      Number(strokes[perpendicular + 2])
    );
    const thickness = weight === 2 ? light * 2 : light;
    const joinThickness = perpendicularWeight === 2 ? light * 2 : light;
    const lanes = weight === 3 ? [-1, 1] : [0];
    for (const lane of lanes) {
      let end = axis;
      if (lane) {
        const near = perpendicular + (lane > 0 ? 2 : 0);
        const far = perpendicular + (lane < 0 ? 2 : 0);
        if (strokes[near] === '3') end += positive ? laneGap : -laneGap;
        else if (strokes[far] === '3' && strokes[opposite] !== '3') {
          end += positive ? -laneGap : laneGap;
        }
      } else if (perpendicularWeight === 3) {
        // As in Ghostty, a tee stops at the near rail; a crossing reaches both rails.
        const stopsAtNearRail =
          strokes[perpendicular] === strokes[perpendicular + 2] &&
          strokes[opposite] !== strokes[arm];
        end += (positive === stopsAtNearRail ? 1 : -1) * laneGap;
      }
      const crossStart = Math.floor(cross + lane * laneGap - thickness / 2);
      // Match the actual edges of the perpendicular stroke, including odd pixel widths.
      const joinStart = Math.floor(end - joinThickness / 2);
      const inner = positive ? joinStart : joinStart + joinThickness;
      const a = positive ? Math.max(0, inner) : 0;
      const b = positive ? length : Math.min(length, inner);
      const crossLength = horizontal ? height : width;
      const c = Math.max(0, crossStart);
      const d = Math.min(crossLength, crossStart + thickness);
      if (horizontal) rect(a, c, b, d);
      else rect(c, a, d, b);
    }
  }
  // Fill the union once so overlapping arms don't darken faint glyphs.
  ctx.fill();
}

// Each color page is immutable once created so the browser can reuse its texture.
// Cap memory and rate-limit eviction so a rainbow of colors cannot churn pages.
const ATLAS_COLUMNS = 16;
const ATLAS_GLYPH_COUNT = 164;
const ATLAS_ROWS = Math.ceil(ATLAS_GLYPH_COUNT / ATLAS_COLUMNS);
const ATLAS_BYTES = 2 * 1024 * 1024;
const ATLAS_MAX_PAGES = 4;

export class CustomGlyphAtlas {
  private readonly pages = new Map<string, HTMLCanvasElement>();
  private lastColor?: string;
  private nextEviction = 0;

  constructor(
    private readonly width: number,
    private readonly height: number,
    private readonly dpr: number
  ) {}

  draw(
    ctx: CanvasRenderingContext2D,
    codepoint: number,
    x: number,
    y: number,
    color: string
  ): boolean {
    let page = this.pages.get(color);
    if (!page) {
      const width = ATLAS_COLUMNS * this.width;
      const height = ATLAS_ROWS * this.height;
      const capacity = Math.min(ATLAS_MAX_PAGES, Math.floor(ATLAS_BYTES / (width * height * 4)));
      if (!capacity) return false;
      if (this.pages.size >= capacity) {
        const now = performance.now();
        if (now < this.nextEviction) return false;
        const [oldColor, oldPage] = this.pages.entries().next().value!;
        this.pages.delete(oldColor);
        oldPage.width = oldPage.height = 0;
        this.nextEviction = now + 250;
      }
      page = ctx.canvas.ownerDocument.createElement('canvas');
      page.width = width;
      page.height = height;
      const pageCtx = page.getContext('2d');
      if (!pageCtx) return false;
      pageCtx.scale(this.dpr, this.dpr);
      pageCtx.fillStyle = color;
      for (let i = 0; i < ATLAS_GLYPH_COUNT; i++) {
        drawCustomGlyph(
          pageCtx,
          i < 160 ? 0x2500 + i : 0xe0b0 + i - 160,
          (i % ATLAS_COLUMNS) * this.width,
          Math.floor(i / ATLAS_COLUMNS) * this.height,
          this.width,
          this.height,
          this.dpr
        );
      }
      this.pages.set(color, page);
    } else if (color !== this.lastColor) {
      this.pages.delete(color);
      this.pages.set(color, page);
    }
    this.lastColor = color;
    const i = codepoint >= 0xe0b0 ? codepoint - 0xe0b0 + 160 : codepoint - 0x2500;
    ctx.drawImage(
      page,
      (i % ATLAS_COLUMNS) * this.width,
      Math.floor(i / ATLAS_COLUMNS) * this.height,
      this.width,
      this.height,
      x / this.dpr,
      y / this.dpr,
      this.width / this.dpr,
      this.height / this.dpr
    );
    return true;
  }

  clear(): void {
    for (const page of this.pages.values()) page.width = page.height = 0;
    this.pages.clear();
    this.lastColor = undefined;
    this.nextEviction = 0;
  }
}
