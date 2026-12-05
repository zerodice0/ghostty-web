const CHANNEL_MAX = 255;
const LINEAR_CHANNEL = Array.from({ length: 256 }, (_, channel) => {
  const s = channel / CHANNEL_MAX;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
});

export const FAINT_OPACITY = 0.5;

export function normalizeContrastRatio(value: number): number {
  return Number.isFinite(value) ? Math.max(1, Math.min(21, value)) : 1;
}

export function packRgb(r: number, g: number, b: number): number {
  return (r << 16) | (g << 8) | b;
}

export function rgbCss(rgb: number): string {
  return `#${rgb.toString(16).padStart(6, '0')}`;
}

// Canvas serializes opaque sRGB colors as six-digit hex. Don't guess the visible
// color of a translucent theme background: it depends on what's behind the canvas.
export function parseCanvasRgb(css: string): number | undefined {
  return /^#[0-9a-f]{6}$/i.test(css) ? Number.parseInt(css.slice(1), 16) : undefined;
}

function luminance(color: number): number {
  return (
    LINEAR_CHANNEL[color >>> 16] * 0.2126 +
    LINEAR_CHANNEL[(color >>> 8) & 255] * 0.7152 +
    LINEAR_CHANNEL[color & 255] * 0.0722
  );
}

function luminanceContrast(a: number, b: number): number {
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

export function contrastRatio(a: number, b: number): number {
  return luminanceContrast(luminance(a), luminance(b));
}

function mix(from: number, to: number, amount: number): number {
  const channel = (shift: number) => {
    const a = (from >>> shift) & 255;
    const b = (to >>> shift) & 255;
    return Math.round(a + (b - a) * amount);
  };
  return packRgb(channel(16), channel(8), channel(0));
}

/** Return an opaque correction only when the displayed (composited) ink misses the target. */
export function adjustTextContrast(
  foreground: number,
  background: number,
  minimumRatio: number,
  faint: boolean
): number | undefined {
  const target = faint ? minimumRatio * FAINT_OPACITY : minimumRatio;
  if (target <= 1) return undefined;
  const ink = faint ? mix(background, foreground, FAINT_OPACITY) : foreground;
  const bgLum = luminance(background);
  const inkLum = luminance(ink);
  if (luminanceContrast(inkLum, bgLum) >= target) return undefined;

  // Keep the original contrast polarity when possible. If neither extreme can
  // satisfy the request, use whichever one gives the highest attainable contrast.
  const preferred = inkLum >= bgLum ? 0xffffff : 0;
  const alternative = preferred ^ 0xffffff;
  const preferredRatio = contrastRatio(preferred, background);
  const alternativeRatio = contrastRatio(alternative, background);
  const extreme =
    preferredRatio >= target || preferredRatio >= alternativeRatio ? preferred : alternative;
  if (Math.max(preferredRatio, alternativeRatio) < target) return extreme;

  let low = 0;
  let high = 1;
  let result = extreme;
  for (let i = 0; i < 10; i++) {
    const mid = (low + high) / 2;
    const candidate = mix(ink, extreme, mid);
    if (luminanceContrast(luminance(candidate), bgLum) >= target) {
      high = mid;
      result = candidate;
    } else {
      low = mid;
    }
  }
  return result;
}
