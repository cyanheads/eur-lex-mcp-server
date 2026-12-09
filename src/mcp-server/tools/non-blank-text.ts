/**
 * @fileoverview Required text inputs that must name something (#223): trimmed, and
 * refused at parse when nothing is left or nothing left is visible.
 * @module mcp-server/tools/non-blank-text
 */

import { z } from '@cyanheads/mcp-ts-core';

/**
 * A visible character: one outside whitespace (`\s`, the set `trim()` strips), the
 * controls (`Cc`), the format characters (`Cf`: the zero-width space and joiners, the
 * word joiner, bidi marks, the soft hyphen, tag characters), and the separators (`Z`).
 */
const VISIBLE_CHARACTER = /[^\s\p{Cc}\p{Cf}\p{Z}]/u;

/**
 * A required string input that names something: trimmed, then refused at parse with
 * `message` when nothing is left or nothing left is visible — a value of zero-width
 * spaces or controls alone, which `trim()` keeps. A value holding a visible character
 * passes trimmed, any invisible character within it kept.
 *
 * `tools/list` advertises it as `{"type":"string","minLength":1}`, as for
 * `.trim().min(1)` alone: JSON Schema output omits a refinement. `min` aborts on
 * failure, so an empty value carries its one issue, not a second from the refinement.
 */
export function nonBlankText(message: string) {
  return z
    .string()
    .trim()
    .min(1, { message, abort: true })
    .refine((value) => VISIBLE_CHARACTER.test(value), { message });
}
