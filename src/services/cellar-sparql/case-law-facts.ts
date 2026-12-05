/**
 * @fileoverview The facts CELLAR records on a case-law work — judgment, order, or AG
 * opinion: the countries it originates in, its procedure types with their outcomes,
 * its subject matter, and its procedure languages. Read for resolved works, since a
 * CELEX's `do_not_index` copy carries none of them. Shared by eurlex_get_cases (each
 * row) and eurlex_get_document (a case-law work) so both read them identically.
 * @module services/cellar-sparql/case-law-facts
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { LANGUAGE_TO_ISO_639_2 } from '@/services/eurlex-content/eurlex-content-service.js';
import { isProvisionalData } from './cdm-labels.js';
import { CellarSparqlService } from './cellar-sparql-service.js';
import { isSafeSparqlIri } from './eli-resolution.js';
import { queryRequestChunks } from './request-chunks.js';

/** The case-law facts of one work: each a sorted list, absent when CELLAR records none. */
export interface CaseLawFacts {
  /** ISO 3166-1 alpha-3 codes from `cdm:case-law_originates_in_country`. */
  countries?: string[];
  /** EUR-Lex two-letter language codes from `cdm:case-law_uses_procedure_language`. */
  procedure_languages?: string[];
  /** English `fd_100` labels, outcome included, from `cdm:case-law_has_type_procedure_concept_type_procedure`. */
  procedure_types?: string[];
  /** English case-law subject-matter labels from `cdm:case-law_is-about_case-law-subject-matter`. */
  subjects?: string[];
}

type CaseLawFact = keyof CaseLawFacts;

/** The {@link CaseLawFacts} keys, each bound as `?fact` by its arm of the query. */
const FACTS: readonly string[] = [
  'countries',
  'procedure_types',
  'subjects',
  'procedure_languages',
] satisfies CaseLawFact[];

function isCaseLawFact(value: string): value is CaseLawFact {
  return FACTS.includes(value);
}

/** CELLAR's language authority code (`BUL`) → the EUR-Lex code (`BG`). */
const EURLEX_LANGUAGE_BY_AUTHORITY_CODE: ReadonlyMap<string, string> = new Map(
  Object.entries(LANGUAGE_TO_ISO_639_2).map(([eurlex, iso]) => [iso.toUpperCase(), eurlex]),
);

/** The last path segment of an authority URI: its code as CELLAR stores it (`ANNU%3DOB`). */
function authorityCode(uri: string): string {
  return uri.slice(uri.lastIndexOf('/') + 1);
}

/**
 * The value a fact row reports: a country's alpha-3 code, a procedure's or subject's
 * English label, a language's EUR-Lex code. A procedure or subject with no English
 * label, or a language with no EUR-Lex code, reports its authority code, as
 * resource types fall back to theirs, so no recorded value is dropped.
 */
function factValue(fact: CaseLawFact, code: string, label: string | undefined): string {
  switch (fact) {
    case 'countries':
      return authorityCode(code);
    case 'procedure_types':
    case 'subjects':
      return label ?? authorityCode(code);
    case 'procedure_languages': {
      const authority = authorityCode(code);
      return EURLEX_LANGUAGE_BY_AUTHORITY_CODE.get(authority) ?? authority;
    }
    default: {
      const unhandled: never = fact;
      return unhandled;
    }
  }
}

/**
 * Works one facts query names. CELLAR refuses a SPARQL POST body over 8,192 raw UTF-8
 * bytes with HTTP 403. A work URI (`<…/resource/cellar/{uuid}>` plus space) takes 85
 * bytes and the rest of the query (with prefixes) about 800, so 50 works send about
 * 5.1 KB, and a 100-row eurlex_get_cases page reads its facts in two queries.
 */
const WORKS_PER_QUERY = 50;

/** The facts query for `works`, each fact a `UNION` arm. */
function factsQuery(works: readonly string[]): string {
  return `
SELECT ?work ?fact ?code ?label WHERE {
  VALUES ?work { ${works.map((uri) => `<${uri}>`).join(' ')} }
  {
    ?work cdm:case-law_originates_in_country ?code .
    BIND("countries" AS ?fact)
  } UNION {
    ?work cdm:case-law_has_type_procedure_concept_type_procedure ?code .
    BIND("procedure_types" AS ?fact)
    OPTIONAL { ?code skos:prefLabel ?label . FILTER(LANG(?label) = "en") }
  } UNION {
    ?work cdm:case-law_is-about_case-law-subject-matter ?code .
    BIND("subjects" AS ?fact)
    OPTIONAL { ?code skos:prefLabel ?label . FILTER(LANG(?label) = "en") }
  } UNION {
    ?work cdm:case-law_uses_procedure_language ?code .
    BIND("procedure_languages" AS ?fact)
  }
}`;
}

/**
 * Read the case-law facts of `workUris`: one row per work, fact, and value, as a
 * `UNION` arm per fact, each value's English label joined inline. The query is
 * ungrouped, so a work's values never multiply across facts, and has no `LIMIT`,
 * since the `VALUES` list bounds it. Pass resolved works: a `do_not_index` copy
 * carries none of these facts.
 *
 * Up to {@link WORKS_PER_QUERY} works go in one query; more are split across
 * queries sent together, each naming its own works, within the call's shared
 * SPARQL budget.
 *
 * A work CELLAR records none of the facts for is absent from the map, and a fact it
 * records no value for is absent from the work's entry, never an empty list. The
 * "Provisional data" placeholder is never reported. An empty list sends no query.
 */
export async function fetchCaseLawFacts(
  svc: Pick<CellarSparqlService, 'query'>,
  workUris: readonly string[],
  ctx: Context,
): Promise<Map<string, CaseLawFacts>> {
  const distinct = [...new Set(workUris)];
  const batches = Array.from({ length: Math.ceil(distinct.length / WORKS_PER_QUERY) }, (_, i) =>
    distinct.slice(i * WORKS_PER_QUERY, (i + 1) * WORKS_PER_QUERY),
  );
  const rows = await Promise.all(batches.map((works) => svc.query(factsQuery(works), ctx)));

  const values = new Map<string, Map<CaseLawFact, Set<string>>>();
  for (const b of rows.flat()) {
    const work = CellarSparqlService.bindingValue(b, 'work');
    const fact = CellarSparqlService.bindingValue(b, 'fact');
    const code = CellarSparqlService.bindingValue(b, 'code');
    if (!work || !fact || !isCaseLawFact(fact) || !code || isProvisionalData(code)) continue;
    const byFact = values.get(work) ?? new Map<CaseLawFact, Set<string>>();
    values.set(work, byFact);
    const set = byFact.get(fact) ?? new Set<string>();
    byFact.set(fact, set);
    set.add(factValue(fact, code, CellarSparqlService.bindingValue(b, 'label')));
  }

  const facts = new Map<string, CaseLawFacts>();
  for (const [work, byFact] of values) {
    const entry: CaseLawFacts = {};
    for (const [fact, set] of byFact) entry[fact] = [...set].sort();
    facts.set(work, entry);
  }
  return facts;
}

/** The countries-only query for `works`: one predicate, no label joins or UNION arms (#220). */
function countriesQuery(works: readonly string[]): string {
  return `SELECT DISTINCT ?work ?country WHERE {
  VALUES ?work { ${works.map((uri) => `<${uri}>`).join(' ')} }
  ?work cdm:case-law_originates_in_country ?country .
}`;
}

/**
 * Read only the originating countries (`cdm:case-law_originates_in_country`) of
 * resolved case-law `workUris` (#220). Avoids the three unused `UNION` arms and
 * `skos:prefLabel` joins of {@link fetchCaseLawFacts} and splits dynamically under
 * CELLAR's 8,192-byte raw UTF-8 request limit via {@link queryRequestChunks}.
 *
 * Returns sorted, de-duplicated authority codes (ISO 3166-1 alpha-3 for member
 * states and third countries) keyed by work URI. Drops the `OP_DATPRO` placeholder
 * and omits works with no remaining country. Empty or unsafe-only input sends no query.
 */
export async function fetchCaseLawCountries(
  svc: Pick<CellarSparqlService, 'query'>,
  workUris: readonly string[],
  ctx: Context,
): Promise<Map<string, string[]>> {
  const distinct = [...new Set(workUris)].filter(isSafeSparqlIri);
  if (distinct.length === 0) return new Map();

  const rows = await queryRequestChunks(svc, distinct, countriesQuery, ctx);
  const sets = new Map<string, Set<string>>();
  for (const b of rows) {
    const work = CellarSparqlService.bindingValue(b, 'work');
    const country = CellarSparqlService.bindingValue(b, 'country');
    if (!work || !country || isProvisionalData(country)) continue;
    const code = authorityCode(country);
    if (!code) continue;
    const set = sets.get(work) ?? new Set<string>();
    set.add(code);
    sets.set(work, set);
  }

  const countries = new Map<string, string[]>();
  for (const [work, set] of sets) {
    countries.set(work, [...set].sort());
  }
  return countries;
}
