/**
 * @fileoverview EUR-Lex editorial summaries and the legal works they cover (#313).
 * @module services/cellar-sparql/legislation-summaries
 */
import type { Context } from '@cyanheads/mcp-ts-core';
import {
  ENG_LANGUAGE_URI,
  type EurLexLanguage,
  LANGUAGE_AUTHORITY_URI,
  LANGUAGE_TO_ISO_639_2,
} from './cdm-labels.js';
import { BEST_EFFORT_READ_TIMEOUT_MS, isDegradableCellarError } from './cellar-read.js';
import { CellarSparqlService } from './cellar-sparql-service.js';
import { cellarDate } from './sort-window.js';
import { isCellarWorkUri } from './work-owner.js';

/** Only this resource type may bypass CELEX resolution. */
export const SUMMARY_TYPE =
  'http://publications.europa.eu/resource/authority/resource-type/LEGIS_SUM';

/** A summary link is usable even if its expression title or document date is missing. */
export interface LegislationSummary {
  date?: string;
  title?: string;
  work_uri: string;
}

function titles(language: EurLexLanguage): string {
  return `OPTIONAL {
    ?en cdm:expression_belongs_to_work ?summary ; cdm:expression_uses_language <${ENG_LANGUAGE_URI}> ; cdm:expression_title ?title .
  }${
    language === 'EN'
      ? ''
      : `
  OPTIONAL {
    ?local cdm:expression_belongs_to_work ?summary ; cdm:expression_uses_language <${LANGUAGE_AUTHORITY_URI}${LANGUAGE_TO_ISO_639_2[language].toUpperCase()}> ; cdm:expression_title ?languageTitle .
  }`
  }`;
}

/** Follow current summaries only. An unanswered query leaves the act readable. */
export async function fetchLegislationSummaries(
  svc: CellarSparqlService,
  work: string,
  language: EurLexLanguage,
  ctx: Context,
): Promise<LegislationSummary[] | undefined> {
  const query = `SELECT ?summary ?date ?title ?languageTitle WHERE {
  ?summary cdm:summary_legislation_eu_summarizes_resource_legal <${work}> ;
    cdm:work_has_resource-type <${SUMMARY_TYPE}> ; cdm:summary_legislation_eu_obsolete false .
  OPTIONAL { ?summary cdm:work_date_document ?date }
  ${titles(language)}
} ORDER BY ?summary ?languageTitle ?title`;
  const summaries = new Map<string, LegislationSummary>();
  try {
    for (const row of await svc.query(query, ctx, { timeoutMs: BEST_EFFORT_READ_TIMEOUT_MS })) {
      const uri = row.summary?.value;
      if (!uri || !isCellarWorkUri(uri)) continue;
      const title = row.languageTitle?.value || row.title?.value;
      const date = cellarDate(row.date?.value);
      summaries.set(uri, { work_uri: uri, ...(title ? { title } : {}), ...(date ? { date } : {}) });
    }
  } catch (error) {
    if (!isDegradableCellarError(error, ctx.signal)) throw error;
    ctx.log.warning('CELLAR summary lookup failed', { work });
    return;
  }
  return [...summaries.values()];
}

/** Direct reads include obsolete summaries. Keep every CELEX, even on multi-act summaries. */
export async function readSummaryMetadata(
  svc: CellarSparqlService,
  uri: string,
  language: EurLexLanguage,
  ctx: Context,
) {
  const rows = await svc.query(
    `SELECT ?obsolete ?covered ?date ?title ?languageTitle WHERE {
  VALUES ?summary { <${uri}> }
  OPTIONAL { ?summary cdm:summary_legislation_eu_obsolete ?obsolete }
  OPTIONAL { ?summary cdm:work_date_document ?date }
  OPTIONAL {
    ?summary cdm:summary_legislation_eu_summarizes_resource_legal ?act .
    ?act cdm:resource_legal_id_celex ?covered .
  }
  ${titles(language)}
} ORDER BY DESC(?languageTitle) DESC(?title)`,
    ctx,
  );
  const first = rows[0];
  const covered = [
    ...new Set(rows.flatMap((r) => (r.covered?.value ? [r.covered.value] : []))),
  ].sort();
  const obsolete = CellarSparqlService.parseBoolean(first?.obsolete?.value);
  return {
    title: first?.title?.value,
    languageTitle: first?.languageTitle?.value,
    date: cellarDate(first?.date?.value),
    notice: [
      'This EUR-Lex summary explains the legislation and has no legal effect.',
      obsolete === true
        ? 'This summary is obsolete.'
        : obsolete === undefined
          ? 'Its current status is unknown.'
          : '',
      covered.length ? `Covers ${covered.join(', ')}.` : 'No covered CELEX could be confirmed.',
      'Source: EUR-Lex, © European Union, CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/).',
    ]
      .filter(Boolean)
      .join(' '),
  };
}
