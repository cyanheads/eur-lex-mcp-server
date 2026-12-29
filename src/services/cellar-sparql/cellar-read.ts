/** @fileoverview Shared CELLAR request bounds and failure handling for optional reads. */
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';

/**
 * True when an error from a best-effort follow-up query is a CELLAR failure that may
 * degrade cleanly rather than ending the call (never a caller abort, `RequestCancelled`,
 * or non-`McpError`).
 */
export function isDegradableCellarError(error: unknown, signal: AbortSignal): error is McpError {
  return (
    !signal.aborted && error instanceof McpError && error.code !== JsonRpcErrorCode.RequestCancelled
  );
}

/**
 * The deadline of a best-effort keyed read eurlex_get_document sends beside or after its
 * main answer (the corrigenda, the unmerged amending acts, the languages on a body
 * miss), every attempt and backoff together, inside the call's budget. Each is one
 * keyed lookup that answers in well under a second (REACH's and the CRR's corrigenda and
 * amending acts in 0.16–0.27 s), so a CELLAR that has not answered by then leaves the
 * read's gap disclosed rather than holding a ready answer for the whole budget, and a
 * read that follows it keeps the rest of that budget.
 */
export const BEST_EFFORT_READ_TIMEOUT_MS = 10_000;

/**
 * The longest source CELEX and work URI a traversal is sent for, and the longest
 * keyword the search tools look up as a whole CELEX. No CELLAR work holds a longer
 * one — its longest CELEX has 27 characters, its work URIs 82 (2026-11-14) — and every
 * query built from them stays within CELLAR's request limit, the keyword's family
 * lookup split across requests.
 */
export const SOURCE_CELEX_MAX_LENGTH = 100;
export const SOURCE_WORK_URI_MAX_LENGTH = 256;
