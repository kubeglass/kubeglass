// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Largest Triangle Three Buckets (LTTB) downsampling for time series charts.
 * Preserves visual shape by selecting the point that maximizes the effective
 * area of the triangle formed with its neighbors - human-perception-optimized.
 *
 * @see Sveinn Steinarsson, "Downsampling Time Series for Visual Representation" (2013)
 */

/** Max points per series before LTTB kicks in. */
const DEFAULT_THRESHOLD = 500;

/**
 * Downsample an array of objects with numeric x/y accessors using LTTB.
 * Returns the original array unmodified if length ≤ threshold.
 *
 * @param data       The input data array (not mutated).
 * @param threshold  Target output size (default 500). Must be ≥ 2.
 * @param getX       Accessor for the x (time) value.
 * @param getY       Accessor for the y (metric) value.
 * @returns          Downsampled array of at most `threshold` items.
 */
export function lttbDownsample<T>(
  data: readonly T[],
  threshold: number = DEFAULT_THRESHOLD,
  getX: (d: T) => number,
  getY: (d: T) => number,
): T[] {
  const len = data.length;
  if (threshold >= len || threshold < 2) return data as T[];

  const sampled = new Array<T>(threshold);
  let sampledIdx = 0;

  // Always include first and last points
  const bucketSize = (len - 2) / (threshold - 2);

  // First point
  sampled[sampledIdx++] = data[0]!;

  let prevSelected = 0;

  for (let i = 0; i < threshold - 2; i++) {
    // Calculate the bucket range for the next bucket (avg point)
    const nextBucketStart = Math.floor((i + 1) * bucketSize) + 1;
    const nextBucketEnd = Math.min(Math.floor((i + 2) * bucketSize) + 1, len);

    // Average of next bucket (used as the third point of the triangle)
    let avgX = 0;
    let avgY = 0;
    const nextCount = nextBucketEnd - nextBucketStart;
    for (let j = nextBucketStart; j < nextBucketEnd; j++) {
      avgX += getX(data[j]!);
      avgY += getY(data[j]!);
    }
    avgX /= nextCount;
    avgY /= nextCount;

    // Current bucket range
    const curBucketStart = Math.floor(i * bucketSize) + 1;
    const curBucketEnd = Math.min(Math.floor((i + 1) * bucketSize) + 1, len);

    // Point A - previously selected point
    const ax = getX(data[prevSelected]!);
    const ay = getY(data[prevSelected]!);

    // Find point in current bucket that forms largest triangle area
    let maxArea = -1;
    let maxIdx = curBucketStart;

    for (let j = curBucketStart; j < curBucketEnd; j++) {
      const area = Math.abs(
        (ax - avgX) * (getY(data[j]!) - ay) -
        (ax - getX(data[j]!)) * (avgY - ay),
      );
      if (area > maxArea) {
        maxArea = area;
        maxIdx = j;
      }
    }

    sampled[sampledIdx++] = data[maxIdx]!;
    prevSelected = maxIdx;
  }

  // Last point
  sampled[sampledIdx] = data[len - 1]!;

  return sampled;
}
