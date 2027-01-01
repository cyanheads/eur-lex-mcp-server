/**
 * @fileoverview Match preferred and alternative EuroVoc labels before slicing a page.
 * @module services/cellar-sparql/eurovoc-labels
 */
import type { Context } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { BoundedCache } from '@cyanheads/mcp-ts-core/utils';
import { EUROVOC_CONCEPT_NAMESPACE } from './cdm-labels.js';
import type { CellarSparqlService } from './cellar-sparql-service.js';
import { isSafeSparqlIri } from './eli-resolution.js';
import { eurovocKey } from './keyword-match.js';

interface Label {
  key: string;
  text: string;
}
interface Concept {
  alternatives: Label[];
  code: string | undefined;
  preferred: Label;
  uri: string;
}

/** A different CELLAR endpoint or service lifetime must never inherit another's vocabulary. */
const vocabularies = new WeakMap<CellarSparqlService, BoundedCache<Concept[]>>();

/**
 * Grouping by concept keeps a cold download small enough for the call deadline. Prefix
 * each term with its kind and escape the space separator in CELLAR. Notation can differ
 * from a URI suffix, and domain headings belong to a separate scheme.
 */
async function download(svc: CellarSparqlService, lang: string, ctx: Context) {
  const rows = await svc.query(
    `
SELECT ?concept (GROUP_CONCAT(CONCAT(IF(?p = skos:prefLabel, "p", IF(?p = skos:altLabel, "a", "n")), ENCODE_FOR_URI(STR(?label))); SEPARATOR=" ") AS ?terms) WHERE {
 VALUES ?scheme { <${EUROVOC_CONCEPT_NAMESPACE}100141> <${EUROVOC_CONCEPT_NAMESPACE}domains> }
 ?concept skos:inScheme ?scheme .
 VALUES ?p { skos:prefLabel skos:altLabel skos:notation }
 ?concept ?p ?label .
 FILTER(?p = skos:notation || LANG(?label) = "${lang}")
} GROUP BY ?concept`,
    ctx,
    { resendStalled: false },
  );
  const invalid = () =>
    serviceUnavailable('CELLAR returned an incomplete EuroVoc label record.', {
      reason: 'sparql_unavailable',
    });
  // Every language query also returns language-independent notations. No rows
  // means the vocabulary itself is missing, not that the keyword had no match.
  if (!rows.length) throw invalid();
  const concepts: Concept[] = [];
  for (const row of rows) {
    const uri = row.concept?.value;
    const terms = row.terms?.value;
    if (!uri?.startsWith(EUROVOC_CONCEPT_NAMESPACE) || !isSafeSparqlIri(uri) || !terms)
      throw invalid();
    const alternatives: Label[] = [];
    let preferred: Label | undefined;
    let code: string | undefined;
    for (const term of terms.split(' ')) {
      let text: string;
      try {
        text = decodeURIComponent(term.slice(1));
      } catch (error) {
        if (error instanceof URIError) throw invalid();
        throw error;
      }
      switch (term[0]) {
        case 'p':
          preferred = { text, key: eurovocKey(text) };
          break;
        case 'a':
          alternatives.push({ text, key: eurovocKey(text) });
          break;
        case 'n':
          code = text;
          break;
        default:
          throw invalid();
      }
    }
    // A notation is language-independent and may be all this language has.
    if (preferred) concepts.push({ uri, alternatives, preferred, code });
  }
  return concepts;
}

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** A word starts at the beginning of a label or following a space, as in the CELLAR ranking. */
function tier(label: Label, term: string, word: string) {
  if (label.key === term) return 1;
  if (label.key.startsWith(term) || label.key.includes(word)) return 2;
  return label.key.includes(term) ? 3 : Infinity;
}

/** Each match owns its fields. Nothing returned to the caller is a cached object. */
export async function matchEurovoc(
  svc: CellarSparqlService,
  lang: string,
  keyword: string,
  ctx: Context,
) {
  let cache = vocabularies.get(svc);
  if (!cache) {
    cache = new BoundedCache<Concept[]>({
      name: 'eurovoc-labels',
      maxEntries: 4,
      maxBytes: 64 * 1024 * 1024,
      ttlMs: 24 * 60 * 60 * 1000,
    });
    vocabularies.set(svc, cache);
  }
  const concepts = await cache.getOrLoad(
    lang,
    (signal) => download(svc, lang, { ...ctx, signal }),
    { signal: ctx.signal },
  );
  const term = eurovocKey(keyword);
  if (!term) return [];
  const word = ` ${term}`;
  const matches = [];
  for (const { uri, preferred, code, alternatives } of concepts) {
    let best = Infinity;
    let matched: string | undefined;
    for (const alt of alternatives) {
      const rank = tier(alt, term, word);
      if (rank < best || (rank === best && matched !== undefined && alt.text < matched)) {
        best = rank;
        matched = alt.text;
      }
    }
    const rank = Math.min(tier(preferred, term, word), best);
    if (rank !== Infinity) matches.push({ rank, uri, label: preferred.text, matched, code });
  }
  return matches.sort(
    (a, b) => a.rank - b.rank || compare(a.label, b.label) || compare(a.uri, b.uri),
  );
}
