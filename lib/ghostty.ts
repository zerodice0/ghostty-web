/**
 * TypeScript wrapper for libghostty-vt WASM API
 *
 * High-performance terminal emulation using Ghostty's battle-tested VT100 parser.
 * The key optimization is the RenderState API which provides a pre-computed
 * snapshot of all render data in a single update call.
 */

import { GraphicsReader } from './kitty-graphics';
import {
  CellFlags,
  type Cursor,
  DEFAULT_KITTY_IMAGE_STORAGE_LIMIT,
  DEFAULT_KITTY_PLACEMENT_LIMIT,
  DirtyState,
  GHOSTTY_CONFIG_SIZE,
  type GhosttyCell,
  type GhosttyTerminalConfig,
  type GhosttyWasmExports,
  KeyEncoderOption,
  type KeyEvent,
  type KittyKeyFlags,
  type RGB,
  type RenderStateColors,
  type RenderStateCursor,
  type TerminalHandle,
  readScrollbackLineInto,
} from './types';

// Re-export types for convenience
export {
  CellFlags,
  type Cursor,
  DirtyState,
  type GhosttyCell,
  type GhosttyTerminalConfig,
  KeyEncoderOption,
  type RGB,
  type RenderStateColors,
  type RenderStateCursor,
};

/**
 * Main Ghostty WASM wrapper class
 */
export class Ghostty {
  private exports: GhosttyWasmExports;
  private memory: WebAssembly.Memory;

  constructor(wasmInstance: WebAssembly.Instance) {
    this.exports = wasmInstance.exports as GhosttyWasmExports;
    this.memory = this.exports.memory;
  }

  createKeyEncoder(): KeyEncoder {
    return new KeyEncoder(this.exports);
  }

  createTerminal(
    cols: number = 80,
    rows: number = 24,
    config?: GhosttyTerminalConfig
  ): GhosttyTerminal {
    return new GhosttyTerminal(this.exports, this.memory, cols, rows, config);
  }

  static async load(wasmPath?: string): Promise<Ghostty> {
    // If explicit path provided, use it
    if (wasmPath) {
      return Ghostty.loadFromPath(wasmPath);
    }

    // Resolve path relative to this module
    const moduleUrl = new URL('../ghostty-vt.wasm', import.meta.url);

    // Build paths to try, prioritizing file system paths for Node/Bun
    const defaultPaths: string[] = [];

    // For Node/Bun: try absolute file path first (strip file:// protocol)
    if (moduleUrl.protocol === 'file:') {
      let filePath = moduleUrl.pathname;
      // Remove leading slash on Windows paths (e.g., /C:/ -> C:/)
      if (filePath.match(/^\/[A-Za-z]:\//)) {
        filePath = filePath.slice(1);
      }
      defaultPaths.push(filePath);
    }

    // Also try other common paths
    defaultPaths.push(moduleUrl.href, './ghostty-vt.wasm', '/ghostty-vt.wasm');

    let lastError: Error | null = null;
    for (const path of defaultPaths) {
      try {
        return await Ghostty.loadFromPath(path);
      } catch (e) {
        lastError = e instanceof Error ? e : new Error(String(e));
      }
    }
    throw lastError || new Error('Failed to load Ghostty WASM');
  }

  private static async loadFromPath(path: string): Promise<Ghostty> {
    let wasmBytes: ArrayBuffer | undefined;

    // Try Bun.file first (for Bun environments)
    if (typeof Bun !== 'undefined' && typeof Bun.file === 'function') {
      try {
        const file = Bun.file(path);
        if (await file.exists()) {
          wasmBytes = await file.arrayBuffer();
        }
      } catch {
        // Bun.file failed, try next method
      }
    }

    // Try Node.js fs module if Bun.file didn't work
    if (!wasmBytes) {
      try {
        const fs = await import('fs/promises');
        const buffer = await fs.readFile(path);
        wasmBytes = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
      } catch {
        // fs failed, try fetch
      }
    }

    // Fall back to fetch (for browser environments)
    if (!wasmBytes) {
      const response = await fetch(path);
      if (!response.ok) {
        throw new Error(`Failed to fetch WASM: ${response.status} ${response.statusText}`);
      }
      wasmBytes = await response.arrayBuffer();
      if (wasmBytes.byteLength === 0) {
        throw new Error(`WASM file is empty (0 bytes). Check path: ${path}`);
      }
    }

    if (!wasmBytes) {
      throw new Error(`Could not load WASM from path: ${path}`);
    }

    const wasmModule = await WebAssembly.compile(wasmBytes);
    const wasmInstance = await WebAssembly.instantiate(wasmModule, {
      env: {
        log: (ptr: number, len: number) => {
          const bytes = new Uint8Array(
            (wasmInstance.exports as GhosttyWasmExports).memory.buffer,
            ptr,
            len
          );
          console.log('[ghostty-vt]', new TextDecoder().decode(bytes));
        },
      },
    });
    return new Ghostty(wasmInstance);
  }
}

/**
 * Key Encoder - converts keyboard events into terminal escape sequences
 */
export class KeyEncoder {
  private exports: GhosttyWasmExports;
  private encoder: number = 0;

  constructor(exports: GhosttyWasmExports) {
    this.exports = exports;
    const encoderPtrPtr = this.exports.ghostty_wasm_alloc_opaque();
    const result = this.exports.ghostty_key_encoder_new(0, encoderPtrPtr);
    if (result !== 0) throw new Error(`Failed to create key encoder: ${result}`);
    const view = new DataView(this.exports.memory.buffer);
    this.encoder = view.getUint32(encoderPtrPtr, true);
    this.exports.ghostty_wasm_free_opaque(encoderPtrPtr);
  }

  setOption(option: KeyEncoderOption, value: boolean | number): void {
    const valuePtr = this.exports.ghostty_wasm_alloc_u8();
    if (valuePtr === 0) throw new Error('Failed to allocate key encoder option');
    new Uint8Array(this.exports.memory.buffer)[valuePtr] = Number(value);
    // The native enum reserves zero for INVALID; the public Web enum does not.
    const result = this.exports.ghostty_key_encoder_set(this.encoder, option + 1, valuePtr);
    this.exports.ghostty_wasm_free_u8(valuePtr);
    if (result !== 0) throw new Error(`Failed to set key encoder option: ${result}`);
  }

  setKittyFlags(flags: KittyKeyFlags): void {
    this.setOption(KeyEncoderOption.KITTY_KEYBOARD_FLAGS, flags);
  }

  encode(event: KeyEvent): Uint8Array {
    const wasm = this.exports;
    const bufferSize = 32;
    const text = event.utf8 ? new TextEncoder().encode(event.utf8) : undefined;
    const wordSize = Uint32Array.BYTES_PER_ELEMENT; // wasm32 pointers and usize
    const stringSize = text ? 2 * wordSize : 0;
    const scratchSize = bufferSize + wordSize + stringSize + (text?.length ?? 0);

    const eventPtrPtr = wasm.ghostty_wasm_alloc_opaque();
    if (eventPtrPtr === 0) throw new Error('Failed to allocate key event slot');
    const createResult = wasm.ghostty_key_event_new(0, eventPtrPtr);
    const eventPtr = new DataView(wasm.memory.buffer).getUint32(eventPtrPtr, true);
    wasm.ghostty_wasm_free_opaque(eventPtrPtr);
    if (createResult !== 0) throw new Error(`Failed to create key event: ${createResult}`);
    const scratch = wasm.ghostty_wasm_alloc_u8_array(scratchSize);
    try {
      if (scratch === 0) throw new Error('Failed to allocate key encoder scratch space');
      wasm.ghostty_key_event_set_action(eventPtr, event.action);
      wasm.ghostty_key_event_set_key(eventPtr, event.key);
      wasm.ghostty_key_event_set_mods(eventPtr, event.mods);

      const writtenPtr = scratch + bufferSize;
      if (text) {
        const stringPtr = writtenPtr + wordSize;
        const textPtr = stringPtr + stringSize;
        const view = new DataView(wasm.memory.buffer);
        // wasm32 passes GhosttyString { ptr, len } indirectly. The event
        // borrows the bytes, so keep them alive until encoding is done.
        view.setUint32(stringPtr, textPtr, true);
        view.setUint32(stringPtr + wordSize, text.length, true);
        new Uint8Array(wasm.memory.buffer, textPtr, text.length).set(text);
        wasm.ghostty_key_event_set_utf8(eventPtr, stringPtr);
      }

      const result = wasm.ghostty_key_encoder_encode(
        this.encoder,
        eventPtr,
        scratch,
        bufferSize,
        writtenPtr
      );
      if (result !== 0) throw new Error(`Failed to encode key: ${result}`);

      const bytesWritten = new DataView(wasm.memory.buffer).getUint32(writtenPtr, true);
      return new Uint8Array(wasm.memory.buffer, scratch, bytesWritten).slice();
    } finally {
      wasm.ghostty_key_event_free(eventPtr);
      wasm.ghostty_wasm_free_u8_array(scratch, scratchSize);
    }
  }

  dispose(): void {
    if (this.encoder) {
      this.exports.ghostty_key_encoder_free(this.encoder);
      this.encoder = 0;
    }
  }
}

/**
 * GhosttyTerminal - High-performance terminal emulator
 *
 * Syncs Ghostty's native render state and decodes only stale rows.
 */
export class GhosttyTerminal {
  private exports: GhosttyWasmExports;
  private memory: WebAssembly.Memory;
  private handle: TerminalHandle;
  private _cols: number;
  private _rows: number;

  /** Size of GhosttyCell in WASM (16 bytes) */
  private static readonly CELL_SIZE = 16;

  /** Reusable buffer for viewport operations */
  private viewportBufferPtr: number = 0;
  private viewportBufferSize: number = 0;

  /** Cell pool for zero-allocation rendering */
  private cellPool: GhosttyCell[] = [];

  /** Called after write() or resize(), the only ways screen contents change. */
  onChange?: () => void;

  // Renderer dirtiness can be cleared before the cell pool consumes the same update.
  private stateSynced = false;
  private dirtyState = DirtyState.NONE;
  private dirtyRows: Uint8Array;
  private staleRows: Uint8Array;
  private staleRowCount: number;

  constructor(
    exports: GhosttyWasmExports,
    memory: WebAssembly.Memory,
    cols: number = 80,
    rows: number = 24,
    config?: GhosttyTerminalConfig
  ) {
    this.exports = exports;
    this.memory = memory;
    this._cols = cols;
    this._rows = rows;

    if (config) {
      const imageLimit = config.kittyImageStorageLimit ?? DEFAULT_KITTY_IMAGE_STORAGE_LIMIT;
      const placementLimit = config.kittyPlacementLimit ?? DEFAULT_KITTY_PLACEMENT_LIMIT;
      for (const limit of [imageLimit, placementLimit]) {
        if (!Number.isInteger(limit) || limit < 0 || limit > 0xffffffff) {
          throw new RangeError('Kitty graphics limits must be unsigned 32-bit integers');
        }
      }
      // Allocate config struct in WASM memory
      const configPtr = this.exports.ghostty_wasm_alloc_u8_array(GHOSTTY_CONFIG_SIZE);
      if (configPtr === 0) {
        throw new Error('Failed to allocate config (out of memory)');
      }

      try {
        // Write config to WASM memory
        const view = new DataView(this.memory.buffer);
        let offset = configPtr;

        // scrollback_limit (u32)
        view.setUint32(offset, config.scrollbackLimit ?? 10000, true);
        offset += 4;

        // fg_color (u32)
        view.setUint32(offset, config.fgColor ?? 0, true);
        offset += 4;

        // bg_color (u32)
        view.setUint32(offset, config.bgColor ?? 0, true);
        offset += 4;

        // cursor_color (u32)
        view.setUint32(offset, config.cursorColor ?? 0, true);
        offset += 4;

        // palette[16] (u32 * 16)
        for (let i = 0; i < 16; i++) {
          view.setUint32(offset, config.palette?.[i] ?? 0, true);
          offset += 4;
        }

        view.setUint32(offset, imageLimit, true);
        view.setUint32(offset + 4, placementLimit, true);
        this.handle = this.exports.ghostty_web_terminal_new_with_config(cols, rows, configPtr);
      } finally {
        // Free the config memory
        this.exports.ghostty_wasm_free_u8_array(configPtr, GHOSTTY_CONFIG_SIZE);
      }
    } else {
      this.handle = this.exports.ghostty_web_terminal_new(cols, rows);
    }

    if (!this.handle) throw new Error('Failed to create terminal');
    this.graphics = new GraphicsReader(this.exports, this.memory, this.handle);

    this.dirtyRows = new Uint8Array(rows);
    this.staleRows = new Uint8Array(rows).fill(1);
    this.staleRowCount = rows;
    this.growCellPool(this.cellPool, cols * rows);
  }

  get cols(): number {
    return this._cols;
  }
  get rows(): number {
    return this._rows;
  }

  // ==========================================================================
  // Lifecycle
  // ==========================================================================

  write(data: string | Uint8Array): void {
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    const ptr = this.exports.ghostty_wasm_alloc_u8_array(bytes.length);
    new Uint8Array(this.memory.buffer).set(bytes, ptr);
    this.exports.ghostty_web_terminal_write(this.handle, ptr, bytes.length);
    this.exports.ghostty_wasm_free_u8_array(ptr, bytes.length);
    this.handleScreenChange();
  }

  resize(cols: number, rows: number): void {
    if (cols === this._cols && rows === this._rows) return;
    this._cols = cols;
    this._rows = rows;
    this.exports.ghostty_web_terminal_resize(this.handle, cols, rows);
    this.invalidateBuffers();
    this.dirtyRows = new Uint8Array(rows);
    this.staleRows = new Uint8Array(rows).fill(1);
    this.staleRowCount = rows;
    this.dirtyState = DirtyState.FULL;
    const total = cols * rows;
    if (this.cellPool.length > total) this.cellPool.length = total;
    this.growCellPool(this.cellPool, total);
    this.handleScreenChange();
  }

  private handleScreenChange(): void {
    this.stateSynced = false;
    this.onChange?.();
  }

  readonly graphics: GraphicsReader;

  free(): void {
    this.graphics.dispose();
    if (this.viewportBufferPtr) {
      this.exports.ghostty_wasm_free_u8_array(this.viewportBufferPtr, this.viewportBufferSize);
      this.viewportBufferPtr = 0;
    }
    this.exports.ghostty_web_terminal_free(this.handle);
  }

  // ==========================================================================
  // RenderState API - The key performance optimization
  // ==========================================================================

  /**
   * Update render state from terminal.
   *
   * This syncs the RenderState with the current Terminal state.
   * Renderer dirtiness accumulates across syncs and can be queried via
   * isRowDirty(). A full update marks every row dirty.
   *
   * The WASM layer automatically detects screen switches (normal <-> alternate)
   * and returns FULL dirty state when switching screens (e.g., vim exit).
   *
   * Safe to call multiple times - dirty state persists until markClean().
   */
  update(): DirtyState {
    const ptr = this.ensureViewportBuffer(this._rows);
    const dirty = this.exports.ghostty_web_render_state_update(this.handle, ptr, this._rows);
    this.stateSynced = dirty >= 0;
    if (dirty === DirtyState.NONE) return this.dirtyState;

    if (dirty === DirtyState.PARTIAL) {
      const changed = new Uint8Array(this.memory.buffer, ptr, this._rows);
      for (let row = 0; row < this._rows; row++) {
        if (changed[row] === 0) continue;
        this.dirtyRows[row] = 1;
        if (this.staleRows[row] === 0) {
          this.staleRows[row] = 1;
          this.staleRowCount++;
        }
      }
      if (this.dirtyState === DirtyState.NONE) this.dirtyState = DirtyState.PARTIAL;
    } else {
      this.dirtyState = DirtyState.FULL;
      this.staleRows.fill(1);
      this.staleRowCount = this._rows;
    }
    return this.dirtyState;
  }

  private syncState(): DirtyState {
    return this.stateSynced ? this.dirtyState : this.update();
  }

  /**
   * Get cursor state from render state.
   * Ensures render state is fresh by calling update().
   */
  getCursor(): RenderStateCursor {
    // Graphics preparation can change placements without a terminal write.
    this.update();
    return {
      x: this.exports.ghostty_web_render_state_get_cursor_x(this.handle),
      y: this.exports.ghostty_web_render_state_get_cursor_y(this.handle),
      viewportX: this.exports.ghostty_web_render_state_get_cursor_x(this.handle),
      viewportY: this.exports.ghostty_web_render_state_get_cursor_y(this.handle),
      visible: this.exports.ghostty_web_render_state_get_cursor_visible(this.handle),
      blinking: false, // TODO: Add blinking support
      style: 'block', // TODO: Add style support
    };
  }

  /**
   * Get default colors from render state
   */
  getColors(): RenderStateColors {
    const bg = this.exports.ghostty_web_render_state_get_bg_color(this.handle);
    const fg = this.exports.ghostty_web_render_state_get_fg_color(this.handle);
    return {
      background: {
        r: (bg >> 16) & 0xff,
        g: (bg >> 8) & 0xff,
        b: bg & 0xff,
      },
      foreground: {
        r: (fg >> 16) & 0xff,
        g: (fg >> 8) & 0xff,
        b: fg & 0xff,
      },
      cursor: null, // TODO: Add cursor color support
    };
  }

  /** Check renderer dirtiness from the last update without decoding cells. */
  isRowDirty(y: number): boolean {
    return this.dirtyState === DirtyState.FULL || this.dirtyRows[y] === 1;
  }

  /** Clear renderer dirtiness without marking unread cells up to date. */
  markClean(): void {
    if (this.dirtyState === DirtyState.NONE) return;
    this.dirtyState = DirtyState.NONE;
    this.dirtyRows.fill(0);
  }

  /** Get all active cells as a reusable array, updating only stale rows. */
  getViewport(): GhosttyCell[] {
    this.syncState();
    if (!this.stateSynced || this.staleRowCount === 0) return this.cellPool;

    if (this.staleRowCount === this._rows) {
      this.refreshCellRows(0, this._rows);
    } else {
      for (let start = 0; start < this._rows; ) {
        if (this.staleRows[start] === 0) {
          start++;
          continue;
        }
        let end = start + 1;
        while (end < this._rows && this.staleRows[end] === 1) end++;
        if (!this.refreshCellRows(start, end)) break;
        start = end;
      }
    }
    return this.cellPool;
  }

  // ==========================================================================
  // Compatibility methods (delegate to render state)
  // ==========================================================================

  /**
   * Get a current active row as an independent snapshot.
   */
  getLine(y: number): GhosttyCell[] | null {
    if (!Number.isInteger(y) || y < 0 || y >= this._rows) return null;
    this.syncState();
    if (!this.stateSynced || (this.staleRows[y] === 1 && !this.refreshCellRows(y, y + 1))) {
      return null;
    }

    const start = y * this._cols;
    const cells = new Array<GhosttyCell>(this._cols);
    for (let x = 0; x < this._cols; x++) cells[x] = { ...this.cellPool[start + x] };
    return cells;
  }

  /** For compatibility with old API */
  isDirty(): boolean {
    return this.syncState() !== DirtyState.NONE;
  }

  /**
   * Check if a full redraw is needed (screen change, resize, etc.)
   * Note: This calls update() to ensure fresh state. Safe to call multiple times.
   */
  needsFullRedraw(): boolean {
    return this.syncState() === DirtyState.FULL;
  }

  /** Mark render state as clean after rendering */
  clearDirty(): void {
    this.markClean();
  }

  // ==========================================================================
  // Terminal modes
  // ==========================================================================

  isAlternateScreen(): boolean {
    return !!this.exports.ghostty_web_terminal_is_alternate_screen(this.handle);
  }

  hasBracketedPaste(): boolean {
    // Mode 2004 = bracketed paste (DEC mode)
    return this.getMode(2004, false);
  }

  hasFocusEvents(): boolean {
    // Mode 1004 = focus events (DEC mode)
    return this.getMode(1004, false);
  }

  hasMouseTracking(): boolean {
    return this.exports.ghostty_web_terminal_has_mouse_tracking(this.handle) !== 0;
  }

  // ==========================================================================
  // Extended API (scrollback, modes, etc.)
  // ==========================================================================

  /** Get dimensions - for compatibility */
  getDimensions(): { cols: number; rows: number } {
    return { cols: this._cols, rows: this._rows };
  }

  /** Get number of scrollback lines (history, not including active screen) */
  getScrollbackLength(): number {
    return this.exports.ghostty_web_terminal_get_scrollback_length(this.handle);
  }

  /**
   * Get a scrollback row as an independent snapshot.
   * @param offset 0 = oldest line, (length-1) = most recent scrollback line
   */
  getScrollbackLine(offset: number): GhosttyCell[] | null {
    return this[readScrollbackLineInto](offset);
  }

  /** @internal */
  [readScrollbackLineInto](offset: number, cells?: GhosttyCell[]): GhosttyCell[] | null {
    this.syncState();
    if (!this.stateSynced) return null;

    const ptr = this.ensureViewportBuffer(this._cols * GhosttyTerminal.CELL_SIZE);
    const count = this.exports.ghostty_web_terminal_get_scrollback_line(
      this.handle,
      offset,
      ptr,
      this._cols
    );
    if (count < 0) return null;

    cells ??= [];
    if (cells.length > count) cells.length = count;
    this.growCellPool(cells, count);
    this.parseCellsIntoPool(ptr, count, cells);
    return cells;
  }

  /** Check if a row in the active screen is wrapped (soft-wrapped to next line) */
  isRowWrapped(row: number): boolean {
    return this.exports.ghostty_web_terminal_is_row_wrapped(this.handle, row) !== 0;
  }

  /**
   * Get the hyperlink URI for a cell at the given position.
   * @param row Row index (0-based, in active viewport)
   * @param col Column index (0-based)
   * @returns The URI string, or null if no hyperlink at that position
   */
  getHyperlinkUri(row: number, col: number): string | null {
    // Check if WASM has this function (requires rebuilt WASM with hyperlink support)
    if (!this.exports.ghostty_web_terminal_get_hyperlink_uri) {
      return null;
    }

    // Try with initial buffer, retry with larger if needed (for very long URLs)
    const bufferSizes = [2048, 8192, 32768];

    for (const bufSize of bufferSizes) {
      const bufPtr = this.exports.ghostty_wasm_alloc_u8_array(bufSize);

      try {
        const bytesWritten = this.exports.ghostty_web_terminal_get_hyperlink_uri(
          this.handle,
          row,
          col,
          bufPtr,
          bufSize
        );

        // 0 means no hyperlink at this position
        if (bytesWritten === 0) return null;

        // -1 means buffer too small, try next size
        if (bytesWritten === -1) continue;

        // Negative values other than -1 are errors
        if (bytesWritten < 0) return null;

        const bytes = new Uint8Array(this.memory.buffer, bufPtr, bytesWritten);
        return new TextDecoder().decode(bytes.slice());
      } finally {
        this.exports.ghostty_wasm_free_u8_array(bufPtr, bufSize);
      }
    }

    // URI too long even for largest buffer
    return null;
  }

  /**
   * Get the hyperlink URI for a cell in the scrollback buffer.
   * @param offset Scrollback line offset (0 = oldest, scrollback_len-1 = newest)
   * @param col Column index (0-based)
   * @returns The URI string, or null if no hyperlink at that position
   */
  getScrollbackHyperlinkUri(offset: number, col: number): string | null {
    // Check if WASM has this function
    if (!this.exports.ghostty_web_terminal_get_scrollback_hyperlink_uri) {
      return null;
    }

    // Try with initial buffer, retry with larger if needed (for very long URLs)
    const bufferSizes = [2048, 8192, 32768];

    for (const bufSize of bufferSizes) {
      const bufPtr = this.exports.ghostty_wasm_alloc_u8_array(bufSize);

      try {
        const bytesWritten = this.exports.ghostty_web_terminal_get_scrollback_hyperlink_uri(
          this.handle,
          offset,
          col,
          bufPtr,
          bufSize
        );

        // 0 means no hyperlink at this position
        if (bytesWritten === 0) return null;

        // -1 means buffer too small, try next size
        if (bytesWritten === -1) continue;

        // Negative values other than -1 are errors
        if (bytesWritten < 0) return null;

        const bytes = new Uint8Array(this.memory.buffer, bufPtr, bytesWritten);
        return new TextDecoder().decode(bytes.slice());
      } finally {
        this.exports.ghostty_wasm_free_u8_array(bufPtr, bufSize);
      }
    }

    // URI too long even for largest buffer
    return null;
  }

  /**
   * Check if there are pending responses from the terminal.
   * Responses are generated by escape sequences like DSR (Device Status Report).
   */
  hasResponse(): boolean {
    return this.exports.ghostty_web_terminal_has_response(this.handle);
  }

  /**
   * Read pending responses from the terminal.
   * Returns the response string, or null if no responses pending.
   *
   * Responses are generated by escape sequences that require replies:
   * - DSR 6 (cursor position): Returns \x1b[row;colR
   * - DSR 5 (operating status): Returns \x1b[0n
   */
  readResponse(): string | null {
    if (!this.hasResponse()) return null;

    const bufSize = 256; // Most responses are small
    const bufPtr = this.exports.ghostty_wasm_alloc_u8_array(bufSize);

    try {
      const bytesRead = this.exports.ghostty_web_terminal_read_response(
        this.handle,
        bufPtr,
        bufSize
      );

      if (bytesRead <= 0) return null;

      const bytes = new Uint8Array(this.memory.buffer, bufPtr, bytesRead);
      return new TextDecoder().decode(bytes.slice());
    } finally {
      this.exports.ghostty_wasm_free_u8_array(bufPtr, bufSize);
    }
  }

  /**
   * Query arbitrary terminal mode by number
   * @param mode Mode number (e.g., 25 for cursor visibility, 2004 for bracketed paste)
   * @param isAnsi True for ANSI modes, false for DEC modes (default: false)
   */
  getMode(mode: number, isAnsi: boolean = false): boolean {
    return this.exports.ghostty_web_terminal_get_mode(this.handle, mode, isAnsi) !== 0;
  }

  // ==========================================================================
  // Private helpers
  // ==========================================================================

  private ensureViewportBuffer(size: number): number {
    if (this.viewportBufferSize < size) {
      const ptr = this.exports.ghostty_wasm_alloc_u8_array(size);
      if (ptr === 0) throw new Error('Failed to allocate cell buffer (out of memory)');
      if (this.viewportBufferPtr) {
        this.exports.ghostty_wasm_free_u8_array(this.viewportBufferPtr, this.viewportBufferSize);
      }
      this.viewportBufferPtr = ptr;
      this.viewportBufferSize = size;
    }
    return this.viewportBufferPtr;
  }

  private refreshCellRows(start: number, end: number): boolean {
    const cellCount = (end - start) * this._cols;
    const ptr = this.ensureViewportBuffer(cellCount * GhosttyTerminal.CELL_SIZE);
    const count =
      start === 0 && end === this._rows
        ? this.exports.ghostty_web_render_state_get_viewport(this.handle, ptr, cellCount)
        : this.exports.ghostty_web_render_state_get_row_range(
            this.handle,
            start,
            end - start,
            ptr,
            cellCount
          );
    if (count !== cellCount) return false;

    this.parseCellsIntoPool(ptr, count, this.cellPool, start * this._cols);
    this.staleRows.fill(0, start, end);
    this.staleRowCount -= end - start;
    return true;
  }

  private growCellPool(cells: GhosttyCell[], count: number): void {
    for (let i = cells.length; i < count; i++) {
      cells.push({
        codepoint: 0,
        fg_r: 204,
        fg_g: 204,
        fg_b: 204,
        bg_r: 0,
        bg_g: 0,
        bg_b: 0,
        flags: 0,
        width: 1,
        hyperlink_id: 0,
        grapheme_len: 0,
        explicit_bg: false,
      });
    }
  }

  private parseCellsIntoPool(ptr: number, count: number, cells: GhosttyCell[], start = 0): void {
    const buffer = this.memory.buffer;
    const u8 = new Uint8Array(buffer, ptr, count * GhosttyTerminal.CELL_SIZE);
    const view = new DataView(buffer, ptr, count * GhosttyTerminal.CELL_SIZE);

    for (let i = 0; i < count; i++) {
      const offset = i * GhosttyTerminal.CELL_SIZE;
      const cell = cells[start + i];
      cell.codepoint = view.getUint32(offset, true);
      cell.fg_r = u8[offset + 4];
      cell.fg_g = u8[offset + 5];
      cell.fg_b = u8[offset + 6];
      cell.bg_r = u8[offset + 7];
      cell.bg_g = u8[offset + 8];
      cell.bg_b = u8[offset + 9];
      cell.flags = u8[offset + 10];
      cell.width = u8[offset + 11];
      cell.hyperlink_id = view.getUint16(offset + 12, true);
      cell.grapheme_len = u8[offset + 14];
      cell.explicit_bg = u8[offset + 15] === 1;
    }
  }

  /** Small buffer for grapheme lookups (reused to avoid allocation) */
  private graphemeBuffer: Uint32Array | null = null;
  private graphemeBufferPtr: number = 0;

  /**
   * Get all codepoints for a grapheme cluster at the given position.
   * For most cells this returns a single codepoint, but for complex scripts
   * (Hindi, emoji with ZWJ, etc.) it returns multiple codepoints.
   * @returns Array of codepoints, or null on error
   */
  getGrapheme(row: number, col: number): number[] | null {
    // Allocate buffer on first use (16 codepoints should be enough for any grapheme)
    if (!this.graphemeBuffer) {
      this.graphemeBufferPtr = this.exports.ghostty_wasm_alloc_u8_array(16 * 4);
      this.graphemeBuffer = new Uint32Array(this.memory.buffer, this.graphemeBufferPtr, 16);
    }

    const count = this.exports.ghostty_web_render_state_get_grapheme(
      this.handle,
      row,
      col,
      this.graphemeBufferPtr,
      16
    );

    if (count < 0) return null;

    // Re-create view in case memory grew
    const view = new Uint32Array(this.memory.buffer, this.graphemeBufferPtr, count);
    return Array.from(view);
  }

  /**
   * Get a string representation of the grapheme at the given position.
   * This properly handles complex scripts like Hindi, emoji with ZWJ, etc.
   */
  getGraphemeString(row: number, col: number): string {
    const codepoints = this.getGrapheme(row, col);
    if (!codepoints || codepoints.length === 0) return ' ';
    return String.fromCodePoint(...codepoints);
  }

  /**
   * Get all codepoints for a grapheme cluster in the scrollback buffer.
   * @param offset Scrollback line offset (0 = oldest)
   * @param col Column index
   * @returns Array of codepoints, or null on error
   */
  getScrollbackGrapheme(offset: number, col: number): number[] | null {
    // Reuse the same buffer as getGrapheme
    if (!this.graphemeBuffer) {
      this.graphemeBufferPtr = this.exports.ghostty_wasm_alloc_u8_array(16 * 4);
      this.graphemeBuffer = new Uint32Array(this.memory.buffer, this.graphemeBufferPtr, 16);
    }

    const count = this.exports.ghostty_web_terminal_get_scrollback_grapheme(
      this.handle,
      offset,
      col,
      this.graphemeBufferPtr,
      16
    );

    if (count < 0) return null;

    // Re-create view in case memory grew
    const view = new Uint32Array(this.memory.buffer, this.graphemeBufferPtr, count);
    return Array.from(view);
  }

  /**
   * Get a string representation of a grapheme in the scrollback buffer.
   */
  getScrollbackGraphemeString(offset: number, col: number): string {
    const codepoints = this.getScrollbackGrapheme(offset, col);
    if (!codepoints || codepoints.length === 0) return ' ';
    return String.fromCodePoint(...codepoints);
  }

  private invalidateBuffers(): void {
    if (this.viewportBufferPtr) {
      this.exports.ghostty_wasm_free_u8_array(this.viewportBufferPtr, this.viewportBufferSize);
      this.viewportBufferPtr = 0;
      this.viewportBufferSize = 0;
    }
    if (this.graphemeBufferPtr) {
      this.exports.ghostty_wasm_free_u8_array(this.graphemeBufferPtr, 16 * 4);
      this.graphemeBufferPtr = 0;
    }
    this.graphemeBuffer = null;
  }
}
