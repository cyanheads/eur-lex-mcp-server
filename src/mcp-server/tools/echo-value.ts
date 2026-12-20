/**
 * @fileoverview Bounds a caller-supplied value quoted back in a notice or error
 * message, so an oversized input cannot inflate the response that echoes it.
 * @module mcp-server/tools/echo-value
 */

import { codePointBoundary } from '@/utils/code-point-boundary.js';

/** Longest echo kept whole: every CELEX and CELLAR work URI fits, and a title phrase stays readable. */
const MAX_ECHO_LENGTH = 100;

/**
 * True for a control character other than tab and line feed, or a bidirectional
 * formatting character (a mark, embedding, override, or isolate): in an echo it would
 * act on a terminal or reorder the text around it rather than read as the caller's
 * input.
 */
function isUnsafeInEcho(codePoint: number): boolean {
  return (
    (codePoint < 0x20 && codePoint !== 0x09 && codePoint !== 0x0a) ||
    (codePoint >= 0x7f && codePoint <= 0x9f) ||
    codePoint === 0x061c ||
    codePoint === 0x200e ||
    codePoint === 0x200f ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2066 && codePoint <= 0x2069)
  );
}

/**
 * Whole code points within {@link MAX_ECHO_LENGTH} UTF-16 units, then an
 * ellipsis, with each character {@link isUnsafeInEcho} flags written as a visible
 * `\u{…}` escape.
 */
export function echoValue(value: string): string {
  const cut =
    value.length > MAX_ECHO_LENGTH
      ? `${value.slice(0, codePointBoundary(value, MAX_ECHO_LENGTH))}…`
      : value;
  let echoed = '';
  for (const char of cut) {
    const codePoint = char.codePointAt(0) ?? 0;
    echoed += isUnsafeInEcho(codePoint) ? `\\u{${codePoint.toString(16).toUpperCase()}}` : char;
  }
  return echoed;
}
