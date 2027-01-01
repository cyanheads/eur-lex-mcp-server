/**
 * @fileoverview CELLAR's in-force flag of a work, read beside its identity by the
 * CELEX, ECLI, and ELI lookups and by a search page's work resolution.
 * @module services/cellar-sparql/in-force
 */

import { CellarSparqlService } from './cellar-sparql-service.js';
import { qualifyingEndPattern } from './end-dates.js';
import type { SparqlBinding } from './types.js';

/** The variables {@link IN_FORCE_PATTERNS} bind. */
export const IN_FORCE_VARIABLES = ['?inForce', '?baseInForce', '?endDate', '?baseEnd'] as const;

/**
 * Bind the in-force flag of `?work` and, for a consolidated text, its base act's:
 * CELLAR flags no consolidated text itself, and eurlex_get_document reports the base
 * act's. Several qualifying dates can bind on one work. Resolve the work before
 * taking its latest date so a copy cannot contribute another act's end.
 */
export const IN_FORCE_PATTERNS = [
  'OPTIONAL { ?work cdm:resource_legal_in-force ?inForce . }',
  `OPTIONAL { ${qualifyingEndPattern('?work', '?endDate')} }`,
  `OPTIONAL {
    ?work cdm:act_consolidated_based_on_resource_legal ?inForceBase .
    ?inForceBase cdm:resource_legal_in-force ?baseInForce .
    OPTIONAL { ${qualifyingEndPattern('?inForceBase', '?baseEnd')} }
  }`,
] as const;

/** One future end for lookup and search, from the same work as the flag. */
export function readFutureEnd(
  rows: readonly SparqlBinding[],
  inForce: boolean | undefined,
  today: string,
): string | undefined {
  if (!inForce) return;
  let latest = today;
  for (const row of rows) {
    const day = CellarSparqlService.bindingValue(
      row,
      row.baseInForce ? 'baseEnd' : 'endDate',
    )?.slice(0, 10);
    if (day && day > latest) latest = day;
  }
  return latest === today ? undefined : latest;
}

/**
 * The flag the rows of one work carry, whatever their order. `undefined` when CELLAR
 * records none, which is most works and never means "not in force", or flags the work
 * both ways.
 */
export function readInForce(rows: readonly SparqlBinding[]): boolean | undefined {
  const flags = new Set(
    rows.map((row) =>
      CellarSparqlService.parseBoolean(
        CellarSparqlService.bindingValue(row, 'baseInForce') ??
          CellarSparqlService.bindingValue(row, 'inForce'),
      ),
    ),
  );
  return flags.size === 1 ? [...flags][0] : undefined;
}
