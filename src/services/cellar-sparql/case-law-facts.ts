/**
 * @fileoverview The facts CELLAR records on a case-law work — judgment, order, or AG
 * opinion: the countries it originates in, its procedure types with their outcomes,
 * its subject matter, its procedure languages, the appeals brought against it, and the
 * rulings that declared it void or confirmed it (#237). Read for resolved works, since
 * a CELEX's `do_not_index` copy carries none of them. eurlex_get_cases (each row) and
 * eurlex_get_document (a case-law work) read every fact, and eurlex_get_relations the
 * countries and procedure types of its sector-6 rows (#243), all through one reader.
 * @module services/cellar-sparql/case-law-facts
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { EURLEX_LANGUAGE_BY_AUTHORITY_CODE } from '@/services/eurlex-content/eurlex-content-service.js';
import { isProvisionalData } from './cdm-labels.js';
import { CellarSparqlService } from './cellar-sparql-service.js';
import { isSafeSparqlIri } from './eli-resolution.js';
import { queryRequestChunks } from './request-chunks.js';

/** One fact's `UNION` arm and how a row of it reads. */
interface FactArm {
  /** The triple that binds `?code`, one recorded value of the fact, to `?work`. */
  edge: string;
  /** Patterns after the arm's `BIND` that bind `?label`, each opening its own line. */
  label?: string;
  /** The value a row reports, from its `?code` and `?label`. */
  value(code: string, label: string | undefined): string;
}

/** The last path segment of an authority URI: its code as CELLAR stores it (`ANNU%3DOB`). */
function authorityCode(uri: string): string {
  return uri.slice(uri.lastIndexOf('/') + 1);
}

/** The value's English label; with none, its authority code, so no recorded value is dropped. */
const labelOrCode = (code: string, label: string | undefined) => label ?? authorityCode(code);

const ENGLISH_LABEL =
  '\n    OPTIONAL { ?code skos:prefLabel ?label . FILTER(LANG(?label) = "en") }';

/** The namespace of CELLAR's case URIs, each named by its case number (`…/case/C-413%2F14%20P`). */
const CASE_NAMESPACE = 'http://publications.europa.eu/resource/case/';

/**
 * The case number an appeal object names, percent-decoded: `C-413%2F14%20P` reads
 * `C-413/14 P`. CELLAR records an appeal as a `cdm:case_court` dossier whose `owl:sameAs`
 * alias is its case URI (the `?label` the arm joins), or as that case URI alone, which
 * holds no triples (2026-12-18: 1,873 and 2,202 of 4,075 objects; every case number
 * escapes "/" as %2F, and spaces and parentheses where it has them). A case number that
 * does not decode is reported as stored, and an object outside the case namespace with
 * no alias in it as its own URI, so no recorded appeal is dropped or guessed at.
 */
function appealCaseNumber(code: string, label: string | undefined): string {
  const caseUri = label ?? code;
  if (!caseUri.startsWith(CASE_NAMESPACE)) return caseUri;
  const stored = caseUri.slice(CASE_NAMESPACE.length);
  try {
    return decodeURIComponent(stored);
  } catch {
    return stored;
  }
}

/** The ruling's CELEX, joined as `?label`; a ruling with none is listed by its work URI. */
const RULING_CELEX = '\n    OPTIONAL { ?code cdm:resource_legal_id_celex ?label . }';
const celexOrWork = (code: string, label: string | undefined) => label ?? code;

/**
 * Every fact, keyed by the field it fills, in the order a work's entry lists them and
 * the query's arms run. A fact is added by one entry: its edge, any label patterns,
 * and its value reader.
 */
const FACT_ARMS = {
  /** ISO 3166-1 alpha-3 codes. */
  countries: {
    edge: '?work cdm:case-law_originates_in_country ?code .',
    value: authorityCode,
  },
  /** English `fd_100` labels, outcome included. */
  procedure_types: {
    edge: '?work cdm:case-law_has_type_procedure_concept_type_procedure ?code .',
    label: ENGLISH_LABEL,
    value: labelOrCode,
  },
  /** English case-law subject-matter labels. */
  subjects: {
    edge: '?work cdm:case-law_is-about_case-law-subject-matter ?code .',
    label: ENGLISH_LABEL,
    value: labelOrCode,
  },
  /** EUR-Lex two-letter language codes; a language with none reports its authority code. */
  procedure_languages: {
    edge: '?work cdm:case-law_uses_procedure_language ?code .',
    value: (code) => {
      const authority = authorityCode(code);
      return EURLEX_LANGUAGE_BY_AUTHORITY_CODE.get(authority) ?? authority;
    },
  },
  /** Case numbers of the appeals brought against the ruling (`C-413/14 P`). */
  appeals: {
    edge: '?work cdm:case-law_subject_to_appeal_in_case_court ?code .',
    label: `\n    OPTIONAL { ?code <http://www.w3.org/2002/07/owl#sameAs> ?label . FILTER(STRSTARTS(STR(?label), "${CASE_NAMESPACE}")) }`,
    value: appealCaseNumber,
  },
  /**
   * CELEX of the rulings that declared this one void, setting it aside. CELLAR records
   * this edge and confirmed_by's from the deciding ruling alone, so each arm reads the
   * edge backward from the work.
   */
  declared_void_by: {
    edge: '?code cdm:case-law_declares_void_resource_legal ?work .',
    label: RULING_CELEX,
    value: celexOrWork,
  },
  /** CELEX of the rulings that dismissed an appeal or action against this one, leaving it standing. */
  confirmed_by: {
    edge: '?code cdm:case-law_confirms_resource_legal ?work .',
    label: RULING_CELEX,
    value: celexOrWork,
  },
} satisfies Record<string, FactArm>;

/** A fact CELLAR records on case law, bound as `?fact` by its arm. */
export type CaseLawFact = keyof typeof FACT_ARMS;

/** The case-law facts of one work: each a sorted list, absent when CELLAR records none. */
export type CaseLawFacts = { [F in CaseLawFact]?: string[] };

/** Every {@link CaseLawFact}, in the order a work's entry lists them. */
export const CASE_LAW_FACTS = Object.keys(FACT_ARMS) as readonly CaseLawFact[];

/** The facts query for `works`: one `UNION` arm per fact of `facts`, given in table order. */
function factsQuery(facts: readonly CaseLawFact[], works: readonly string[]): string {
  const arms = facts.map((fact) => {
    const arm: FactArm = FACT_ARMS[fact];
    return `${arm.edge}\n    BIND("${fact}" AS ?fact)${arm.label ?? ''}`;
  });
  return `
SELECT ?work ?fact ?code ?label WHERE {
  VALUES ?work { ${works.map((uri) => `<${uri}>`).join(' ')} }
  {
    ${arms.join('\n  } UNION {\n    ')}
  }
}`;
}

/**
 * Read `facts` of `workUris`: one row per work, fact, and value, as one `UNION` arm
 * per fact, each value's label joined inside its own arm. The query is ungrouped, so a
 * work's values never multiply across facts, and has no `LIMIT`, since the `VALUES`
 * list bounds it. Pass resolved works: a `do_not_index` copy carries none of these
 * facts.
 *
 * Only works {@link isSafeSparqlIri} accepts are keyed. They are split across as few
 * requests as CELLAR's request limit allows and sent together
 * ({@link queryRequestChunks}), within the call's shared SPARQL budget; a failed
 * request fails the read, and the caller's cancellation ends it as itself.
 *
 * A work CELLAR records none of the facts for is absent from the map, and a fact it
 * records no value for is absent from the work's entry, never an empty list; an entry
 * lists its facts in {@link CASE_LAW_FACTS} order, whatever order the rows arrive in.
 * The "Provisional data" placeholder is never reported. No facts, or no safe work,
 * sends no query.
 */
export async function fetchCaseLawFacts<F extends CaseLawFact>(
  svc: Pick<CellarSparqlService, 'query'>,
  workUris: readonly string[],
  facts: readonly F[],
  ctx: Context,
): Promise<Map<string, Pick<CaseLawFacts, F>>> {
  const requested = new Set<CaseLawFact>(facts);
  const selected = CASE_LAW_FACTS.filter((fact) => requested.has(fact));
  if (selected.length === 0) return new Map();
  const works = [...new Set(workUris)].filter(isSafeSparqlIri);
  const rows = await queryRequestChunks(svc, works, (chunk) => factsQuery(selected, chunk), ctx);

  const values = new Map<string, Map<CaseLawFact, Set<string>>>();
  for (const b of rows) {
    const work = CellarSparqlService.bindingValue(b, 'work');
    const bound = CellarSparqlService.bindingValue(b, 'fact');
    const fact = selected.find((name) => name === bound);
    const code = CellarSparqlService.bindingValue(b, 'code');
    if (!work || !fact || !code || isProvisionalData(code)) continue;
    const byFact = values.get(work) ?? new Map<CaseLawFact, Set<string>>();
    values.set(work, byFact);
    const set = byFact.get(fact) ?? new Set<string>();
    byFact.set(fact, set);
    const arm: FactArm = FACT_ARMS[fact];
    set.add(arm.value(code, CellarSparqlService.bindingValue(b, 'label')));
  }

  const entries = new Map<string, Pick<CaseLawFacts, F>>();
  for (const [work, byFact] of values) {
    const entry: CaseLawFacts = {};
    for (const fact of selected) {
      const set = byFact.get(fact);
      if (set) entry[fact] = [...set].sort();
    }
    entries.set(work, entry);
  }
  return entries;
}
