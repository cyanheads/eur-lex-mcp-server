/**
 * @fileoverview The rulings that annulled an act or declared it invalid (#256), each with
 * the provisions CELLAR records it voiding. eurlex_get_document and the eurlex://document
 * resource read them for a work that is not case law, as a column of the core query each
 * already sends, so they arrive with the metadata or the read fails as it did without
 * them: an absent field always means CELLAR records no such ruling. A ruling's own fate is
 * read by case-law-facts.ts.
 * @module services/cellar-sparql/voiding-rulings
 */

import { CellarSparqlService } from './cellar-sparql-service.js';
import { compactProvision, locationAxiom } from './relation-traversal.js';
import type { SparqlBinding } from './types.js';

/** The edge from ruling to act behind each field: annulment, and invalidity on a preliminary reference. */
const VOIDING_EDGES = {
  declared_void_by: 'cdm:case-law_declares_void_resource_legal',
  declared_invalid_by: 'cdm:case-law_declares_void_by_preliminary_ruling_resource_legal',
} as const;

type VoidingField = keyof typeof VOIDING_EDGES;

/** One ruling against an act. */
export interface VoidingRuling {
  /** The designators CELLAR records, written as relation rows write them (`A05P2`), sorted; empty when it records none. */
  provisions: string[];
  /** Its CELEX, or its work URI when it carries none. */
  ruling: string;
}

/** The rulings against an act by kind, each list sorted; a kind CELLAR records none of is absent. */
export type VoidingRulings = { [F in VoidingField]?: VoidingRuling[] };

/** The aggregate {@link voidingRulingsPattern} fills: a line `field ruling provision` per provision. */
export const VOIDING_RULINGS_SELECT =
  '(GROUP_CONCAT(DISTINCT ?voidingRuling; separator="\\n") AS ?voidingRulings)';

/**
 * The `OPTIONAL` binding `?voidingRuling` for each ruling against `actWork` and each
 * provision its edge's axioms name. CELLAR records both edges from the ruling alone, and
 * at most 32 of these rows on one act (2026-12-21).
 */
export function voidingRulingsPattern(actWork: string): string {
  const act = `<${actWork}>`;
  const arms = Object.entries(VOIDING_EDGES).map(
    ([field, edge]) => `{
      ?ruling ${edge} ${act} .
      BIND("${field}" AS ?voidingField)
      OPTIONAL { ${locationAxiom('?voidingAxiom', '?ruling', edge, act, '?voidedProvision')} }
    }`,
  );
  return `
  OPTIONAL {
    ${arms.join(' UNION ')}
    OPTIONAL { ?ruling cdm:resource_legal_id_celex ?rulingCelex . }
    BIND(CONCAT(?voidingField, " ", COALESCE(STR(?rulingCelex), STR(?ruling)), " ", COALESCE(STR(?voidedProvision), "")) AS ?voidingRuling)
  }`;
}

/** The rulings in a row that carries {@link VOIDING_RULINGS_SELECT}. */
export function readVoidingRulings(binding: SparqlBinding | undefined): VoidingRulings {
  const lines = (CellarSparqlService.bindingValue(binding, 'voidingRulings') ?? '').split('\n');
  const rulings: VoidingRulings = {};
  for (const field of Object.keys(VOIDING_EDGES) as VoidingField[]) {
    const provisionsByRuling = new Map<string, Set<string>>();
    for (const line of lines) {
      const [lineField, ruling, ...provision] = line.split(' ');
      if (lineField !== field || !ruling) continue;
      const provisions = provisionsByRuling.get(ruling) ?? new Set();
      provisionsByRuling.set(ruling, provisions);
      const designator = compactProvision(provision.join(' '));
      if (designator) provisions.add(designator);
    }
    if (provisionsByRuling.size === 0) continue;
    rulings[field] = [...provisionsByRuling]
      .map(([ruling, provisions]) => ({ ruling, provisions: [...provisions].sort() }))
      .sort((a, b) => (a.ruling < b.ruling ? -1 : 1));
  }
  return rulings;
}

/** The rulings of each kind by CELEX alone, as both reads of an act report them. */
export function voidingRulingFields(rulings: VoidingRulings): {
  [F in VoidingField]?: string[];
} {
  return Object.fromEntries(
    Object.entries(rulings).map(([field, list]) => [field, list.map(({ ruling }) => ruling)]),
  );
}
