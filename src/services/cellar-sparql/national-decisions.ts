/**
 * @fileoverview Sector-8 decisions carry native-language work titles even when
 * there is no English expression. Read their metadata only after paging (#335).
 * @module services/cellar-sparql/national-decisions
 */
import type { Context } from '@cyanheads/mcp-ts-core';
import { COUNTRY_AUTHORITY_URI } from './cdm-labels.js';
import { BEST_EFFORT_READ_TIMEOUT_MS, isDegradableCellarError } from './cellar-read.js';
import type { CellarSparqlService } from './cellar-sparql-service.js';
import { isSafeSparqlIri } from './eli-resolution.js';
import { queryRequestChunks } from './request-chunks.js';
import type { SparqlBinding } from './types.js';

/** Native-language facts about a national decision, when recorded. */
export interface NationalDecision {
  countries?: string[];
  ecli?: string;
  title?: string;
}

/** Keyed by resolved work. Leave the original page usable on failure, with a notice. */
export async function fetchNationalDecisions(
  svc: Pick<CellarSparqlService, 'query'>,
  works: readonly { celex_number?: string | undefined; work_uri?: string | undefined }[],
  ctx: Context,
) {
  const uris = new Set(
    works.flatMap(({ celex_number, work_uri }) =>
      celex_number?.startsWith('8') && work_uri ? [work_uri] : [],
    ),
  );
  const byWork = new Map<string, NationalDecision>();
  if (!uris.size) return { byWork, notice: undefined };
  const notice =
    'CELLAR did not return all national decision metadata. Titles, countries or ECLIs may be missing. Retry to check.';
  let rows: SparqlBinding[];
  try {
    rows = await queryRequestChunks(
      svc,
      [...uris].filter(isSafeSparqlIri),
      (chunk) => `
SELECT ?nationalWork ?nationalTitle ?nationalCountry ?nationalEcli WHERE {
  VALUES ?nationalWork { ${chunk.map((uri) => `<${uri}>`).join(' ')} }
  OPTIONAL { ?nationalWork cdm:work_title ?nationalTitle . }
  OPTIONAL { ?nationalWork cdm:case-law_originates_in_country ?nationalCountry . }
  OPTIONAL { ?nationalWork cdm:case-law_ecli ?nationalEcli . }
}`,
      ctx,
      { timeoutMs: BEST_EFFORT_READ_TIMEOUT_MS },
    );
  } catch (error) {
    if (!isDegradableCellarError(error, ctx.signal)) throw error;
    ctx.log.warning('National decision metadata unavailable', { workCount: uris.size });
    return { byWork, notice };
  }
  for (const [uri, bindings] of Map.groupBy(rows, (r) => r.nationalWork?.value)) {
    if (!uri || !uris.has(uri)) continue;
    const data: NationalDecision = {};
    const countries = new Set<string>();
    for (const row of bindings) {
      const country = row.nationalCountry?.value;
      if (country?.startsWith(COUNTRY_AUTHORITY_URI)) {
        const code = country.slice(COUNTRY_AUTHORITY_URI.length);
        if (/^[A-Z]{3}$/.test(code)) countries.add(code);
      }
      const title = row.nationalTitle?.value;
      if (title?.trim() && (!data.title || title > data.title)) data.title = title;
      const ecli = row.nationalEcli?.value;
      if (ecli?.trim() && (!data.ecli || ecli < data.ecli)) data.ecli = ecli;
    }
    if (countries.size) data.countries = [...countries].sort();
    byWork.set(uri, data);
  }
  return { byWork, notice: byWork.size < uris.size ? notice : undefined };
}
