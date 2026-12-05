import { describe, expect, test } from 'bun:test';
import { adjustTextContrast, contrastRatio, normalizeContrastRatio } from './render-colors';

describe('minimum text contrast', () => {
  test('uses WCAG sRGB luminance', () => {
    expect(contrastRatio(0, 0xffffff)).toBe(21);
    expect(contrastRatio(0x778693, 0x101a21)).toBeCloseTo(4.71, 2);
    expect(contrastRatio(0x101a21, 0x778693)).toBe(contrastRatio(0x778693, 0x101a21));
  });

  test('leaves readable colors alone and adjusts dark and light text', () => {
    expect(adjustTextContrast(0x778693, 0x101a21, 4.5, false)).toBeUndefined();
    expect(adjustTextContrast(0x111111, 0x101a21, 1, false)).toBeUndefined();
    for (const [fg, bg] of [
      [0x222121, 0x101a21],
      [0xdddddd, 0xffffff],
    ]) {
      const adjusted = adjustTextContrast(fg, bg, 4.5, false);
      expect(adjusted).toBeDefined();
      expect(contrastRatio(adjusted!, bg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(adjusted!, bg)).toBeLessThan(4.6);
    }
  });

  test('compares displayed faint ink to half the normal target', () => {
    const bg = 0x101a21;
    const original = 0x778693;
    const faint = adjustTextContrast(original, bg, 4.5, true);
    expect(faint).toBeDefined();
    expect(contrastRatio(faint!, bg)).toBeGreaterThanOrEqual(2.25);
    expect(contrastRatio(faint!, bg)).toBeLessThan(2.3);
    expect(adjustTextContrast(0xffffff, bg, 4.5, true)).toBeUndefined();
  });

  test('chooses the best attainable contrast and clamps options', () => {
    expect(adjustTextContrast(0x777777, 0x777777, 21, false)).toBe(0);
    expect(normalizeContrastRatio(32)).toBe(21);
    expect(normalizeContrastRatio(0)).toBe(1);
    expect(normalizeContrastRatio(Number.NaN)).toBe(1);
  });
});
