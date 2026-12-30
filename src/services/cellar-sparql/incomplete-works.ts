/**
 * @fileoverview Evidence of linked works a CELLAR replica has not identified (#322).
 * @module services/cellar-sparql/incomplete-works
 */

import type { SparqlBinding } from './types.js';

/** Keep a missing identifier distinct from a legitimate undated work or a dated work without CELEX. */
export const INCOMPLETE_WORK = `FILTER NOT EXISTS { ?incompleteWork cdm:resource_legal_id_celex ?_identifier }
      FILTER NOT EXISTS { ?incompleteWork cdm:work_date_document ?_documentDate }`;

/** Read the evidence outside the page, on the same replica even when the page is empty. */
export function withIncompleteWorks(query: string, edge: string): string {
  return `SELECT * WHERE {
  { ${query} }
  UNION {
    SELECT DISTINCT ?incompleteWork WHERE {
      ${edge}
      ${INCOMPLETE_WORK}
    }
  }
}`;
}

/** Name the evidence without inferring a CELEX, effective date or consolidation status. */
export function incompleteWorksNotice(relation: string, rows: SparqlBinding[]): string | undefined {
  const works = new Set<string>();
  for (const row of rows) {
    if (row.incompleteWork) works.add(row.incompleteWork.value);
  }
  if (works.size === 0) return;
  return `CELLAR links these works under ${relation} without a CELEX or document date: ${[...works].sort().join(', ')}. The list may be incomplete. Retry later.`;
}
