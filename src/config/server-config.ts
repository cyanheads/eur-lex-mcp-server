/**
 * @fileoverview Server-specific configuration for eur-lex-mcp-server.
 * Parses environment variables for CELLAR SPARQL and EUR-Lex content API settings.
 * @module config/server-config
 */

import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';

const ServerConfigSchema = z.object({
  cellarSparqlEndpoint: z
    .string()
    .url()
    .default('http://publications.europa.eu/webapi/rdf/sparql')
    .describe('CELLAR SPARQL endpoint URL (Virtuoso)'),
  eurLexContentBaseUrl: z
    .string()
    .url()
    .default('http://publications.europa.eu')
    .describe(
      'Base URL of the EU Publications Office CELLAR content-negotiation resolver, which serves act text via /resource/celex/{CELEX}. Replaces the WAF-protected eur-lex.europa.eu legal-content endpoint, which now returns an AWS WAF bot-challenge stub (issue #16).',
    ),
  sparqlQueryTimeoutMs: z.coerce
    .number()
    .int()
    // Feeds AbortSignal.timeout(): past 2^31 - 1 ms a Node timer fires after 1 ms, so startup rejects it.
    .min(1)
    .max(2_147_483_647)
    .default(55_000)
    .describe(
      'Time budget in milliseconds (1–2147483647) for a call’s SPARQL queries and separately for document body requests from handler entry, including retries and fallback.',
    ),
  maxSparqlResults: z.coerce
    .number()
    .int()
    .positive()
    .max(100)
    .default(100)
    .describe('Enforced ceiling on LIMIT in all generated SPARQL queries'),
});

export type ServerConfig = z.infer<typeof ServerConfigSchema>;

let _config: ServerConfig | undefined;

export function getServerConfig(): ServerConfig {
  _config ??= parseEnvConfig(ServerConfigSchema, {
    cellarSparqlEndpoint: 'CELLAR_SPARQL_ENDPOINT',
    eurLexContentBaseUrl: 'EURLEX_CONTENT_BASE_URL',
    sparqlQueryTimeoutMs: 'SPARQL_QUERY_TIMEOUT_MS',
    maxSparqlResults: 'MAX_SPARQL_RESULTS',
  });
  return _config;
}
