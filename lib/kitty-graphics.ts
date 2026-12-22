import type { GhosttyWasmExports, TerminalHandle } from './types';

export interface GraphicsPlacement {
  generation: bigint;
  id: number;
  z: number;
  col: number;
  row: number;
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
  sourceX: number;
  sourceY: number;
  sourceWidth: number;
  sourceHeight: number;
}

export interface GraphicsPixels {
  width: number;
  height: number;
  format: number;
  // Borrowed from WASM. Copy before making another WASM call.
  bytes: Uint8Array;
}

const EMPTY: readonly GraphicsPlacement[] = [];
const PLACEMENT_SIZE = 56;

// GhosttyKittyGraphicsImageData (include/ghostty/vt/kitty_graphics.h).
const IMAGE_WIDTH = 3;
const IMAGE_HEIGHT = 4;
const IMAGE_FORMAT = 5;
const IMAGE_DATA_PTR = 7;
const IMAGE_DATA_LEN = 8;
const IMAGE_GENERATION = 9;
const STORAGE_GENERATION = 2;

interface GraphicsWasmExports
  extends Pick<
    GhosttyWasmExports,
    | 'ghostty_wasm_alloc_u8_array'
    | 'ghostty_wasm_free_u8_array'
    | 'ghostty_web_terminal_is_alternate_screen'
  > {
  ghostty_web_terminal_set_cell_size?(
    terminal: TerminalHandle,
    width: number,
    height: number
  ): void;
  ghostty_web_graphics_max_dimension?(): number;
  ghostty_web_graphics_storage?(terminal: TerminalHandle): number;
  ghostty_kitty_graphics_get?(storage: number, key: number, out: number): number;
  ghostty_web_graphics_begin?(terminal: TerminalHandle, historyRows: number): bigint;
  ghostty_web_graphics_next?(terminal: TerminalHandle, out: number): number;
  ghostty_kitty_graphics_image?(storage: number, id: number): number;
  ghostty_kitty_graphics_image_get?(image: number, key: number, out: number): number;
  ghostty_kitty_graphics_animation_tick?(storage: number, nowMs: bigint, out: number): number;
}

/** Reads the image render list and looks up decoded pixels in libghostty-vt. */
export class GraphicsReader {
  private scratch = 0;
  private storage = 0;
  private generation?: bigint;
  private historyRows = 0;
  private previousStorage = 0;
  private placements = EMPTY;
  private cellWidth = 0;
  private cellHeight = 0;
  private maxImageDimension?: number;
  // Keeping one failed generation per live image bounds this cache by WASM storage.
  // The inactive screen and offscreen placements can become visible again unchanged.
  private failedBitmaps?: [Map<number, bigint>, Map<number, bigint>];
  private checkedFailureGeneration?: bigint;
  private nextFrameTime?: number;

  constructor(
    private wasm: GraphicsWasmExports,
    private memory: WebAssembly.Memory,
    private terminal: TerminalHandle
  ) {}

  setCellSize(cellWidth: number, cellHeight: number): void {
    const { wasm, terminal } = this;
    if (cellWidth !== this.cellWidth || cellHeight !== this.cellHeight) {
      wasm.ghostty_web_terminal_set_cell_size?.(terminal, cellWidth, cellHeight);
      this.cellWidth = cellWidth;
      this.cellHeight = cellHeight;
    }
  }

  prepare(cellWidth: number, cellHeight: number): void {
    this.nextFrameTime = undefined;
    this.setCellSize(cellWidth, cellHeight);
    const { wasm, terminal } = this;
    this.storage = wasm.ghostty_web_graphics_storage?.(terminal) ?? 0;
    if (!this.storage) return;
    this.scratch ||= wasm.ghostty_wasm_alloc_u8_array(PLACEMENT_SIZE);
    if (this.scratch) {
      // The platform, not freestanding WASM, owns the monotonic clock.
      const result = wasm.ghostty_kitty_graphics_animation_tick?.(
        this.storage,
        BigInt(Math.floor(performance.now())),
        this.scratch
      );
      // GHOSTTY_SUCCESS: an animation is playing and wrote its next frame time.
      if (result === 0) {
        this.nextFrameTime = Number(
          new DataView(this.memory.buffer).getBigUint64(this.scratch, true)
        );
      }
    }
  }

  /** When the next animation frame is due on the performance.now() clock, as of prepare(). */
  getNextFrameTime(): number | undefined {
    return this.nextFrameTime;
  }

  getMaxDimension(): number {
    this.maxImageDimension ??=
      this.wasm.ghostty_web_graphics_max_dimension?.() ?? Number.POSITIVE_INFINITY;
    return this.maxImageDimension;
  }

  private activeFailures(): Map<number, bigint> | undefined {
    return this.failedBitmaps?.[
      Number(this.wasm.ghostty_web_terminal_is_alternate_screen(this.terminal))
    ];
  }

  rememberBitmapFailure(id: number, generation: bigint): void {
    this.failedBitmaps ??= [new Map(), new Map()];
    this.activeFailures()?.set(id, generation);
  }

  getStorageGeneration(): bigint | undefined {
    const { wasm, storage, scratch } = this;
    if (!storage) return 0n;
    if (wasm.ghostty_kitty_graphics_get?.(storage, STORAGE_GENERATION, scratch) === 0) {
      return new DataView(this.memory.buffer).getBigUint64(scratch, true);
    }
  }

  getImageGeneration(id: number): bigint | undefined {
    const { wasm, storage, scratch } = this;
    const image = storage && wasm.ghostty_kitty_graphics_image?.(storage, id);
    if (image && wasm.ghostty_kitty_graphics_image_get?.(image, IMAGE_GENERATION, scratch) === 0) {
      return new DataView(this.memory.buffer).getBigUint64(scratch, true);
    }
  }

  private pruneFailedBitmaps(): void {
    if (!this.failedBitmaps?.some((screen) => screen.size)) return;
    const failures = this.activeFailures();
    if (!failures?.size) return;
    if (!this.storage) {
      failures.clear();
      return;
    }
    const storageGeneration = this.getStorageGeneration();
    if (storageGeneration === undefined || storageGeneration === this.checkedFailureGeneration) {
      return;
    }
    this.checkedFailureGeneration = storageGeneration;
    for (const [id, generation] of failures) {
      if (this.getImageGeneration(id) !== generation) failures.delete(id);
    }
  }

  getPlacements(historyRows: number): readonly GraphicsPlacement[] {
    const { wasm, terminal, storage, scratch } = this;
    if (!storage || !scratch) {
      if (this.previousStorage && !storage) this.pruneFailedBitmaps();
      this.previousStorage = 0;
      this.generation = undefined;
      this.placements = EMPTY;
      return EMPTY;
    }

    const generation = wasm.ghostty_web_graphics_begin?.(terminal, historyRows);
    if (
      generation === this.generation &&
      historyRows === this.historyRows &&
      storage === this.previousStorage
    ) {
      return this.placements;
    }
    this.pruneFailedBitmaps();
    const placements: GraphicsPlacement[] = [];
    const view = new DataView(this.memory.buffer, scratch, PLACEMENT_SIZE);
    const signed = (offset: number) => view.getInt32(offset, true);
    const unsigned = (offset: number) => view.getUint32(offset, true);
    while (wasm.ghostty_web_graphics_next?.(terminal, scratch)) {
      placements.push({
        generation: view.getBigUint64(0, true),
        id: unsigned(8),
        z: signed(12),
        col: signed(16),
        row: signed(20),
        offsetX: unsigned(24),
        offsetY: unsigned(28),
        width: unsigned(32),
        height: unsigned(36),
        sourceX: unsigned(40),
        sourceY: unsigned(44),
        sourceWidth: unsigned(48),
        sourceHeight: unsigned(52),
      });
    }
    placements.sort((a, b) => a.z - b.z);
    this.generation = generation;
    this.historyRows = historyRows;
    this.previousStorage = storage;
    this.placements = placements.length ? placements : EMPTY;
    return this.placements;
  }

  getPixels(id: number, generation?: bigint): GraphicsPixels | undefined {
    const { wasm, storage, scratch } = this;
    if (!storage || !scratch) return;
    if (generation !== undefined && this.activeFailures()?.get(id) === generation) return;
    const image = wasm.ghostty_kitty_graphics_image?.(storage, id);
    if (!image) return;
    const field = (key: number): number => {
      if (wasm.ghostty_kitty_graphics_image_get?.(image, key, scratch) !== 0) return 0;
      return new DataView(this.memory.buffer).getUint32(scratch, true);
    };
    const width = field(IMAGE_WIDTH);
    const height = field(IMAGE_HEIGHT);
    const format = field(IMAGE_FORMAT);
    const ptr = field(IMAGE_DATA_PTR);
    const len = field(IMAGE_DATA_LEN);
    if (!width || !height || !ptr || !len) return;
    return { width, height, format, bytes: new Uint8Array(this.memory.buffer, ptr, len) };
  }

  dispose(): void {
    if (this.scratch) this.wasm.ghostty_wasm_free_u8_array(this.scratch, PLACEMENT_SIZE);
    this.scratch = 0;
    this.failedBitmaps = undefined;
  }
}

// GhosttyKittyImageFormat: RGB, RGBA, PNG, gray+alpha, gray. Wuffs
// decodes PNG into RGBA; compressed PNG bytes are never a drawable format.
export function copyGraphicsPixels(image: GraphicsPixels, rgba: Uint8ClampedArray): boolean {
  const { bytes, width, height, format } = image;
  const channels = [3, 4, 0, 2, 1][format];
  if (!channels || bytes.length !== width * height * channels) return false;
  if (channels === 4) {
    rgba.set(bytes);
    return true;
  }
  for (let src = 0, dst = 0; src < bytes.length; src += channels, dst += 4) {
    rgba[dst] = bytes[src];
    rgba[dst + 1] = channels === 3 ? bytes[src + 1] : bytes[src];
    rgba[dst + 2] = channels === 3 ? bytes[src + 2] : bytes[src];
    rgba[dst + 3] = channels === 2 ? bytes[src + 1] : 255;
  }
  return true;
}
