/**
 * @fileoverview Resolve document creators before CELLAR joins their works to the page.
 * @module services/cellar-sparql/document-author
 */
import type { Context } from '@cyanheads/mcp-ts-core';
import type { CellarSparqlService } from './cellar-sparql-service.js';
import { isSafeSparqlIri } from './eli-resolution.js';
import { AUTHOR_MATCH } from './search-phrase.js';
import { CELLAR_REQUEST_LIMIT_BYTES, sparqlRequestBytes } from './sparql-request-body.js';
import type { SparqlBinding } from './types.js';

const CREATOR = '?work cdm:work_created_by_agent ?agent .';
const AUTHORITY = 'http://publications.europa.eu/resource/authority/';

/** The phrase has passed keywordTitlePhrase. National courts need their own indexed name (#163). */
export function authorNames(phrase: string) {
  return `{
    ?agent skos:prefLabel ?agentLabel .
    ${AUTHOR_MATCH} "'${phrase}'" .
    FILTER(LANG(?agentLabel) = "en")
  } UNION {
    ?agent cdm:court_national_name ?courtName .
    ?courtName bif:contains "'${phrase}'" .
  }`;
}

/** Required in both page shapes, including the inline fallback for large candidate sets. */
export function creatorClause(names: string) {
  return names
    ? `${CREATOR}
  ${names}`
    : '';
}

type AuthorPage = { query: string } | { miss: SparqlBinding[] };

/**
 * Resolve actual authors by use, so a matching term in another vocabulary cannot
 * enlarge the VALUES list. A miss needs the replica loading check but no work page.
 * Preserve the inline join if the full set cannot be represented in one request.
 */
export async function resolveAuthorPage(
  svc: CellarSparqlService,
  ctx: Context,
  names: string,
  withLoading: (select: string, order: string) => string,
  page: (clause: string) => string,
  inline: string,
): Promise<AuthorPage> {
  const select = withLoading(
    `SELECT DISTINCT ?agent WHERE {
  FILTER EXISTS { ${CREATOR} }
  ${names}
}`,
    '',
  );
  if (sparqlRequestBytes(select) > CELLAR_REQUEST_LIMIT_BYTES) return { query: inline };
  const rows = await svc.query(select, ctx);
  const agents = rows.filter((row) => !row.incompleteActs);
  if (!agents.length) return { miss: rows };
  const prefixes = new Map<string, string>();
  const values = [];
  for (const row of agents) {
    const uri = row.agent?.value;
    if (!uri || row.agent?.type !== 'uri' || !isSafeSparqlIri(uri)) return { query: inline };
    // Only use prefixed names for simple codes. Keep escaped and punctuated IRIs intact.
    const local = uri.startsWith(AUTHORITY)
      ? /^([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_-]+)$/.exec(uri.slice(AUTHORITY.length))
      : undefined;
    if (local?.[1] && local[2]) {
      const group = local[1];
      const prefix = prefixes.get(group) ?? `a${prefixes.size}`;
      prefixes.set(group, prefix);
      values.push(`${prefix}:${local[2]}`);
    } else values.push(`<${uri}>`);
  }
  const declarations = Array.from(
    prefixes,
    ([group, prefix]) => `PREFIX ${prefix}: <${AUTHORITY}${group}/>\n`,
  ).join('');
  const query = declarations + page(creatorClause(`VALUES ?agent { ${values.join(' ')} }`));
  return { query: sparqlRequestBytes(query) <= CELLAR_REQUEST_LIMIT_BYTES ? query : inline };
}
