/**
 * @fileoverview The corrigenda that correct a work (#242): each corrigendum CELLAR links
 * to it through `cdm:resource_legal_corrects_resource_legal`, with its CELEX, its date,
 * and the EUR-Lex languages of its expressions — the language versions it corrects.
 * eurlex_get_document reads them for a work that is not case law, beside its other
 * metadata, best-effort.
 * @module services/cellar-sparql/corrigenda
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import {
  EURLEX_LANGUAGE_BY_AUTHORITY_CODE,
  type EurLexLanguage,
} from '@/services/eurlex-content/eurlex-content-service.js';
import { BEST_EFFORT_READ_TIMEOUT_MS, isDegradableCellarError } from './cellar-read.js';
import { CellarSparqlService } from './cellar-sparql-service.js';
import { incompleteWorksNotice, withIncompleteWorks } from './incomplete-works.js';
import { cellarDate } from './sort-window.js';
import type { SparqlBinding } from './types.js';

/** One corrigendum of a work. */
export interface Corrigendum {
  celex_number: string;
  /** Its `work_date_document`; absent when CELLAR records none, or a no-date value. */
  date?: string;
  /** EUR-Lex codes of its expression languages, sorted; empty when none is one of the 24. */
  languages: EurLexLanguage[];
}

/** Outcome of reading a work's corrigenda: read (possibly none), or unread because CELLAR failed. */
export type CorrigendaRead =
  { corrigenda: Corrigendum[]; kind: 'read'; notice?: string | undefined } | { kind: 'unread' };

/**
 * The query for the corrigenda of `work`: one row per corrigendum carrying a CELEX and
 * expression language, its date on each. The edge's subject is the corrigendum; CELLAR
 * records no triple under the inverse predicate. Ungrouped, matched in process, and
 * with no `LIMIT`, which `CellarSparqlService.query` would cap at `MAX_SPARQL_RESULTS`:
 * the most corrigenda on one work is 30 (`32013R1308`, `12007L/TXT`), so a page holds
 * at most 720 rows (2026-12-18). Of the 29,316 corrigenda, none carries more than one
 * CELEX or date, 3 carry no CELEX, and no CELEX recurs on two corrigenda of one work.
 */
export function corrigendaQuery(work: string): string {
  return withIncompleteWorks(
    `
SELECT DISTINCT ?celex ?date ?language WHERE {
  ?corrigendum cdm:resource_legal_corrects_resource_legal <${work}> .
  ?corrigendum cdm:resource_legal_id_celex ?celex .
  OPTIONAL { ?corrigendum cdm:work_date_document ?date . }
  OPTIONAL {
    ?expression cdm:expression_belongs_to_work ?corrigendum ;
      cdm:expression_uses_language ?language .
  }
}`,
    `?incompleteWork cdm:resource_legal_corrects_resource_legal <${work}> .`,
  );
}

/** The last path segment of a language authority URI: `DEU` of `…/authority/language/DEU`. */
const authorityCode = (uri: string) => uri.slice(uri.lastIndexOf('/') + 1);

/**
 * The corrigenda in {@link corrigendaQuery}'s rows, one per CELEX and sorted by it (an
 * `R(nn)` suffix is zero-padded, so CELEX order is publication order). Its date is
 * the earliest real one its rows carry, and its languages the EUR-Lex codes its
 * expression languages map to, sorted; a code outside the 24 (`MUL`, `ZXX`) is left
 * out, never guessed.
 */
export function readCorrigenda(bindings: SparqlBinding[]): Corrigendum[] {
  const byCelex = new Map<string, { date?: string; languages: Set<EurLexLanguage> }>();
  for (const binding of bindings) {
    const celex = CellarSparqlService.bindingValue(binding, 'celex');
    if (!celex) continue;
    let entry = byCelex.get(celex);
    if (!entry) {
      entry = { languages: new Set() };
      byCelex.set(celex, entry);
    }
    const date = cellarDate(CellarSparqlService.bindingValue(binding, 'date'));
    if (date && (entry.date === undefined || date < entry.date)) entry.date = date;
    const language = CellarSparqlService.bindingValue(binding, 'language');
    const code = language && EURLEX_LANGUAGE_BY_AUTHORITY_CODE.get(authorityCode(language));
    if (code) entry.languages.add(code);
  }
  return [...byCelex]
    .map(([celex, { date, languages }]) => ({
      celex_number: celex,
      ...(date ? { date } : {}),
      languages: [...languages].sort(),
    }))
    .sort((a, b) => a.celex_number.localeCompare(b.celex_number));
}

/**
 * Read the corrigenda of `work` (#242). Best-effort: a CELLAR failure logs a warning and
 * returns `{ kind: 'unread' }`, so a document fetch still succeeds and discloses the
 * gap. The read ends at {@link BEST_EFFORT_READ_TIMEOUT_MS}, every attempt and backoff
 * together, so a CELLAR that does not answer it holds the document no longer than that
 * and leaves a read after it the rest of the call's budget. Caller cancellation and
 * anything that is not a CELLAR failure propagate.
 */
export async function fetchCorrigenda(
  svc: Pick<CellarSparqlService, 'query'>,
  work: string,
  ctx: Context,
): Promise<CorrigendaRead> {
  let bindings: SparqlBinding[];
  try {
    bindings = await svc.query(corrigendaQuery(work), ctx, {
      timeoutMs: BEST_EFFORT_READ_TIMEOUT_MS,
    });
  } catch (error) {
    if (!isDegradableCellarError(error, ctx.signal)) throw error;
    ctx.log.warning('Corrigenda read failed; serving the document without them', {
      work,
      error: error.message,
    });
    return { kind: 'unread' };
  }
  return {
    kind: 'read',
    corrigenda: readCorrigenda(bindings),
    notice: incompleteWorksNotice('corrected_by', bindings),
  };
}
