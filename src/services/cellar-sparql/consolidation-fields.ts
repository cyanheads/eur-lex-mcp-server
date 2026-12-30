/** @fileoverview Current consolidation metadata for document tool and resource responses. */
import type { ConsolidationContext } from './relation-traversal.js';

/**
 * Describe the text served. A redirect serves the current version itself.
 * A future-dated text is newer than the version in effect and isn't superseded either.
 */
export function consolidationFields(
  servedCelex: string,
  { current, requestedAsOf }: ConsolidationContext,
) {
  if (!current) return {};
  return {
    is_superseded:
      servedCelex !== current.celex && !(requestedAsOf && requestedAsOf > current.asOf),
    current_consolidated_celex: current.celex,
    consolidated_as_of: current.asOf,
  };
}
