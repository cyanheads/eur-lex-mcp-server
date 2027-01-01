/**
 * @fileoverview Read dated legislative steps by dossier, preserving distinct same-day events.
 * @module services/cellar-sparql/procedure-events
 */
import type { Context } from '@cyanheads/mcp-ts-core';
import { BEST_EFFORT_READ_TIMEOUT_MS, isDegradableCellarError } from './cellar-read.js';
import type { CellarSparqlService } from './cellar-sparql-service.js';
import { isSafeSparqlIri } from './eli-resolution.js';
import { queryRequestChunks } from './request-chunks.js';
import { cellarDate } from './sort-window.js';
import type { SparqlBinding } from './types.js';

/** One dated step. A joint signature has multiple institutions, a publication may have none. */
interface ProcedureEvent {
  date: string;
  documents?: string[];
  event?: string;
  institutions?: string[];
}

/** The latest day is independent of the optional document-bearing history. */
export interface ProcedureTimeline {
  events?: ProcedureEvent[];
  latest_events?: ProcedureEvent[];
}

/** Distinguish a successful empty read from missing or incomplete data. */
export type EventRead = 'read' | 'unread' | 'partial';

/** Shared by the document tool and its metadata resource. */
export function procedureEventNotice(state: EventRead): string | undefined {
  if (state === 'unread')
    return 'CELLAR did not answer the lookup for legislative procedure events. Retry for the latest steps.';
  if (state === 'partial')
    return 'CELLAR returned incomplete legislative procedure events. Retry for missing steps.';
  return;
}

function eventQuery(dossiers: readonly string[], full: boolean): string {
  const documents = full
    ? `
  OPTIONAL {
    ?event cdm:event_legal_contains_work ?eventWork .
    OPTIONAL { ?eventWork cdm:resource_legal_id_celex ?eventCelex . }
  }`
    : '';
  return `SELECT ?procedure ?event ?eventDate ?eventLabel ?institution${full ? ' ?eventWork ?eventCelex' : ''} WHERE {
  VALUES ?procedure { ${dossiers.map((uri) => `<${uri}>`).join(' ')} }
  ?event cdm:event_legal_part_of_dossier ?procedure .
  OPTIONAL { ?event cdm:event_legal_date ?eventDate . }
  OPTIONAL {
    ?event cdm:event_legal_has_type_concept_type_event_legal/skos:prefLabel ?eventLabel .
    FILTER(LANG(?eventLabel) = "en")
  }
  OPTIONAL {
    ?event cdm:event_legal_initiated_by_institution/skos:prefLabel ?institution .
    FILTER(LANG(?institution) = "en")
  }${documents}
}`;
}

function timeline(rows: readonly SparqlBinding[], full: boolean): ProcedureTimeline {
  const steps: { uri: string; item: ProcedureEvent }[] = [];
  for (const [uri, group] of Map.groupBy(rows, (b) => b.event?.value)) {
    const date = cellarDate(group[0]?.eventDate?.value)?.slice(0, 10);
    if (!uri || !date) continue;
    const item: ProcedureEvent = { date };
    const institutions = new Set<string>();
    const documents = new Set<string>();
    for (const row of group) {
      if (row.eventLabel?.value) item.event = row.eventLabel.value;
      if (row.institution?.value) institutions.add(row.institution.value);
      if (full && row.eventWork?.value) documents.add(row.eventCelex?.value || row.eventWork.value);
    }
    if (institutions.size) item.institutions = [...institutions].sort();
    if (documents.size) item.documents = [...documents].sort();
    steps.push({ uri, item });
  }
  steps.sort((a, b) => a.item.date.localeCompare(b.item.date) || a.uri.localeCompare(b.uri));
  const last = steps.at(-1)?.item.date;
  if (!last) return {};
  const latest_events = steps
    .filter((step) => step.item.date === last)
    .map(({ item: { documents: _, ...summary } }) => summary);
  return { latest_events, ...(full ? { events: steps.map((step) => step.item) } : {}) };
}

/** Enrich only the already selected dossiers, with one bounded read for the normal case. */
export async function readProcedureEvents(
  svc: Pick<CellarSparqlService, 'query'>,
  byDossier: ReadonlyMap<string, ProcedureTimeline>,
  ctx: Context,
  full: boolean,
): Promise<EventRead> {
  const dossiers = [...byDossier.keys()].filter(isSafeSparqlIri);
  let rows: SparqlBinding[];
  try {
    rows = await queryRequestChunks(svc, dossiers, (chunk) => eventQuery(chunk, full), ctx, {
      timeoutMs: BEST_EFFORT_READ_TIMEOUT_MS,
    });
  } catch (error) {
    if (!isDegradableCellarError(error, ctx.signal)) throw error;
    ctx.log.warning('Legislative procedure events unavailable', { code: error.code });
    return 'unread';
  }
  for (const [key, group] of Map.groupBy(rows, (b) => b.procedure?.value)) {
    const procedure = key && byDossier.get(key);
    if (procedure) Object.assign(procedure, timeline(group, full));
  }
  return dossiers.length !== byDossier.size ||
    rows.some(
      (row) =>
        !row.procedure?.value ||
        !row.event?.value ||
        !cellarDate(row.eventDate?.value) ||
        !row.eventLabel?.value,
    )
    ? 'partial'
    : 'read';
}
