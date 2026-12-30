/**
 * @fileoverview Read one search page's legal bases without multiplying its page rows.
 * @module services/cellar-sparql/legal-bases
 */
import type { Context } from '@cyanheads/mcp-ts-core';
import { BEST_EFFORT_READ_TIMEOUT_MS, isDegradableCellarError } from './cellar-read.js';
import type { CellarSparqlService } from './cellar-sparql-service.js';
import { isSafeSparqlIri } from './eli-resolution.js';
import { queryRequestChunks } from './request-chunks.js';
import type { SparqlBinding } from './types.js';

/**
 * Keep one row even for works without a legal basis. Join the source CELEX directly:
 * a missing identifier on a basis calls for its URI, while a missing identifier on
 * the source signals a partial replica. A failed batch leaves the whole field unread.
 */
export async function fetchLegalBases(
  svc: Pick<CellarSparqlService, 'query'>,
  actWorks: readonly string[],
  ctx: Context,
) {
  // Only positive source evidence clears a work, even if the replica drops its row entirely.
  const partialWorks = new Set(actWorks);
  const works = [...partialWorks].filter(isSafeSparqlIri);
  let rows: SparqlBinding[];
  try {
    rows = await queryRequestChunks(
      svc,
      works,
      (chunk) => `
SELECT DISTINCT ?actWork ?ownCelex ?legalBasis ?basisCelex WHERE {
  VALUES ?actWork { ${chunk.map((uri) => `<${uri}>`).join(' ')} }
  OPTIONAL { ?actWork cdm:resource_legal_id_celex ?ownCelex . }
  OPTIONAL {
    ?actWork cdm:resource_legal_based_on_resource_legal ?legalBasis .
    OPTIONAL { ?legalBasis cdm:resource_legal_id_celex ?basisCelex . }
  }
}`,
      ctx,
      { timeoutMs: BEST_EFFORT_READ_TIMEOUT_MS },
    );
  } catch (error) {
    if (!isDegradableCellarError(error, ctx.signal)) throw error;
    ctx.log.warning('CELLAR did not answer the legal basis lookup', { workCount: works.length });
    return { kind: 'unread' } as const;
  }

  const basesByWork = new Map<string, string[]>();
  for (const [work, bindings] of Map.groupBy(rows, (row) => row.actWork?.value)) {
    if (!work) continue;
    if (bindings.some((row) => row.ownCelex?.value)) partialWorks.delete(work);
    const bases = new Set(
      bindings.flatMap((row) => row.basisCelex?.value ?? row.legalBasis?.value ?? []),
    );
    if (bases.size) basesByWork.set(work, [...bases].sort());
  }
  return { kind: 'read', basesByWork, partialWorks } as const;
}
