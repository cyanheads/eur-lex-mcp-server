/**
 * @fileoverview EuroVoc's broader/narrower hierarchy (`skos:broader`) in CELLAR: the
 * search match on a concept with everything below it, the count of the narrower concepts
 * an exact match leaves out, and the broader concepts and direct narrower counts of a
 * page of concepts.
 * @module services/cellar-sparql/eurovoc-hierarchy
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { BEST_EFFORT_READ_TIMEOUT_MS, isDegradableCellarError } from './cellar-read.js';
import { CellarSparqlService } from './cellar-sparql-service.js';
import type { SparqlBinding } from './types.js';

/**
 * The pattern matching works indexed under the EuroVoc concept `uri`, or with
 * `includeNarrower` under it or any concept below it. A work indexed under several of
 * them matches once per concept, so the query using it groups its rows by CELEX. The
 * path is joined as it stands: listing the concepts in a subselect first took twice as
 * long on a broad concept searched with an author. `uri` must be a safe IRI.
 */
export function eurovocConceptClause(uri: string, includeNarrower: boolean): string {
  return includeNarrower
    ? `?work cdm:work_is_about_concept_eurovoc ?aboutConcept .
      ?aboutConcept skos:broader* <${uri}> .`
    : `?work cdm:work_is_about_concept_eurovoc <${uri}> .`;
}

/** The non-negative integer a binding's count column holds; `undefined` for anything else. */
function countValue(row: SparqlBinding | undefined, column: string): number | undefined {
  const value = CellarSparqlService.bindingValue(row, column);
  return value !== undefined && /^\d+$/.test(value) ? Number(value) : undefined;
}

/** A count of a concept's narrower concepts, running beside a search. */
export interface NarrowerCount extends Disposable {
  /** The count once CELLAR has answered; `undefined` while it has not, or when it failed. */
  readonly value: number | undefined;
}

/**
 * Start counting the distinct concepts below the EuroVoc concept `uri`, at any depth.
 * Nothing waits for it: the caller reads `value` when its own answer is ready, and
 * disposing the count aborts a request still in flight, so it neither delays nor fails
 * that answer. It runs on a context of its own, so it spends none of the call's SPARQL
 * budget. `uri` must be a safe IRI.
 */
export function startNarrowerCount(
  svc: Pick<CellarSparqlService, 'query'>,
  uri: string,
  ctx: Context,
): NarrowerCount {
  const controller = new AbortController();
  const signal = AbortSignal.any([ctx.signal, controller.signal]);
  let value: number | undefined;
  svc
    .query(
      `
SELECT (COUNT(DISTINCT ?narrower) AS ?narrowerCount) WHERE {
  ?narrower skos:broader+ <${uri}> .
}`,
      { ...ctx, signal },
      { timeoutMs: BEST_EFFORT_READ_TIMEOUT_MS },
    )
    .then(
      ([row]) => {
        value = countValue(row, 'narrowerCount');
      },
      (error: unknown) => {
        if (signal.aborted) return;
        ctx.log.warning('Narrower-concept count failed; the search answers without it', {
          concept: uri,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    );
  return {
    get value() {
      return value;
    },
    [Symbol.dispose]: () => controller.abort(),
  };
}

/** Where a EuroVoc concept stands in the hierarchy. */
export interface ConceptPosition {
  /** Its broader concepts, by URI, each with its preferred label in the language read, when it has one. */
  broader: { label?: string; uri: string }[];
  /** Distinct concepts directly below it. */
  narrowerCount: number;
}

/**
 * Read where each concept of `uris` stands in the hierarchy, its broader concepts
 * labelled in `lang`, in one keyed query. Best-effort: `undefined` when CELLAR fails or
 * has not answered in {@link BEST_EFFORT_READ_TIMEOUT_MS}. Caller cancellation and
 * anything that is not a CELLAR failure propagate. No concepts, no query. `uris` must
 * be safe IRIs and `lang` a bare language code.
 */
export async function readConceptPositions(
  svc: Pick<CellarSparqlService, 'query'>,
  uris: readonly string[],
  lang: string,
  ctx: Context,
  deadlineMs: number,
): Promise<Map<string, ConceptPosition> | undefined> {
  const positions = new Map<string, ConceptPosition>();
  if (uris.length === 0) return positions;
  // A shared vocabulary download used a different context, but still spent this caller's time.
  const timeoutMs = Math.min(BEST_EFFORT_READ_TIMEOUT_MS, deadlineMs - Date.now());
  if (timeoutMs <= 0) return;
  let rows: SparqlBinding[];
  try {
    rows = await svc.query(
      `
SELECT ?concept ?broader ?broaderLabel (COUNT(DISTINCT ?narrower) AS ?narrowerCount) WHERE {
  VALUES ?concept { ${uris.map((uri) => `<${uri}>`).join(' ')} }
  OPTIONAL {
    ?concept skos:broader ?broader .
    OPTIONAL {
      ?broader skos:prefLabel ?broaderLabel .
      FILTER(LANG(?broaderLabel) = "${lang}")
    }
  }
  OPTIONAL { ?narrower skos:broader ?concept . }
} GROUP BY ?concept ?broader ?broaderLabel`,
      ctx,
      { timeoutMs },
    );
  } catch (error) {
    if (!isDegradableCellarError(error, ctx.signal)) throw error;
    ctx.log.warning('EuroVoc hierarchy read failed; serving the concepts without it', {
      concepts: uris.length,
      error: error.message,
    });
    return;
  }
  for (const row of rows) {
    const concept = CellarSparqlService.bindingValue(row, 'concept');
    const narrowerCount = countValue(row, 'narrowerCount');
    if (!concept || narrowerCount === undefined) continue;
    let position = positions.get(concept);
    if (!position) {
      position = { broader: [], narrowerCount };
      positions.set(concept, position);
    }
    const uri = CellarSparqlService.bindingValue(row, 'broader');
    if (!uri) continue;
    const label = CellarSparqlService.bindingValue(row, 'broaderLabel');
    position.broader.push({ uri, ...(label ? { label } : {}) });
  }
  return positions;
}
