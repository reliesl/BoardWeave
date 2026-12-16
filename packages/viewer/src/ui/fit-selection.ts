import type { BBoxLike } from '../core/render/layers';

export interface FitSelectionOptions {
  /** CSS-pixel margin on each edge; finite and nonnegative. Default 40. */
  margin?: number;
  /** Maximum CSS pixels per rendered world unit (not a zoom percentage).
   * Default 8; supported range 0.002..400, matching the camera. */
  maxScale?: number;
}

export type FitSelectionResult = {
  applied: true;
  /** Union of the valid selected world-space bounds, before zero-extent fallback. */
  bounds: BBoxLike;
  scale: number;
  center: { x: number; y: number };
  selectedCount: number;
  fittedCount: number;
  skippedCount: number;
} | {
  applied: false;
  reason: 'no-selection' | 'hidden-selection' | 'invalid-bounds' | 'invalid-options'
    | 'invalid-viewport' | 'scale-out-of-range';
};

/** Pure calculation; never changes the camera. Missing/nonfinite/inverted bounds
 * are skipped. Zero width/height uses one world unit for scale calculation only.
 * A result below the camera's minimum is rejected rather than silently cropped. */
export function calculateSelectionFit(
  boxes: readonly (BBoxLike | undefined)[],
  width: number,
  height: number,
  options: FitSelectionOptions = {},
): FitSelectionResult {
  if (!boxes.length) return { applied: false, reason: 'no-selection' };
  if (!options || typeof options !== 'object') return { applied: false, reason: 'invalid-options' };
  const { margin = 40, maxScale = 8 } = options;
  if (!Number.isFinite(margin) || margin < 0 || !Number.isFinite(maxScale)
    || maxScale < 0.002 || maxScale > 400) return { applied: false, reason: 'invalid-options' };
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 2 * margin || height <= 2 * margin) {
    return { applied: false, reason: 'invalid-viewport' };
  }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, fittedCount = 0;
  for (const b of boxes) {
    if (!b || ![b.minX, b.minY, b.maxX, b.maxY].every(Number.isFinite)
      || b.maxX < b.minX || b.maxY < b.minY) continue;
    minX = Math.min(minX, b.minX); minY = Math.min(minY, b.minY);
    maxX = Math.max(maxX, b.maxX); maxY = Math.max(maxY, b.maxY);
    fittedCount++;
  }
  if (!fittedCount) return { applied: false, reason: 'invalid-bounds' };
  const bw = maxX - minX, bh = maxY - minY;
  const x = minX / 2 + maxX / 2, y = minY / 2 + maxY / 2;
  if (![bw, bh, x, y].every(Number.isFinite)) return { applied: false, reason: 'invalid-bounds' };
  const scale = Math.min(maxScale, (width - margin * 2) / Math.max(1, bw), (height - margin * 2) / Math.max(1, bh));
  if (!Number.isFinite(scale) || scale < 0.002) return { applied: false, reason: 'scale-out-of-range' };
  // Protect the downstream camera translation as well as the input bounds.
  if (!Number.isFinite(width / 2 - x * scale) || !Number.isFinite(height / 2 - y * scale)) {
    return { applied: false, reason: 'invalid-bounds' };
  }
  return { applied: true, bounds: { minX, minY, maxX, maxY }, scale,
    center: { x, y }, selectedCount: boxes.length, fittedCount, skippedCount: boxes.length - fittedCount };
}
