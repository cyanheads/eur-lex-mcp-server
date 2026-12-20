/**
 * @fileoverview UTF-16 offsets for bounded text slices.
 * @module utils/code-point-boundary
 */

/** Back up one code unit only if the cut separates a surrogate pair. */
export function codePointBoundary(text: string, offset: number): number {
  const previous = text.codePointAt(offset - 1);
  return previous !== undefined && previous > 0xffff ? offset - 1 : offset;
}
