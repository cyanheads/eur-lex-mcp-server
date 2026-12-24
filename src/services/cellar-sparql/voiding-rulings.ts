/**
 * @fileoverview The rulings that annulled an act or declared it invalid (#256), each with
 * the provisions CELLAR records it voiding and any appellate rulings that set an annulling
 * ruling aside (#265). eurlex_get_document and the eurlex://document resource read them for
 * a work that is not case law, as columns of the core query each already sends, so they
 * arrive with the metadata or the read fails as it did without them: an absent field always
 * means CELLAR records no such ruling. A ruling's own fate is read by case-law-facts.ts.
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
  /** Appellate rulings CELLAR records as setting this annulling ruling aside (#265), sorted; absent when none. */
  setAsideBy?: string[];
}

/** An annulling ruling paired with the appellate ruling(s) that set it aside (#265). */
export interface SetAsideVoidingRuling {
  ruling: string;
  set_aside_by: string[];
}

/** The rulings against an act by kind, each list sorted; a kind CELLAR records none of is absent. */
export type VoidingRulings = { [F in VoidingField]?: VoidingRuling[] };

/** Metadata fields reported on both reads of an act. */
export interface VoidingRulingFields {
  declared_invalid_by?: string[];
  declared_void_by?: string[];
  declared_void_by_set_aside?: SetAsideVoidingRuling[];
}

/**
 * The aggregates {@link voidingRulingsPattern} fills: `?voidingRulings` (`field ruling provision`
 * per provision) and `?voidingSetAside` (`ruling setAside` per appellate set-aside edge, #265),
 * kept separate so spaces inside provision designators (`AR 02 PTC)`) never collide with
 * set-aside CELEXes.
 */
export const VOIDING_RULINGS_SELECT =
  '(GROUP_CONCAT(DISTINCT ?voidingRuling; separator="\\n") AS ?voidingRulings) (GROUP_CONCAT(DISTINCT ?voidingSetAside; separator="\\n") AS ?voidingSetAside)';

/**
 * The `OPTIONAL` binding `?voidingRuling` for each ruling against `actWork` and each
 * provision its edge's axioms name, plus `?voidingSetAside` for any appellate ruling that
 * set aside an annulling ruling (#265). CELLAR records both edges from the ruling alone,
 * and at most 32 of these rows on one act (2026-12-21).
 */
export function voidingRulingsPattern(actWork: string): string {
  const act = `<${actWork}>`;
  const arms = Object.entries(VOIDING_EDGES).map(([field, edge]) => {
    const setAside =
      field === 'declared_void_by'
        ? `
      OPTIONAL {
        ?setAsideRuling ${VOIDING_EDGES.declared_void_by} ?ruling .
        OPTIONAL { ?setAsideRuling cdm:resource_legal_id_celex ?setAsideCelex . }
      }`
        : '';
    return `{
      ?ruling ${edge} ${act} .
      BIND("${field}" AS ?voidingField)
      OPTIONAL { ${locationAxiom('?voidingAxiom', '?ruling', edge, act, '?voidedProvision')} }${setAside}
    }`;
  });
  return `
  OPTIONAL {
    ${arms.join(' UNION ')}
    OPTIONAL { ?ruling cdm:resource_legal_id_celex ?rulingCelex . }
    BIND(CONCAT(?voidingField, " ", COALESCE(STR(?rulingCelex), STR(?ruling)), " ", COALESCE(STR(?voidedProvision), "")) AS ?voidingRuling)
    BIND(IF(BOUND(?setAsideRuling), CONCAT(COALESCE(STR(?rulingCelex), STR(?ruling)), " ", COALESCE(STR(?setAsideCelex), STR(?setAsideRuling))), "") AS ?voidingSetAside)
  }`;
}

/** The rulings in a row that carries {@link VOIDING_RULINGS_SELECT}. */
export function readVoidingRulings(binding: SparqlBinding | undefined): VoidingRulings {
  const lines = (CellarSparqlService.bindingValue(binding, 'voidingRulings') ?? '').split('\n');
  const setAsideLines = (CellarSparqlService.bindingValue(binding, 'voidingSetAside') ?? '').split(
    '\n',
  );
  const setAsideByRuling = new Map<string, Set<string>>();
  for (const line of setAsideLines) {
    const [ruling, setAside] = line.split(' ');
    if (!ruling || !setAside) continue;
    const setAsides = setAsideByRuling.get(ruling) ?? new Set();
    setAsideByRuling.set(ruling, setAsides);
    setAsides.add(setAside);
  }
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
      .map(([ruling, provisions]) => {
        const setAside = field === 'declared_void_by' ? setAsideByRuling.get(ruling) : undefined;
        return {
          ruling,
          provisions: [...provisions].sort(),
          ...(setAside && setAside.size > 0 ? { setAsideBy: [...setAside].sort() } : {}),
        };
      })
      .sort((a, b) => (a.ruling < b.ruling ? -1 : 1));
  }
  return rulings;
}

/** The rulings of each kind by CELEX alone, plus any appellate set-asides, as both reads of an act report them. */
export function voidingRulingFields(rulings: VoidingRulings): VoidingRulingFields {
  const fields: VoidingRulingFields = Object.fromEntries(
    Object.entries(rulings).map(([field, list]) => [field, list.map(({ ruling }) => ruling)]),
  );
  const setAside = (rulings.declared_void_by ?? [])
    .filter((entry): entry is VoidingRuling & { setAsideBy: string[] } =>
      Boolean(entry.setAsideBy?.length),
    )
    .map(({ ruling, setAsideBy }) => ({ ruling, set_aside_by: setAsideBy }));
  if (setAside.length > 0) fields.declared_void_by_set_aside = setAside;
  return fields;
}
