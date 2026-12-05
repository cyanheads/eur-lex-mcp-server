/**
 * @fileoverview The request body CELLAR's SPARQL endpoint receives for a query: the
 * PREFIX block prepended, its exact UTF-8 byte count, and the endpoint's limit on
 * it. Kept apart from the service, so a module that sizes a query before sending it
 * reads the same measure the service checks.
 * @module services/cellar-sparql/sparql-request-body
 */

/** Required PREFIX declarations for CELLAR CDM ontology queries (158 UTF-8 bytes). */
const SPARQL_PREFIXES = `PREFIX cdm: <http://publications.europa.eu/ontology/cdm#>
PREFIX skos: <http://www.w3.org/2004/02/skos/core#>
PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>
`;

const UTF8_ENCODER = new TextEncoder();

/**
 * Longest request body CELLAR's SPARQL endpoint accepts, in raw UTF-8 bytes. The load
 * balancer in front of it answers a longer `application/sparql-query` body with HTTP 403.
 */
export const CELLAR_REQUEST_LIMIT_BYTES = 8192;

/** The query CELLAR receives: the `PREFIX` block is prepended unless it declares `cdm:`. */
export function withSparqlPrefixes(rawQuery: string): string {
  return rawQuery.includes('PREFIX cdm:') ? rawQuery : SPARQL_PREFIXES + rawQuery;
}

/** Exact UTF-8 byte length of `text` (never UTF-16 `string.length`). */
export function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

/**
 * Raw UTF-8 bytes of the `application/sparql-query` request body
 * `CellarSparqlService.query` sends for `rawQuery`, to size a query against
 * {@link CELLAR_REQUEST_LIMIT_BYTES} before sending it. Exact for a query with no
 * `LIMIT` above the service ceiling, which is sent as written; a `LIMIT` the ceiling
 * rewrites only shortens the body.
 */
export function sparqlRequestBytes(rawQuery: string): number {
  return utf8ByteLength(withSparqlPrefixes(rawQuery));
}
