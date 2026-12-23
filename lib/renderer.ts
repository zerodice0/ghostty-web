/**
 * Canvas Renderer for Terminal Display
 *
 * High-performance canvas-based renderer that draws the terminal using
 * Ghostty's WASM terminal emulator. Features:
 * - Font metrics measurement with DPI scaling
 * - Full color support (256-color palette + RGB)
 * - All text styles (bold, italic, underline, strikethrough, etc.)
 * - Multiple cursor styles (block, underline, bar)
 * - Dirty line optimization for 60 FPS
 */

import { CustomGlyphAtlas, drawCustomGlyph, isCustomGlyph } from './custom-glyphs';
import type { ITheme } from './interfaces';
import {
  type GraphicsPixels,
  type GraphicsPlacement,
  type GraphicsReader,
  copyGraphicsPixels,
} from './kitty-graphics';
import {
  FAINT_OPACITY,
  adjustTextContrast,
  normalizeContrastRatio,
  packRgb,
  parseCanvasRgb,
  rgbCss,
} from './render-colors';
import type { SelectionCoordinates, SelectionManager } from './selection-manager';
import {
  CellFlags,
  DEFAULT_KITTY_BITMAP_MEMORY_LIMIT,
  type GhosttyCell,
  type ILink,
  readScrollbackLineInto,
} from './types';

const EMOJI_PRESENTATION = /^(?:\p{Emoji_Presentation}|\p{Emoji}\uFE0F)/u;
const EMOJI_METRICS_CACHE_LIMIT = 512;
const BELOW_BACKGROUND_Z = -1073741824; // Kitty's extra background layer.

/**
 * Cheap pre-check for EMOJI_PRESENTATION. It only rejects blocks that hold
 * wide CJK text and never contain an emoji, so it can never hide a real emoji.
 */
export function mayBeEmojiPresentation(char: string): boolean {
  const c = char.codePointAt(0) ?? 0;
  return !(
    (c >= 0x3040 && c <= 0x3296) || // Kana, Bopomofo, Hangul jamo, enclosed CJK
    (c >= 0x3400 && c <= 0x4dbf) || // CJK extension A
    (c >= 0x4e00 && c <= 0x9fff) || // CJK unified ideographs
    (c >= 0xac00 && c <= 0xd7a3) || // Hangul syllables
    (c >= 0xf900 && c <= 0xfaff) || // CJK compatibility ideographs
    (c >= 0xff01 && c <= 0xff60) || // Fullwidth forms
    (c >= 0x20000 && c <= 0x3ffff) // CJK extensions B and later
  );
}

function rowSelectionUnchanged(
  previous: SelectionCoordinates | null,
  current: SelectionCoordinates | null,
  row: number
): boolean {
  const was = previous !== null && row >= previous.startRow && row <= previous.endRow;
  const will = current !== null && row >= current.startRow && row <= current.endRow;
  if (!was || !will) return was === will;
  return (
    (row === previous.startRow ? previous.startCol : 0) ===
      (row === current.startRow ? current.startCol : 0) &&
    (row === previous.endRow ? previous.endCol : Number.POSITIVE_INFINITY) ===
      (row === current.endRow ? current.endCol : Number.POSITIVE_INFINITY)
  );
}

function rowHyperlinkIds(line: readonly GhosttyCell[]): number[] | undefined {
  let ids: number[] | undefined;
  for (const cell of line) {
    const id = cell.hyperlink_id;
    if (id && !ids?.includes(id)) {
      ids ??= [];
      ids.push(id);
    }
  }
  return ids;
}

interface EmojiInk {
  left: number;
  right: number;
  ascent: number;
  descent: number;
}

// Interface for objects that can be rendered
export interface IRenderable {
  getLine(y: number): GhosttyCell[] | null;
  /** Borrow the current viewport after getCursor() syncs it; valid for this render call. */
  getViewport?(): readonly GhosttyCell[];
  getCursor(): { x: number; y: number; visible: boolean };
  getDimensions(): { cols: number; rows: number };
  isRowDirty(y: number): boolean;
  /** Returns true if a full redraw is needed (e.g., screen change) */
  needsFullRedraw?(): boolean;
  clearDirty(): void;
  graphics?: Pick<
    GraphicsReader,
    'prepare' | 'getPlacements' | 'getPixels' | 'getMaxDimension' | 'rememberBitmapFailure'
  > &
    Partial<
      Pick<
        GraphicsReader,
        'getStorageGeneration' | 'getImageGeneration' | 'setCellSize' | 'getNextFrameTime'
      >
    >;
  /**
   * Get the full grapheme string for a cell at (row, col).
   * For cells with grapheme_len > 0, this returns all codepoints combined.
   * For simple cells, returns the single character.
   */
  getGraphemeString?(row: number, col: number): string;
}

export interface IScrollbackProvider {
  getScrollbackLine(offset: number): GhosttyCell[] | null;
  getScrollbackLength(): number;
  [readScrollbackLineInto]?(offset: number, cells: GhosttyCell[]): GhosttyCell[] | null;
}

// ============================================================================
// Type Definitions
// ============================================================================

export interface RendererOptions {
  fontSize?: number; // Default: 15
  fontFamily?: string; // Default: 'monospace'
  lineHeight?: number; // Default: 1.2
  minimumContrastRatio?: number; // Default: 1 (disabled)
  cursorStyle?: 'block' | 'underline' | 'bar'; // Default: 'block'
  cursorBlink?: boolean; // Default: false
  theme?: ITheme;
  devicePixelRatio?: number; // Default: window.devicePixelRatio
  kittyBitmapMemoryLimit?: number; // Default: 64,000,000 bytes
}

interface GraphicBitmap {
  canvas: HTMLCanvasElement;
  id: number;
  bytes: number;
}

interface GraphicBitmapFrame {
  visible: ReadonlySet<bigint>;
  visibleBytes: number;
  deferred: Set<bigint>;
  evictionCandidates?: IterableIterator<[bigint, GraphicBitmap]>;
}

export interface FontMetrics {
  width: number; // Character cell width in CSS pixels
  height: number; // Character cell height in CSS pixels
  baseline: number; // Distance from top to text baseline
}

// ============================================================================
// Default Theme
// ============================================================================

export const DEFAULT_LINE_HEIGHT = 1.2;

function normalizeLineHeight(value = DEFAULT_LINE_HEIGHT): number {
  return Number.isFinite(value) && value >= 1 ? value : DEFAULT_LINE_HEIGHT;
}

export const DEFAULT_THEME: Required<ITheme> = {
  foreground: '#d4d4d4',
  background: '#1e1e1e',
  cursor: '#ffffff',
  cursorAccent: '#1e1e1e',
  // Selection colors: solid colors that replace cell bg/fg when selected
  // Using Ghostty's approach: selection bg = default fg, selection fg = default bg
  selectionBackground: '#d4d4d4',
  selectionForeground: '#1e1e1e',
  black: '#000000',
  red: '#cd3131',
  green: '#0dbc79',
  yellow: '#e5e510',
  blue: '#2472c8',
  magenta: '#bc3fbc',
  cyan: '#11a8cd',
  white: '#e5e5e5',
  brightBlack: '#666666',
  brightRed: '#f14c4c',
  brightGreen: '#23d18b',
  brightYellow: '#f5f543',
  brightBlue: '#3b8eea',
  brightMagenta: '#d670d6',
  brightCyan: '#29b8db',
  brightWhite: '#ffffff',
};

// ============================================================================
// CanvasRenderer Class
// ============================================================================

export class CanvasRenderer {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private fontSize: number;
  private fontFamily: string;
  private lineHeight: number;
  private minimumContrastRatio: number;
  private customGlyphAtlas?: CustomGlyphAtlas;
  private fonts: string[] = [];
  private fillStyle?: string;
  private activeFont?: string;
  private colorCache = new Map<number, string>();
  private contrastCache = new Map<number, string | undefined>();
  private themeBackground?: number;
  private selectionBackground?: number;
  private selectionForeground?: number;
  private cursorStyle: 'block' | 'underline' | 'bar';
  private cursorBlink: boolean;
  private theme: Required<ITheme>;
  private devicePixelRatio: number;
  private metrics: FontMetrics;
  private cellWidthPx = 0;
  private cellHeightPx = 0;

  // Cursor blinking state
  private cursorVisible: boolean = true;
  private cursorBlinkInterval?: number;
  private lastCursorPosition: { x: number; y: number } = { x: 0, y: 0 };
  private lastCursorDrawn = false;
  private cursorStyleChanged = false;
  private lastScrollbarOpacity = 0;
  private lastScrollbackLength = 0;
  private readonly scrollbarThumb?: HTMLDivElement;
  private needsRedraw = true;
  private graphicPlacements?: readonly GraphicsPlacement[];
  private previousGraphics?: IRenderable['graphics'];
  private lastBitmapStorageGeneration?: bigint;
  private readonly kittyBitmapMemoryLimit: number;
  private graphicBitmaps = new Map<bigint, GraphicBitmap>();
  private graphicBitmapFailures = new Set<bigint>();
  private graphicBitmapBytes = 0;
  private retryGraphicBitmaps = false;
  // Ink extents of emoji, keyed by font and text, so each is measured once.
  private emojiInkCache = new Map<string, EmojiInk>();
  private readonly fontLoadTarget?: EventTarget;
  private readonly onFontsLoaded = (): void => {
    this.emojiInkCache.clear();
    this.needsRedraw = true;
    this.requestRender();
  };
  private readonly onContextRestored = (): void => {
    // A restored context has default state and blank pixels, as may our offscreen canvases.
    this.customGlyphAtlas?.clear();
    this.clearGraphicBitmaps();
    this.resize(this.canvas.width / this.cellWidthPx, this.canvas.height / this.cellHeightPx);
  };

  /** Set by the frame scheduler; called after every change that needs another frame. */
  public onRenderRequest?: () => void;

  // Viewport tracking (for scrolling)
  private lastViewportY: number = 0;

  // Current buffer being rendered (for grapheme lookups)
  private currentBuffer: IRenderable | null = null;

  // Selection manager (for rendering selection)
  private selectionManager?: SelectionManager;
  // Cached selection coordinates for current render pass (viewport-relative)
  private currentSelectionCoords: SelectionCoordinates | null = null;
  private previousSelectionCoords: SelectionCoordinates | null = null;

  // Hyperlink ids of each viewport row, as of the last time it was read for drawing.
  private rowHyperlinks: (number[] | undefined)[] = [];
  private scrollbackCellRows: GhosttyCell[][] = [];

  // Link rendering state
  private hoveredHyperlinkId: number = 0;
  private previousHoveredHyperlinkId: number = 0;

  // Regex link hover tracking (for links without hyperlink_id)
  private hoveredLinkRange: { startX: number; startY: number; endX: number; endY: number } | null =
    null;
  private previousHoveredLinkRange: {
    startX: number;
    startY: number;
    endX: number;
    endY: number;
  } | null = null;

  constructor(
    canvas: HTMLCanvasElement,
    options: RendererOptions = {},
    private readonly scrollbarOverlay?: HTMLElement
  ) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d', { alpha: true });
    if (!ctx) {
      throw new Error('Failed to get 2D rendering context');
    }
    this.ctx = ctx;
    if (scrollbarOverlay) {
      scrollbarOverlay.setAttribute('aria-hidden', 'true');
      Object.assign(scrollbarOverlay.style, {
        position: 'absolute',
        bottom: '0',
        right: '0',
        width: '14px',
        maxWidth: '100%',
        pointerEvents: 'none',
        display: 'none',
      });
      this.scrollbarThumb = canvas.ownerDocument.createElement('div');
      Object.assign(this.scrollbarThumb.style, {
        position: 'absolute',
        width: '8px',
        right: '4px',
      });
      scrollbarOverlay.append(this.scrollbarThumb);
    }

    // Apply options
    this.fontSize = options.fontSize ?? 15;
    this.fontFamily = options.fontFamily ?? 'monospace';
    this.lineHeight = normalizeLineHeight(options.lineHeight);
    this.minimumContrastRatio = normalizeContrastRatio(options.minimumContrastRatio ?? 1);
    this.cursorStyle = options.cursorStyle ?? 'block';
    this.cursorBlink = options.cursorBlink ?? false;
    this.theme = { ...DEFAULT_THEME, ...options.theme };
    this.updateThemeColors();
    const dpr = options.devicePixelRatio ?? window.devicePixelRatio;
    this.devicePixelRatio = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
    this.kittyBitmapMemoryLimit =
      options.kittyBitmapMemoryLimit ?? DEFAULT_KITTY_BITMAP_MEMORY_LIMIT;
    if (!Number.isSafeInteger(this.kittyBitmapMemoryLimit) || this.kittyBitmapMemoryLimit < 0) {
      throw new RangeError('Kitty bitmap memory limit must be a non-negative safe integer');
    }

    // Measure font metrics
    this.metrics = this.measureFont();
    this.updateFonts();

    // A newly loaded face changes how emoji measure, so drop the cached extents.
    const fonts = (canvas.ownerDocument as Document & { fonts?: EventTarget }).fonts;
    if (typeof fonts?.addEventListener === 'function') {
      this.fontLoadTarget = fonts;
      fonts.addEventListener('loadingdone', this.onFontsLoaded);
    }
    canvas.addEventListener('contextrestored', this.onContextRestored);

    // Setup cursor blinking if enabled
    if (this.cursorBlink) {
      this.startCursorBlink();
    }
  }

  // ==========================================================================
  // Font Metrics Measurement
  // ==========================================================================

  private measureFont(): FontMetrics {
    // Use an offscreen canvas for measurement
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d')!;

    // Set font (use actual pixel size for accurate measurement)
    ctx.font = `${this.fontSize}px ${this.fontFamily}`;

    // Measure width using 'M' (typically widest character)
    const metrics = ctx.measureText('M');
    const ascent = metrics.actualBoundingBoxAscent || this.fontSize * 0.8;
    const descent = metrics.actualBoundingBoxDescent || this.fontSize * 0.2;
    const naturalHeight = Math.ceil(ascent + descent) + 2;
    const dpr = this.devicePixelRatio;

    // Round once, in the backing store. Fit, selection, mouse and cursor use the
    // same grid in CSS pixels; Kitty uses the integer backing-store cell size.
    this.cellWidthPx = Math.max(1, Math.ceil(metrics.width * dpr));
    this.cellHeightPx = Math.max(1, Math.round(naturalHeight * this.lineHeight * dpr));
    const height = this.cellHeightPx / dpr;
    const baseline = Math.ceil(ascent) + 1 + (height - naturalHeight) / 2;
    return { width: this.cellWidthPx / dpr, height, baseline: Math.round(baseline * dpr) / dpr };
  }

  /**
   * Remeasure font metrics (call after font loads or changes)
   */
  public remeasureFont(): void {
    this.metrics = this.measureFont();
    this.customGlyphAtlas?.clear();
    this.customGlyphAtlas = undefined;
    this.emojiInkCache.clear();
    this.needsRedraw = true;
    this.requestRender();
  }

  private updateFonts(): void {
    const base = `${this.fontSize}px ${this.fontFamily}`;
    this.fonts = [base, `bold ${base}`, `italic ${base}`, `italic bold ${base}`];
    this.emojiInkCache.clear();
  }

  private setFillStyle(style: string): void {
    if (style !== this.fillStyle) {
      this.ctx.fillStyle = style;
      this.fillStyle = style;
    }
  }

  private cssColor(rgb: number): string {
    let style = this.colorCache.get(rgb);
    if (style === undefined) {
      style = rgbCss(rgb);
      if (this.colorCache.size >= 2048) this.colorCache.clear();
      this.colorCache.set(rgb, style);
    }
    return style;
  }

  // ==========================================================================
  // Color Conversion
  // ==========================================================================

  private updateThemeColors(): void {
    const previous = this.ctx.fillStyle;
    const normalize = (style: string) => {
      this.ctx.fillStyle = 'transparent';
      this.ctx.fillStyle = style;
      return typeof this.ctx.fillStyle === 'string'
        ? parseCanvasRgb(this.ctx.fillStyle)
        : undefined;
    };
    this.themeBackground = normalize(this.theme.background);
    this.selectionBackground = normalize(this.theme.selectionBackground);
    this.selectionForeground = normalize(this.theme.selectionForeground);
    this.ctx.fillStyle = previous;
    this.fillStyle = undefined;
  }

  private cellBackground(cell: GhosttyCell): number | undefined {
    if (cell.flags & CellFlags.INVERSE) return packRgb(cell.fg_r, cell.fg_g, cell.fg_b);
    const bg = packRgb(cell.bg_r, cell.bg_g, cell.bg_b);
    // Default black in WASM is a placeholder for the canvas theme; explicit black is not.
    return bg || cell.explicit_bg ? bg : undefined;
  }

  private contrastColor(fg: number, bg: number, faint: boolean): string | undefined {
    const key = (bg * 0x1000000 + fg) * 2 + Number(faint);
    if (!this.contrastCache.has(key)) {
      const adjusted = adjustTextContrast(fg, bg, this.minimumContrastRatio, faint);
      if (this.contrastCache.size >= 4096) this.contrastCache.clear();
      this.contrastCache.set(key, adjusted === undefined ? undefined : rgbCss(adjusted));
    }
    return this.contrastCache.get(key);
  }

  // ==========================================================================
  // Canvas Sizing
  // ==========================================================================

  /**
   * Resize canvas to fit terminal dimensions
   */
  public resize(cols: number, rows: number, graphics?: IRenderable['graphics']): void {
    const pixelWidth = cols * this.cellWidthPx;
    const pixelHeight = rows * this.cellHeightPx;
    const cssWidth = pixelWidth / this.devicePixelRatio;
    const cssHeight = pixelHeight / this.devicePixelRatio;

    // Set CSS size (what user sees)
    this.canvas.style.width = `${cssWidth}px`;
    this.canvas.style.height = `${cssHeight}px`;
    const overlay = this.scrollbarOverlay;
    if (overlay?.parentElement) overlay.parentElement.style.width = `${cssWidth}px`;
    if (overlay) overlay.style.height = `${cssHeight}px`;

    // Set actual canvas size (scaled for DPI)
    this.canvas.width = pixelWidth;
    this.canvas.height = pixelHeight;

    // Scale context to match DPI (setting canvas.width/height resets the context)
    this.ctx.scale(this.devicePixelRatio, this.devicePixelRatio);
    this.needsRedraw = true;
    this.fillStyle = this.activeFont = undefined;
    // External graphics sources may only implement the per-frame prepare hook.
    graphics?.setCellSize?.(this.cellWidthPx, this.cellHeightPx);

    // Set text rendering properties for crisp text
    this.ctx.textBaseline = 'alphabetic';
    this.ctx.textAlign = 'left';

    // Fill background after resize
    this.setFillStyle(this.theme.background);
    this.ctx.fillRect(0, 0, cssWidth, cssHeight);
    this.requestRender();
  }

  // ==========================================================================
  // Main Rendering
  // ==========================================================================

  /**
   * Render the terminal buffer to canvas
   */
  public render(
    buffer: IRenderable,
    forceAll: boolean = false,
    viewportY: number = 0,
    scrollbackProvider?: IScrollbackProvider,
    scrollbarOpacity: number = 1
  ): void {
    // A caller other than the frame scheduler may draw another view over its own.
    this.requestRender();
    // Store buffer reference for grapheme lookups in renderCell
    this.currentBuffer = buffer;

    buffer.graphics?.prepare(this.cellWidthPx, this.cellHeightPx);
    // getCursor() refreshes the native render state, including image placements.
    const cursor = buffer.getCursor();
    const dims = buffer.getDimensions();
    const scrollbackLength = scrollbackProvider ? scrollbackProvider.getScrollbackLength() : 0;
    const historyRows = Math.min(scrollbackLength, Math.floor(viewportY));
    if (this.scrollbackCellRows.length > dims.rows) this.scrollbackCellRows.length = dims.rows;
    let viewport: readonly GhosttyCell[] | undefined;
    const readLine = (y: number): GhosttyCell[] | null => {
      if (y < historyRows && scrollbackProvider) {
        const offset = scrollbackLength - historyRows + y;
        if (scrollbackProvider[readScrollbackLineInto]) {
          // Graphics compositing can retain several rows until all layers are drawn.
          this.scrollbackCellRows[y] ??= [];
          return scrollbackProvider[readScrollbackLineInto](offset, this.scrollbackCellRows[y]);
        }
        return scrollbackProvider.getScrollbackLine(offset);
      }
      const row = y - historyRows;
      if (!buffer.getViewport) return buffer.getLine(row);
      // Borrow pooled cells once instead of copying each row.
      viewport ??= buffer.getViewport();
      const start = row * dims.cols;
      return viewport.slice(start, start + dims.cols);
    };
    const getLine = (y: number): GhosttyCell[] | null => {
      if (y < 0 || y >= dims.rows) return null;
      const line = readLine(y);
      this.rowHyperlinks[y] = line ? rowHyperlinkIds(line) : undefined;
      return line;
    };
    const images = buffer.graphics?.getPlacements(historyRows);
    const hasImages = Boolean(images?.length);
    if (this.previousGraphics !== buffer.graphics) {
      this.clearGraphicBitmaps();
      this.previousGraphics = buffer.graphics;
    }
    const opacity = scrollbackLength > 0 ? scrollbarOpacity : 0;
    const scrollbackChanged = scrollbackLength !== this.lastScrollbackLength;
    const scrollbarChanged =
      opacity !== this.lastScrollbarOpacity || (opacity > 0 && scrollbackChanged);
    if ((hasImages && this.retryGraphicBitmaps) || (!this.scrollbarOverlay && scrollbarChanged)) {
      forceAll = true;
    }
    this.retryGraphicBitmaps = false;
    this.lastScrollbarOpacity = opacity;
    this.lastScrollbackLength = scrollbackLength;
    const removedImages = !hasImages && Boolean(this.graphicPlacements?.length);
    if (images !== this.graphicPlacements) {
      if (hasImages || this.graphicPlacements?.length) forceAll = true;
      this.graphicPlacements = images;
      this.pruneGraphicBitmapFailures(images);
    }
    if (buffer.graphics && this.graphicBitmapBytes) this.pruneStaleGraphicBitmaps(buffer.graphics);

    // Check if buffer needs full redraw (e.g., screen change between normal/alternate)
    if (buffer.needsFullRedraw?.()) {
      forceAll = true;
    }

    // Resize canvas if dimensions changed
    const needsResize =
      this.canvas.width !== dims.cols * this.cellWidthPx ||
      this.canvas.height !== dims.rows * this.cellHeightPx;

    if (needsResize) {
      this.resize(dims.cols, dims.rows, buffer.graphics);
      forceAll = true; // Force full render after resize
    }

    // Force re-render when viewport changes (scrolling)
    if (viewportY !== this.lastViewportY) {
      forceAll = true;
      this.lastViewportY = viewportY;
    }

    forceAll ||= this.needsRedraw;
    this.needsRedraw = false;
    // Invalidate both the old and new cursor rows on changes, not on idle frames.
    const cursorMoved =
      cursor.x !== this.lastCursorPosition.x || cursor.y !== this.lastCursorPosition.y;
    const drawCursor = viewportY === 0 && cursor.visible && this.cursorVisible;
    const cursorChanged =
      cursorMoved || drawCursor !== this.lastCursorDrawn || this.cursorStyleChanged;
    this.cursorStyleChanged = false;

    // Check if we need to redraw selection-related lines
    const hasSelection = this.selectionManager && this.selectionManager.hasSelection();
    const selectionRows = new Set<number>();

    // Cache selection coordinates for use during cell rendering
    // This is used by isInSelection() to determine if a cell needs selection colors
    this.currentSelectionCoords = hasSelection ? this.selectionManager!.getSelectionCoords() : null;

    // Repaint only the rows whose highlighted columns differ from the last render.
    const previousSelection = this.previousSelectionCoords;
    this.previousSelectionCoords = this.currentSelectionCoords;
    if (previousSelection || this.currentSelectionCoords) {
      for (let row = 0; row < dims.rows; row++) {
        if (!rowSelectionUnchanged(previousSelection, this.currentSelectionCoords, row)) {
          selectionRows.add(row);
        }
      }
    }
    // The comparison above covers the rows the manager tracks; just reset them.
    if (this.selectionManager?.getDirtySelectionRows().size) {
      this.selectionManager.clearDirtySelectionRows();
    }

    // Track rows with hyperlinks that need redraw when hover changes
    const hyperlinkRows = new Set<number>();
    const linkRangeChanged = this.hoveredLinkRange !== this.previousHoveredLinkRange;

    if (this.hoveredHyperlinkId !== this.previousHoveredHyperlinkId) {
      // Rows that changed since they were read are dirty and repaint anyway.
      const { hoveredHyperlinkId, previousHoveredHyperlinkId } = this;
      for (let y = 0; y < dims.rows; y++) {
        const ids = this.rowHyperlinks[y];
        if (ids?.some((id) => id === hoveredHyperlinkId || id === previousHoveredHyperlinkId)) {
          hyperlinkRows.add(y);
        }
      }
      // Update previous state
      this.previousHoveredHyperlinkId = hoveredHyperlinkId;
    }

    // Track rows affected by link range changes (for regex URLs)
    if (linkRangeChanged) {
      // Add rows from old range
      if (this.previousHoveredLinkRange) {
        for (
          let y = this.previousHoveredLinkRange.startY;
          y <= this.previousHoveredLinkRange.endY;
          y++
        ) {
          hyperlinkRows.add(y);
        }
      }
      // Add rows from new range
      if (this.hoveredLinkRange) {
        for (let y = this.hoveredLinkRange.startY; y <= this.hoveredLinkRange.endY; y++) {
          hyperlinkRows.add(y);
        }
      }
      this.previousHoveredLinkRange = this.hoveredLinkRange;
    }

    // Native dirtiness while scrolled can rotate a full history buffer even
    // when its length is unchanged. Repaint that view, but not during idle fades.
    if (viewportY > 0 && !forceAll) {
      forceAll = scrollbackChanged;
      for (let y = 0; y < dims.rows && !forceAll; y++) forceAll = buffer.isRowDirty(y);
    }

    // Include adjacent rows to handle glyph overflow.
    const rowsToRender = new Set<number>();
    for (let y = 0; y < dims.rows; y++) {
      const needsRender =
        forceAll ||
        (viewportY === 0 && buffer.isRowDirty(y)) ||
        selectionRows.has(y) ||
        hyperlinkRows.has(y) ||
        (cursorChanged &&
          ((drawCursor && y === cursor.y) ||
            (this.lastCursorDrawn && y === this.lastCursorPosition.y)));

      if (needsRender) {
        rowsToRender.add(y);
        // Include adjacent rows to handle glyph overflow
        if (y > 0) rowsToRender.add(y - 1);
        if (y < dims.rows - 1) rowsToRender.add(y + 1);
      }
    }

    if (removedImages) {
      this.ctx.clearRect(0, 0, dims.cols * this.metrics.width, dims.rows * this.metrics.height);
    }
    if (images?.length && buffer.graphics) {
      if (rowsToRender.size) {
        this.renderRowsWithGraphics(images, buffer.graphics, rowsToRender, dims, getLine);
      }
    } else {
      for (let y = 0; y < dims.rows; y++) {
        if (!rowsToRender.has(y)) continue;
        const line = getLine(y);
        if (line) this.renderLine(line, y, dims.cols);
      }
    }

    // Selection highlighting is now integrated into renderCellBackground/renderCellText
    // No separate overlay pass needed - this fixes z-order issues with complex glyphs

    // Link underlines are drawn during cell rendering (see renderCell)

    // Render cursor (only if we're at the bottom, not scrolled)
    if (drawCursor && rowsToRender.has(cursor.y)) {
      this.renderCursor(cursor.x, cursor.y, getLine);
    }
    this.lastCursorDrawn = drawCursor;

    if (this.scrollbarOverlay) {
      if (scrollbarChanged || forceAll)
        this.updateScrollbar(viewportY, scrollbackLength, dims.rows, opacity);
    } else if (opacity > 0 && rowsToRender.size) {
      this.renderScrollbar(viewportY, scrollbackLength, dims.rows, opacity);
    }

    // Update last cursor position
    this.lastCursorPosition = { x: cursor.x, y: cursor.y };

    // ALWAYS clear dirty flags after rendering, regardless of forceAll.
    // This is critical - if we don't clear after a full redraw, the dirty
    // state persists and the next frame might not detect new changes properly.
    buffer.clearDirty();
  }

  /**
   * Repaint only the runs of dirty rows when images are on screen. Each run is
   * clipped, cleared and recomposited in layer order with just the images that
   * overlap it, so translucent pixels are never blended twice. Rows next to a
   * run contribute their text so glyphs overhanging into it survive the clear.
   */
  private renderRowsWithGraphics(
    placements: readonly GraphicsPlacement[],
    graphics: NonNullable<IRenderable['graphics']>,
    rowsToRender: ReadonlySet<number>,
    dims: { cols: number; rows: number },
    getLine: (y: number) => GhosttyCell[] | null
  ): void {
    const visibleImages = placements.filter((p) => this.isGraphicVisible(p, dims));
    const visible = new Set(visibleImages.map((p) => p.generation));
    const frame: GraphicBitmapFrame = { visible, visibleBytes: 0, deferred: new Set() };
    for (const generation of visible) {
      frame.visibleBytes += this.graphicBitmaps.get(generation)?.bytes ?? 0;
    }
    const drawn = new Set<bigint>();
    for (let y = 0; y < dims.rows; ) {
      if (!rowsToRender.has(y)) {
        y++;
        continue;
      }
      const first = y;
      while (y < dims.rows && rowsToRender.has(y)) y++;
      this.renderGraphicsRun(first, y - 1, visibleImages, graphics, frame, drawn, dims, getLine);
    }
    // Keep the cache's recency order for visible images that needed no repaint.
    for (const p of visibleImages) {
      if (drawn.has(p.generation)) continue;
      const bitmap = this.graphicBitmaps.get(p.generation);
      if (!bitmap) continue;
      this.graphicBitmaps.delete(p.generation);
      this.graphicBitmaps.set(p.generation, bitmap);
    }
  }

  private renderGraphicsRun(
    first: number,
    last: number,
    visibleImages: readonly GraphicsPlacement[],
    graphics: NonNullable<IRenderable['graphics']>,
    frame: GraphicBitmapFrame,
    drawn: Set<bigint>,
    dims: { cols: number; rows: number },
    getLine: (y: number) => GhosttyCell[] | null
  ): void {
    const ctx = this.ctx;
    const whole = first === 0 && last === dims.rows - 1;
    // Run edges are whole device pixels, so the clip has no antialiased seam.
    const top = (first * this.cellHeightPx) / this.devicePixelRatio;
    const height = ((last - first + 1) * this.cellHeightPx) / this.devicePixelRatio;
    const width = dims.cols * this.metrics.width;
    const topPx = first * this.cellHeightPx;
    const bottomPx = (last + 1) * this.cellHeightPx;
    const images = visibleImages.filter((p) => {
      const imageTop = p.row * this.cellHeightPx + p.offsetY;
      return imageTop < bottomPx && imageTop + p.height > topPx;
    });
    for (const p of images) drawn.add(p.generation);
    const textFirst = Math.max(0, first - 1);
    const textLast = Math.min(dims.rows - 1, last + 1);
    const lines: (GhosttyCell[] | null)[] = [];
    for (let y = textFirst; y <= textLast; y++) lines.push(getLine(y));

    if (!whole) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, top, width, height);
      ctx.clip();
    }
    try {
      ctx.clearRect(0, top, width, height);
      for (let y = first; y <= last; y++) this.clearLine(y, dims.cols);
      this.drawGraphics(images, graphics, frame, (z) => z < BELOW_BACKGROUND_Z);
      for (let y = first; y <= last; y++) {
        const line = lines[y - textFirst];
        if (line) this.renderLineBackgrounds(line, y);
      }
      this.drawGraphics(images, graphics, frame, (z) => z >= BELOW_BACKGROUND_Z && z < 0);
      for (let y = textFirst; y <= textLast; y++) {
        const line = lines[y - textFirst];
        if (line) this.renderLineText(line, y);
      }
      this.drawGraphics(images, graphics, frame, (z) => z >= 0);
    } finally {
      if (!whole) {
        ctx.restore();
        this.fillStyle = this.activeFont = undefined;
      }
    }
  }

  private releaseGraphicBitmap(generation: bigint, bitmap: GraphicBitmap): void {
    bitmap.canvas.width = bitmap.canvas.height = 0;
    this.graphicBitmapBytes -= bitmap.bytes;
    this.graphicBitmaps.delete(generation);
  }

  private clearGraphicBitmaps(): void {
    for (const [generation, bitmap] of this.graphicBitmaps) {
      this.releaseGraphicBitmap(generation, bitmap);
    }
    this.graphicBitmapFailures.clear();
    this.lastBitmapStorageGeneration = undefined;
  }

  private pruneGraphicBitmapFailures(placements?: readonly GraphicsPlacement[]): void {
    if (!this.graphicBitmapFailures.size) return;
    const active = new Set(placements?.map((p) => p.generation));
    for (const generation of this.graphicBitmapFailures) {
      if (!active.has(generation)) this.graphicBitmapFailures.delete(generation);
    }
  }

  private pruneStaleGraphicBitmaps(graphics: NonNullable<IRenderable['graphics']>): void {
    const generation = graphics.getStorageGeneration?.();
    if (generation === undefined || generation === this.lastBitmapStorageGeneration) return;
    this.lastBitmapStorageGeneration = generation;
    // A placement can leave the viewport while its pixels are still stored.
    // Release only generations that are gone from the active screen's storage.
    if (!graphics.getImageGeneration) return;
    for (const [cachedGeneration, bitmap] of this.graphicBitmaps) {
      if (graphics.getImageGeneration(bitmap.id) !== cachedGeneration) {
        this.releaseGraphicBitmap(cachedGeneration, bitmap);
      }
    }
  }

  private isGraphicVisible(p: GraphicsPlacement, dims: { cols: number; rows: number }): boolean {
    if (!p.width || !p.height || !p.sourceWidth || !p.sourceHeight) return false;
    if (!this.cellWidthPx || !this.cellHeightPx) return false;
    const x = p.col * this.cellWidthPx + p.offsetX;
    const y = p.row * this.cellHeightPx + p.offsetY;
    return (
      x < dims.cols * this.cellWidthPx &&
      y < dims.rows * this.cellHeightPx &&
      x + p.width > 0 &&
      y + p.height > 0
    );
  }

  private makeGraphicBitmapRoom(bytes: number, frame: GraphicBitmapFrame): boolean {
    // Pin every visible bitmap, including those in layers not yet drawn.
    if (bytes > this.kittyBitmapMemoryLimit - frame.visibleBytes) return false;
    const target = this.kittyBitmapMemoryLimit - bytes;
    while (this.graphicBitmapBytes > target) {
      // Successful draws move their entries to the end of the map (MRU).
      // Reuse the iterator so every offscreen entry is considered only once per frame.
      frame.evictionCandidates ??= this.graphicBitmaps.entries();
      const next = frame.evictionCandidates.next();
      if (next.done) return false;
      const [generation, bitmap] = next.value;
      if (!frame.visible.has(generation)) this.releaseGraphicBitmap(generation, bitmap);
    }
    return true;
  }

  private drawGraphics(
    placements: readonly GraphicsPlacement[],
    graphics: NonNullable<IRenderable['graphics']>,
    frame: GraphicBitmapFrame,
    inLayer: (z: number) => boolean
  ): void {
    if (!placements.length) return;
    // Map the rounded device-pixel cell back onto the CSS-pixel text grid.
    const scaleX = this.metrics.width / this.cellWidthPx;
    const scaleY = this.metrics.height / this.cellHeightPx;
    for (const p of placements) {
      if (!inLayer(p.z) || frame.deferred.has(p.generation)) continue;
      if (this.graphicBitmapFailures.has(p.generation)) continue;
      let bitmap = this.graphicBitmaps.get(p.generation);
      try {
        if (bitmap === undefined) {
          const maxDimension = graphics.getMaxDimension();
          const image = graphics.getPixels(p.id, p.generation);
          if (image && image.width <= maxDimension && image.height <= maxDimension) {
            // Budget both the RGBA upload ImageData and the backing canvas, even
            // though only the canvas is kept after upload.
            const bytes = image.width * image.height * 8;
            if (Number.isSafeInteger(bytes) && bytes > 0 && bytes <= this.kittyBitmapMemoryLimit) {
              if (!this.makeGraphicBitmapRoom(bytes, frame)) {
                frame.deferred.add(p.generation);
                continue;
              }
              const canvas = this.createGraphicBitmap(image);
              if (canvas) {
                bitmap = { canvas, bytes, id: p.id };
                this.graphicBitmaps.set(p.generation, bitmap);
                this.graphicBitmapBytes += bytes;
                frame.visibleBytes += bytes;
              }
            }
          }
        }
        if (bitmap) {
          this.ctx.drawImage(
            bitmap.canvas,
            p.sourceX,
            p.sourceY,
            p.sourceWidth,
            p.sourceHeight,
            p.col * this.metrics.width + p.offsetX * scaleX,
            p.row * this.metrics.height + p.offsetY * scaleY,
            p.width * scaleX,
            p.height * scaleY
          );
          this.graphicBitmaps.delete(p.generation);
          this.graphicBitmaps.set(p.generation, bitmap);
          continue;
        }
      } catch {
        // A rejected allocation or unusable canvas must not stop text rendering.
        if (bitmap) {
          this.releaseGraphicBitmap(p.generation, bitmap);
          frame.visibleBytes -= bitmap.bytes;
          if (frame.deferred.size) {
            frame.deferred.clear();
            this.retryGraphicBitmaps = true;
          }
        }
      }
      this.graphicBitmapFailures.add(p.generation);
      graphics.rememberBitmapFailure(p.id, p.generation);
    }
  }

  private createGraphicBitmap(image: GraphicsPixels): HTMLCanvasElement | undefined {
    const canvas = this.canvas.ownerDocument.createElement('canvas');
    try {
      canvas.width = image.width;
      canvas.height = image.height;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        const pixels = ctx.createImageData(image.width, image.height);
        if (copyGraphicsPixels(image, pixels.data)) {
          ctx.putImageData(pixels, 0, 0);
          return canvas;
        }
      }
    } catch (error) {
      canvas.width = canvas.height = 0;
      throw error;
    }
    canvas.width = canvas.height = 0;
  }

  /**
   * Render a single line using two-pass approach:
   * 1. First pass: Draw all cell backgrounds
   * 2. Second pass: Draw all cell text and decorations
   *
   * This two-pass approach is necessary for proper rendering of complex scripts
   * like Devanagari where diacritics (like vowel sign ि) can extend LEFT of the
   * base character into the previous cell's visual area. If we draw backgrounds
   * and text in a single pass (cell by cell), the background of cell N would
   * cover any left-extending portions of graphemes from cell N-1.
   */
  private renderLine(line: GhosttyCell[], y: number, cols: number): void {
    this.clearLine(y, cols);
    this.renderLineBackgrounds(line, y);
    this.renderLineText(line, y);
  }

  private clearLine(y: number, cols: number): void {
    const lineY = y * this.metrics.height;
    const lineWidth = cols * this.metrics.width;

    // Clear line background then fill with theme color.
    // We clear just the cell area - glyph overflow is handled by also
    // redrawing adjacent rows (see render() method).
    // clearRect is needed because fillRect composites rather than replaces,
    // so transparent/translucent backgrounds wouldn't clear previous content.
    this.ctx.clearRect(0, lineY, lineWidth, this.metrics.height);
    this.setFillStyle(this.theme.background);
    this.ctx.fillRect(0, lineY, lineWidth, this.metrics.height);
  }

  private renderLineBackgrounds(line: GhosttyCell[], y: number): void {
    // Batch consecutive backgrounds of the same color. Preserve their order
    // and keep them behind all text, including glyphs that overhang a cell.
    const width = this.metrics.width;
    const height = this.metrics.height;
    const top = y * height;
    let style: string | undefined;
    let start = 0;
    let end = 0;
    for (let x = 0; x < line.length; x++) {
      const cell = line[x];
      if (cell.width === 0) continue;
      const background = this.cellBackground(cell);
      const next = this.isInSelection(x, y)
        ? this.theme.selectionBackground
        : background === undefined
          ? undefined
          : this.cssColor(background);
      if (next !== style || x !== end) {
        if (style !== undefined) {
          this.setFillStyle(style);
          this.ctx.fillRect(start * width, top, (end - start) * width, height);
        }
        start = x;
        style = next;
      }
      end = x + cell.width;
    }
    if (style !== undefined) {
      this.setFillStyle(style);
      this.ctx.fillRect(start * width, top, (end - start) * width, height);
    }
  }

  private renderLineText(line: GhosttyCell[], y: number): void {
    // PASS 2: Draw all cell text and decorations
    // Now text can safely extend beyond cell boundaries (for complex scripts)
    for (let x = 0; x < line.length; x++) {
      const cell = line[x];
      if (cell.width === 0) continue; // Skip spacer cells for wide characters
      this.renderCellText(cell, x, y);
    }
  }

  /**
   * Render a cell's text and decorations (Pass 2 of two-pass rendering)
   * Selection foreground color is applied here to match the selection background.
   */
  private renderCellText(cell: GhosttyCell, x: number, y: number, colorOverride?: string): void {
    const cellX = x * this.metrics.width;
    const cellY = y * this.metrics.height;
    const cellWidth = this.metrics.width * cell.width;

    // Kitty's virtual placement marker is drawn via its image, not as a glyph.
    if (cell.codepoint === 0x10eeee) return;

    // Skip rendering if invisible
    if (cell.flags & CellFlags.INVISIBLE) {
      return;
    }

    const hasInk = cell.codepoint > 32 || cell.grapheme_len > 0;
    const decorated = cell.flags & (CellFlags.UNDERLINE | CellFlags.STRIKETHROUGH);
    if (!hasInk && !decorated && !cell.hyperlink_id && !this.hoveredLinkRange) return;

    const selected = this.isInSelection(x, y);
    const faint = !colorOverride && Boolean(cell.flags & CellFlags.FAINT);
    const custom = isCustomGlyph(cell.codepoint);
    let adjusted: string | undefined;
    if (hasInk || decorated) {
      let foreground: number | undefined;
      if (selected) {
        foreground = this.selectionForeground;
      } else if (cell.flags & CellFlags.INVERSE) {
        const bg = packRgb(cell.bg_r, cell.bg_g, cell.bg_b);
        foreground = bg || cell.explicit_bg ? bg : (this.themeBackground ?? bg);
      } else {
        foreground = packRgb(cell.fg_r, cell.fg_g, cell.fg_b);
      }
      if (!colorOverride && !custom && this.minimumContrastRatio > 1 && foreground !== undefined) {
        const background = selected
          ? this.selectionBackground
          : (this.cellBackground(cell) ?? this.themeBackground);
        if (background !== undefined) adjusted = this.contrastColor(foreground, background, faint);
      }
      this.setFillStyle(
        colorOverride ??
          adjusted ??
          (selected ? this.theme.selectionForeground : this.cssColor(foreground ?? 0))
      );
    }

    // An adjusted faint color already includes the intended opacity against the cell background.
    const previousAlpha = faint && adjusted === undefined ? this.ctx.globalAlpha : undefined;
    if (previousAlpha !== undefined) this.ctx.globalAlpha = previousAlpha * FAINT_OPACITY;

    if (custom) {
      const xPx = x * this.cellWidthPx;
      const yPx = y * this.cellHeightPx;
      const color = this.fillStyle;
      this.customGlyphAtlas ??= new CustomGlyphAtlas(
        this.cellWidthPx,
        this.cellHeightPx,
        this.devicePixelRatio
      );
      if (
        cell.width !== 1 ||
        !color ||
        !this.customGlyphAtlas.draw(this.ctx, cell.codepoint, xPx, yPx, color)
      ) {
        drawCustomGlyph(
          this.ctx,
          cell.codepoint,
          xPx,
          yPx,
          cell.width * this.cellWidthPx,
          this.cellHeightPx,
          this.devicePixelRatio
        );
      }
    } else if (hasInk) {
      const font =
        this.fonts[
          Number(Boolean(cell.flags & CellFlags.BOLD)) +
            2 * Number(Boolean(cell.flags & CellFlags.ITALIC))
        ];
      if (font !== this.activeFont) {
        this.ctx.font = font;
        this.activeFont = font;
      }
      const char =
        cell.grapheme_len > 0 && this.currentBuffer?.getGraphemeString
          ? this.currentBuffer.getGraphemeString(y, x)
          : String.fromCodePoint(cell.codepoint || 32);
      const baselineY = cellY + this.metrics.baseline;
      if (cell.width === 2 && mayBeEmojiPresentation(char) && EMOJI_PRESENTATION.test(char)) {
        this.drawEmojiInCell(char, cellX, baselineY, cellWidth);
      } else {
        this.ctx.fillText(char, cellX, baselineY);
      }
    }

    // Draw underline
    if (cell.flags & CellFlags.UNDERLINE) {
      const underlineY = cellY + this.metrics.baseline + 2;
      this.ctx.strokeStyle = this.ctx.fillStyle;
      this.ctx.lineWidth = 1;
      this.ctx.beginPath();
      this.ctx.moveTo(cellX, underlineY);
      this.ctx.lineTo(cellX + cellWidth, underlineY);
      this.ctx.stroke();
    }

    // Draw strikethrough
    if (cell.flags & CellFlags.STRIKETHROUGH) {
      const strikeY = cellY + this.metrics.height / 2;
      this.ctx.strokeStyle = this.ctx.fillStyle;
      this.ctx.lineWidth = 1;
      this.ctx.beginPath();
      this.ctx.moveTo(cellX, strikeY);
      this.ctx.lineTo(cellX + cellWidth, strikeY);
      this.ctx.stroke();
    }

    if (previousAlpha !== undefined) this.ctx.globalAlpha = previousAlpha;

    // Draw hyperlink underline (for OSC8 hyperlinks)
    if (cell.hyperlink_id > 0) {
      const isHovered = cell.hyperlink_id === this.hoveredHyperlinkId;

      // Only show underline when hovered (cleaner look)
      if (isHovered) {
        const underlineY = cellY + this.metrics.baseline + 2;
        this.ctx.strokeStyle = '#4A90E2'; // Blue underline on hover
        this.ctx.lineWidth = 1;
        this.ctx.beginPath();
        this.ctx.moveTo(cellX, underlineY);
        this.ctx.lineTo(cellX + cellWidth, underlineY);
        this.ctx.stroke();
      }
    }

    // Draw regex link underline (for plain text URLs)
    if (this.hoveredLinkRange) {
      const range = this.hoveredLinkRange;
      // Check if this cell is within the hovered link range
      const isInRange =
        (y === range.startY && x >= range.startX && (y < range.endY || x <= range.endX)) ||
        (y > range.startY && y < range.endY) ||
        (y === range.endY && x <= range.endX && (y > range.startY || x >= range.startX));

      if (isInRange) {
        const underlineY = cellY + this.metrics.baseline + 2;
        this.ctx.strokeStyle = '#4A90E2'; // Blue underline on hover
        this.ctx.lineWidth = 1;
        this.ctx.beginPath();
        this.ctx.moveTo(cellX, underlineY);
        this.ctx.lineTo(cellX + cellWidth, underlineY);
        this.ctx.stroke();
      }
    }
  }

  private drawEmojiInCell(text: string, x: number, baselineY: number, width: number): void {
    const ctx = this.ctx;
    const key = `${this.activeFont ?? ctx.font}\n${text}`;
    let ink = this.emojiInkCache.get(key);
    if (!ink) {
      const m = ctx.measureText(text);
      ink = {
        left: m.actualBoundingBoxLeft,
        right: m.actualBoundingBoxRight,
        ascent: m.actualBoundingBoxAscent,
        descent: m.actualBoundingBoxDescent,
      };
      if (this.emojiInkCache.size >= EMOJI_METRICS_CACHE_LIMIT) {
        this.emojiInkCache.delete(this.emojiInkCache.keys().next().value as string);
      }
      this.emojiInkCache.set(key, ink);
    }
    const { left, right, ascent, descent } = ink;
    if (left > 0 || right > width) {
      // Fit the ink uniformly, centering it horizontally while keeping its original vertical center.
      const inkWidth = left + right;
      const scale = Math.min(1, width / inkWidth);
      ctx.save();
      ctx.translate(
        x + (width - inkWidth * scale) / 2 + left * scale,
        baselineY + ((descent - ascent) * (1 - scale)) / 2
      );
      ctx.scale(scale, scale);
      ctx.fillText(text, 0, 0);
      ctx.restore();
    } else {
      ctx.fillText(text, x, baselineY);
    }
  }

  /**
   * Render cursor
   */
  private renderCursor(x: number, y: number, getLine: (y: number) => GhosttyCell[] | null): void {
    const cursorX = x * this.metrics.width;
    const cursorY = y * this.metrics.height;

    this.setFillStyle(this.theme.cursor);

    switch (this.cursorStyle) {
      case 'block':
        // Full cell block
        this.ctx.fillRect(cursorX, cursorY, this.metrics.width, this.metrics.height);
        // Re-draw character under cursor with cursorAccent color
        {
          const line = getLine(y);
          if (line?.[x]) {
            this.ctx.save();
            try {
              this.ctx.beginPath();
              this.ctx.rect(cursorX, cursorY, this.metrics.width, this.metrics.height);
              this.ctx.clip();
              this.renderCellText(line[x], x, y, this.theme.cursorAccent);
            } finally {
              this.ctx.restore();
              this.fillStyle = this.activeFont = undefined;
            }
          }
        }
        break;

      case 'underline':
        // Underline at bottom of cell
        const underlineHeight = Math.max(2, Math.floor(this.metrics.height * 0.15));
        this.ctx.fillRect(
          cursorX,
          cursorY + this.metrics.height - underlineHeight,
          this.metrics.width,
          underlineHeight
        );
        break;

      case 'bar':
        // Vertical bar at left of cell
        const barWidth = Math.max(2, Math.floor(this.metrics.width * 0.15));
        this.ctx.fillRect(cursorX, cursorY, barWidth, this.metrics.height);
        break;
    }
  }

  // ==========================================================================
  // Cursor Blinking
  // ==========================================================================

  private startCursorBlink(): void {
    // xterm.js uses ~530ms blink interval
    this.cursorBlinkInterval = window.setInterval(() => {
      this.cursorVisible = !this.cursorVisible;
      this.requestRender();
    }, 530);
  }

  private stopCursorBlink(): void {
    if (this.cursorBlinkInterval !== undefined) {
      clearInterval(this.cursorBlinkInterval);
      this.cursorBlinkInterval = undefined;
    }
    this.cursorVisible = true;
  }

  // ==========================================================================
  // Public API
  // ==========================================================================

  /**
   * Update theme colors
   */
  public setTheme(theme: ITheme): void {
    this.theme = { ...DEFAULT_THEME, ...theme };
    this.customGlyphAtlas?.clear();
    this.updateThemeColors();
    this.needsRedraw = true;
    this.requestRender();
  }

  public setLineHeight(value: number): void {
    this.lineHeight = normalizeLineHeight(value);
    this.remeasureFont();
  }

  public setMinimumContrastRatio(value: number): void {
    this.minimumContrastRatio = normalizeContrastRatio(value);
    this.contrastCache.clear();
    this.needsRedraw = true;
    this.requestRender();
  }

  /**
   * Update font size
   */
  public setFontSize(size: number): void {
    this.fontSize = size;
    this.updateFonts();
    this.remeasureFont();
  }

  /**
   * Update font family
   */
  public setFontFamily(family: string): void {
    this.fontFamily = family;
    this.updateFonts();
    this.remeasureFont();
  }

  /**
   * Update cursor style
   */
  public setCursorStyle(style: 'block' | 'underline' | 'bar'): void {
    if (this.cursorStyle === style) return;
    this.cursorStyle = style;
    this.cursorStyleChanged = true;
    this.requestRender();
  }

  /**
   * Enable/disable cursor blinking
   */
  public setCursorBlink(enabled: boolean): void {
    if (enabled && !this.cursorBlink) {
      this.cursorBlink = true;
      this.startCursorBlink();
    } else if (!enabled && this.cursorBlink) {
      this.cursorBlink = false;
      this.stopCursorBlink();
    }
    this.requestRender();
  }

  /**
   * Get current font metrics
   */

  private updateScrollbar(viewportY: number, history: number, rows: number, opacity: number): void {
    const overlay = this.scrollbarOverlay!;
    overlay.style.display = opacity > 0 ? '' : 'none';
    if (opacity <= 0) return;
    const trackHeight = this.canvas.height / this.devicePixelRatio - 8;
    const thumbHeight = Math.max(20, (rows / (history + rows)) * trackHeight);
    const thumbY = 4 + (trackHeight - thumbHeight) * (1 - viewportY / history);
    overlay.style.backgroundColor = this.theme.background;
    overlay.style.backgroundImage = `linear-gradient(rgba(128,128,128,${0.1 * opacity}), rgba(128,128,128,${0.1 * opacity}))`;
    overlay.style.backgroundSize = `8px ${Math.max(0, trackHeight)}px`;
    overlay.style.backgroundPosition = 'right 4px top 4px';
    overlay.style.backgroundRepeat = 'no-repeat';
    const thumb = this.scrollbarThumb!;
    thumb.style.height = `${thumbHeight}px`;
    thumb.style.top = `${thumbY}px`;
    thumb.style.backgroundColor = `rgba(128,128,128,${(viewportY > 0 ? 0.5 : 0.3) * opacity})`;
  }

  /**
   * Render scrollbar (Phase 2)
   * Shows scroll position and allows click/drag interaction
   * @param opacity Opacity level (0-1) for fade in/out effect
   */
  private renderScrollbar(
    viewportY: number,
    scrollbackLength: number,
    visibleRows: number,
    opacity: number = 1
  ): void {
    const ctx = this.ctx;
    const canvasHeight = this.canvas.height / this.devicePixelRatio;
    const canvasWidth = this.canvas.width / this.devicePixelRatio;

    // Scrollbar dimensions
    const scrollbarWidth = 8;
    const scrollbarX = canvasWidth - scrollbarWidth - 4;
    const scrollbarPadding = 4;
    const scrollbarTrackHeight = canvasHeight - scrollbarPadding * 2;

    // Always clear the scrollbar area first (fixes ghosting when fading out)
    ctx.clearRect(scrollbarX - 2, 0, scrollbarWidth + 6, canvasHeight);
    this.setFillStyle(this.theme.background);
    ctx.fillRect(scrollbarX - 2, 0, scrollbarWidth + 6, canvasHeight);

    // Don't draw scrollbar if fully transparent or no scrollback
    if (opacity <= 0 || scrollbackLength === 0) return;

    // Calculate scrollbar thumb size and position
    const totalLines = scrollbackLength + visibleRows;
    const thumbHeight = Math.max(20, (visibleRows / totalLines) * scrollbarTrackHeight);

    // Position: 0 = at bottom, scrollbackLength = at top
    const scrollPosition = viewportY / scrollbackLength; // 0 to 1
    const thumbY = scrollbarPadding + (scrollbarTrackHeight - thumbHeight) * (1 - scrollPosition);

    // Draw scrollbar track (subtle background) with opacity
    this.setFillStyle(`rgba(128, 128, 128, ${0.1 * opacity})`);
    ctx.fillRect(scrollbarX, scrollbarPadding, scrollbarWidth, scrollbarTrackHeight);

    // Draw scrollbar thumb with opacity
    const isScrolled = viewportY > 0;
    const baseOpacity = isScrolled ? 0.5 : 0.3;
    this.setFillStyle(`rgba(128, 128, 128, ${baseOpacity * opacity})`);
    ctx.fillRect(scrollbarX, thumbY, scrollbarWidth, thumbHeight);
  }
  public getMetrics(): FontMetrics {
    return { ...this.metrics };
  }

  /**
   * Get canvas element (needed by SelectionManager)
   */
  public getCanvas(): HTMLCanvasElement {
    return this.canvas;
  }

  /**
   * Set selection manager (for rendering selection)
   */
  public setSelectionManager(manager: SelectionManager): void {
    this.selectionManager = manager;
    this.requestRender();
  }

  /** Ask the frame scheduler for a repaint. */
  public requestRender(): void {
    this.onRenderRequest?.();
  }

  /**
   * Milliseconds until the last rendered buffer may change without a request:
   * 0 for the next frame, undefined when nothing is pending.
   */
  public getNextFrameDelay(): number | undefined {
    if (this.retryGraphicBitmaps) return 0;
    const graphics = this.previousGraphics;
    if (!graphics) return;
    // An external graphics source cannot say when its images change.
    if (!graphics.getNextFrameTime) return 0;
    const time = graphics.getNextFrameTime();
    if (time !== undefined) return Math.max(0, time - performance.now());
  }

  /**
   * Check if a cell at (x, y) is within the current selection.
   * Uses cached selection coordinates for performance.
   */
  private isInSelection(x: number, y: number): boolean {
    const sel = this.currentSelectionCoords;
    if (!sel) return false;

    const { startCol, startRow, endCol, endRow } = sel;

    // Single line selection
    if (startRow === endRow) {
      return y === startRow && x >= startCol && x <= endCol;
    }

    // Multi-line selection
    if (y === startRow) {
      // First line: from startCol to end of line
      return x >= startCol;
    } else if (y === endRow) {
      // Last line: from start of line to endCol
      return x <= endCol;
    } else if (y > startRow && y < endRow) {
      // Middle lines: entire line is selected
      return true;
    }

    return false;
  }

  /**
   * Set the currently hovered hyperlink ID for rendering underlines
   */
  public setHoveredHyperlinkId(hyperlinkId: number): void {
    if (hyperlinkId === this.hoveredHyperlinkId) return;
    this.hoveredHyperlinkId = hyperlinkId;
    this.requestRender();
  }

  /**
   * Set the currently hovered link range for rendering underlines (for regex-detected URLs)
   * Pass null to clear the hover state
   */
  public setHoveredLinkRange(
    range: {
      startX: number;
      startY: number;
      endX: number;
      endY: number;
    } | null
  ): void {
    if (range === this.hoveredLinkRange) return;
    this.hoveredLinkRange = range;
    this.requestRender();
  }

  /**
   * Get character cell width (for coordinate conversion)
   */
  public get charWidth(): number {
    return this.metrics.width;
  }

  /**
   * Get character cell height (for coordinate conversion)
   */
  public get charHeight(): number {
    return this.metrics.height;
  }

  /** Request a complete repaint after an interrupted render. */
  public invalidate(): void {
    this.needsRedraw = true;
    this.fillStyle = this.activeFont = undefined;
    this.ctx.globalAlpha = 1;
    this.requestRender();
  }

  /** Clear entire canvas. */
  public clear(): void {
    // clearRect first because fillRect composites rather than replaces,
    // so transparent/translucent backgrounds wouldn't clear previous content.
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.needsRedraw = true;
    this.setFillStyle(this.theme.background);
    this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    this.requestRender();
  }

  /**
   * Cleanup resources
   */
  public dispose(): void {
    this.fontLoadTarget?.removeEventListener('loadingdone', this.onFontsLoaded);
    this.canvas.removeEventListener('contextrestored', this.onContextRestored);
    this.emojiInkCache.clear();
    this.customGlyphAtlas?.clear();
    this.clearGraphicBitmaps();
    this.stopCursorBlink();
  }
}
