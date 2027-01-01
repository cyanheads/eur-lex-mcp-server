/**
 * @fileoverview The interinstitutional procedures an act belongs to — each one's
 * reference, its status (adopted, withdrawn, pending, not adopted), its withdrawal
 * date, and the acts it produced. Shared by eurlex_get_document, the
 * eurlex://document/{celexNumber} resource, and eurlex_search_documents so every
 * surface reads the same three dossier predicates, reference grammar, and status rule.
 * @module services/cellar-sparql/legislative-procedures
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { BEST_EFFORT_READ_TIMEOUT_MS, isDegradableCellarError } from './cellar-read.js';
import { CellarSparqlService } from './cellar-sparql-service.js';
import { isSafeSparqlIri } from './eli-resolution.js';
import { type EventRead, type ProcedureTimeline, readProcedureEvents } from './procedure-events.js';
import { queryRequestChunks } from './request-chunks.js';
import type { SparqlBinding } from './types.js';

/** A procedure's status, from the one CELLAR flag set true on its dossier. */
export const PROCEDURE_STATUS_VALUES = ['adopted', 'withdrawn', 'pending', 'not_adopted'] as const;

/** One procedure status. */
export type ProcedureStatus = (typeof PROCEDURE_STATUS_VALUES)[number];

/** Summary of one interinstitutional procedure on a search row: reference and status only. */
export interface LegislativeProcedureSummary {
  /** The reference in its cited form, `2021/0106(COD)`, or verbatim in any other shape. */
  reference: string;
  status?: ProcedureStatus;
}

/** One interinstitutional procedure; each optional field is absent when CELLAR records none. */
export interface LegislativeProcedure extends LegislativeProcedureSummary, ProcedureTimeline {
  /** CELEX of each act the procedure produced, sorted. */
  adopted_acts?: string[];
  /** `cdm:dossier_date_withdrawn`, on a procedure flagged withdrawn. */
  withdrawal_date?: string;
}

/** Procedures of one act, with a warning for a missing CELEX or dossier reference. */
export interface LegislativeProceduresResult {
  eventsRead: EventRead;
  partialMetadata: boolean;
  procedures: LegislativeProcedure[];
}

/** Outcome of reading a page of works' procedures best-effort: a map by work URI, or unread on CELLAR failure. */
export type LegislativeProceduresBatchRead =
  | {
      kind: 'read';
      proceduresByWork: Map<string, LegislativeProcedureSummary[]>;
      partialWorks: Set<string>;
    }
  | { kind: 'unread' };

/** The variable each status flag aggregates into, and the status it sets. */
const STATUS_FLAGS = [
  ['adopted', 'adopted'],
  ['withdrawn', 'withdrawn'],
  ['pending', 'pending'],
  ['notAdopted', 'not_adopted'],
] as const satisfies readonly (readonly [string, ProcedureStatus])[];

/**
 * A reference as CELLAR stores it, `YYYY/NUMBER/TYPE` (`2017/0003/COD`, `2011/341A/COD`).
 * Anchored, with each quantified class bounded by a literal `/` it cannot match, so
 * it runs in linear time: no quantifier is nested and no two runs overlap.
 */
const STORED_REFERENCE = /^(\d{4})\/([0-9A-Z]+)\/([A-Z]+)$/;

/**
 * The cited form of a reference: `YYYY/NUMBER(TYPE)`, the number kept as CELLAR
 * writes it (`2011/341A(COD)`). Any other shape — already cited (`2010/2001(BUD)`),
 * or with no type (`2008/0073/`) — is returned verbatim.
 */
export function citedReference(stored: string): string {
  const match = STORED_REFERENCE.exec(stored);
  return match ? `${match[1]}/${match[2]}(${match[3]})` : stored;
}

/**
 * A linked interinstitutional dossier without its reference (#302), flagged as `?_partial`,
 * with the reference bound to `?procedureRef` where there is one. The alias
 * survives on partial records, but drops the procedure type, so it can signal
 * missing data only. A dossier a replica has not loaded yet holds only its
 * `cdm:dossier` class and a modification date: a loaded one always has an alias
 * (none of 40,860 lacked one on a complete replica, 2026-12-29). Virtuoso
 * miscorrelates EXISTS in grouped batch queries.
 * Join the evidence explicitly before grouping.
 */
export function partialDossierPattern(procedure: string): string {
  return `OPTIONAL { ${procedure} cdm:procedure_code_interinstitutional_reference_procedure ?procedureRef . }
  OPTIONAL { ${procedure} a ?_procedureType . FILTER(?_procedureType = cdm:procedure_code_interinstitutional) }
  OPTIONAL {
    ${procedure} <http://www.w3.org/2002/07/owl#sameAs> ?_procedureAlias .
    FILTER(STRSTARTS(STR(?_procedureAlias), "http://publications.europa.eu/resource/procedure/"))
  }
  OPTIONAL { ${procedure} a ?_dossierType . FILTER(?_dossierType = cdm:dossier) }
  OPTIONAL { ${procedure} <http://www.w3.org/2002/07/owl#sameAs> ?_dossierAlias . }
  BIND(IF(!BOUND(?procedureRef) && (BOUND(?_procedureType) || BOUND(?_procedureAlias) || (BOUND(?_dossierType) && !BOUND(?_dossierAlias))), 1, 0) AS ?_partial)`;
}

/**
 * Ungrouped rows can project _partial as zero despite the evidence (#318).
 * Apply partialDossierPattern's test directly to the joined bindings as well.
 */
export function hasPartialDossier(row: SparqlBinding): boolean {
  return (
    !row.procedureRef &&
    Boolean(
      row._procedureType ||
        row._procedureAlias ||
        (row._dossierType && !row._dossierAlias) ||
        row._partial?.value === '1',
    )
  );
}

/**
 * Read the four dossier status flags from one grouped row: `status` is set only when
 * exactly one flag is true (absent when none or several are true), and `isWithdrawn`
 * records whether the withdrawn flag itself is true.
 */
function readStatusFlags(binding: SparqlBinding): {
  isWithdrawn: boolean;
  status?: ProcedureStatus;
} {
  const flagged = STATUS_FLAGS.filter(
    ([variable]) =>
      CellarSparqlService.parseBoolean(CellarSparqlService.bindingValue(binding, variable)) ===
      true,
  );
  const status = flagged.length === 1 ? flagged[0]?.[1] : undefined;
  return {
    isWithdrawn: flagged.some(([variable]) => variable === 'withdrawn'),
    ...(status ? { status } : {}),
  };
}

/** Deterministic code-unit order by cited procedure reference. */
function compareByReference(
  a: LegislativeProcedureSummary,
  b: LegislativeProcedureSummary,
): number {
  return a.reference < b.reference ? -1 : a.reference > b.reference ? 1 : 0;
}

/**
 * Read the interinstitutional procedures of `actWork`, then fetch their events
 * separately so an unavailable timeline cannot hide a dossier. Match the dossiers
 * carrying a procedure reference that the work is part of
 * (`cdm:work_part_of_dossier`, the link a proposal carries), that produced it
 * (`cdm:dossier_produces_resource_legal`, the only link most adopted acts carry), or
 * that it initiated (`cdm:dossier_initiated_by_act_preparatory`, the only link many
 * initiating proposals carry — and the one eurlex_lookup_celex resolves a procedure
 * reference through, so a proposal it names lists that procedure here).
 * Grouped per dossier, each status flag and the withdrawal date aggregate over
 * `STR()` and the produced acts' CELEX numbers concatenate. The query has no
 * `LIMIT`: the work's own dossiers bound it, at most 32 on any work.
 *
 * `status` is the one flag set true; with none or several true it is absent, since
 * CELLAR then says nothing or contradicts itself. The flags are read rather than
 * `procedure_code_interinstitutional_has_status_file-status`, which still reads
 * pending on every withdrawn dossier carrying it. No adoption date is read:
 * `cdm:dossier_date_adopted` is often the Official Journal date and can be
 * multi-valued. Procedures come back sorted by reference; a work in none yields `[]`.
 *
 * The CELEX existence check rides a separate top-level `UNION` arm beside an inner
 * grouped subselect whose 3-arm dossier `UNION` sits inside `SELECT DISTINCT ?procedure`
 * (#299): Virtuoso rejects an outer `GROUP BY` over `UNION` with HTTP 500 `SQ074`, and
 * isolating the 3-arm dossier `UNION` in `SELECT DISTINCT ?procedure` mirrors
 * `batchedProceduresQuery` (#282).
 */
export async function fetchLegislativeProcedures(
  svc: Pick<CellarSparqlService, 'query'>,
  actWork: string,
  ctx: Context,
  fullTimeline = false,
): Promise<LegislativeProceduresResult> {
  const query = `
SELECT ?procedureRef ?procedure ?hasCelex ?adopted ?withdrawn ?pending ?notAdopted ?withdrawalDate ?adoptedActs ?partialDossier WHERE {
  {
    VALUES ?work { <${actWork}> }
    BIND(IF(EXISTS { ?work cdm:resource_legal_id_celex ?_c . }, 1, 0) AS ?hasCelex)
  }
  UNION
  {
    SELECT ?procedureRef ?procedure
      (MAX(?_partial) AS ?partialDossier)
      (MAX(STR(?adoptedFlag)) AS ?adopted)
      (MAX(STR(?withdrawnFlag)) AS ?withdrawn)
      (MAX(STR(?pendingFlag)) AS ?pending)
      (MAX(STR(?notAdoptedFlag)) AS ?notAdopted)
      (MIN(STR(?withdrawalDateValue)) AS ?withdrawalDate)
      (GROUP_CONCAT(DISTINCT STR(?adoptedCelex); separator=" ") AS ?adoptedActs)
    WHERE {
      {
        SELECT DISTINCT ?procedure WHERE {
          { <${actWork}> cdm:work_part_of_dossier ?procedure . }
          UNION
          { ?procedure cdm:dossier_produces_resource_legal <${actWork}> . }
          UNION
          { ?procedure cdm:dossier_initiated_by_act_preparatory <${actWork}> . }
        }
      }
      ${partialDossierPattern('?procedure')}
      OPTIONAL { ?procedure cdm:dossier_adopted-proposal ?adoptedFlag . }
      OPTIONAL { ?procedure cdm:dossier_withdrawn-proposal ?withdrawnFlag . }
      OPTIONAL { ?procedure cdm:dossier_pending-proposal ?pendingFlag . }
      OPTIONAL { ?procedure cdm:dossier_not-adopted-proposal ?notAdoptedFlag . }
      OPTIONAL { ?procedure cdm:dossier_date_withdrawn ?withdrawalDateValue . }
      OPTIONAL {
        ?procedure cdm:dossier_produces_resource_legal ?adoptedAct .
        ?adoptedAct cdm:resource_legal_id_celex ?adoptedCelex .
      }
    } GROUP BY ?procedure ?procedureRef
  }
}`;

  let partialMetadata = false;
  const procedures: LegislativeProcedure[] = [];
  const byDossier = new Map<string, LegislativeProcedure>();
  for (const b of await svc.query(query, ctx)) {
    if (CellarSparqlService.bindingValue(b, 'hasCelex') === '0') partialMetadata = true;
    if (CellarSparqlService.bindingValue(b, 'partialDossier') === '1') partialMetadata = true;
    const stored = CellarSparqlService.bindingValue(b, 'procedureRef');
    if (!stored) continue;
    const { status, isWithdrawn } = readStatusFlags(b);
    const withdrawalDate = isWithdrawn
      ? CellarSparqlService.bindingValue(b, 'withdrawalDate')?.slice(0, 10)
      : undefined;
    const adoptedActs = [
      ...new Set((CellarSparqlService.bindingValue(b, 'adoptedActs') ?? '').split(' ')),
    ]
      .filter(Boolean)
      .sort();
    const procedure: LegislativeProcedure = {
      reference: citedReference(stored),
      ...(status ? { status } : {}),
      ...(withdrawalDate ? { withdrawal_date: withdrawalDate } : {}),
      ...(adoptedActs.length > 0 ? { adopted_acts: adoptedActs } : {}),
    };
    procedures.push(procedure);
    if (b.procedure?.value) byDossier.set(b.procedure.value, procedure);
  }
  const eventsRead = await readProcedureEvents(svc, byDossier, ctx, fullTimeline);
  return { procedures: procedures.sort(compareByReference), partialMetadata, eventsRead };
}

/**
 * Batched procedure-summary query for a chunk of act work IRIs (#282).
 *
 * `VALUES ?actWork` and the 3-arm `UNION` sit inside a `SELECT DISTINCT ?actWork ?procedure`
 * subselect: on Virtuoso, flat `VALUES` + 3-arm `UNION` + `OPTIONAL` + `GROUP BY`
 * silently drops works (such as `52017PC0010`) when non-procedure works share the same
 * `VALUES` block, whereas the subselect returns every matching pair reliably.
 */
function batchedProceduresQuery(actWorks: readonly string[]): string {
  const values = actWorks.map((uri) => `<${uri}>`).join(' ');
  return `
SELECT ?actWork ?procedureRef
  (MAX(?_partial) AS ?partialDossier)
  (MAX(STR(?adoptedFlag)) AS ?adopted)
  (MAX(STR(?withdrawnFlag)) AS ?withdrawn)
  (MAX(STR(?pendingFlag)) AS ?pending)
  (MAX(STR(?notAdoptedFlag)) AS ?notAdopted)
WHERE {
  {
    SELECT DISTINCT ?actWork ?procedure WHERE {
      VALUES ?actWork { ${values} }
      { ?actWork cdm:work_part_of_dossier ?procedure . }
      UNION
      { ?procedure cdm:dossier_produces_resource_legal ?actWork . }
      UNION
      { ?procedure cdm:dossier_initiated_by_act_preparatory ?actWork . }
    }
  }
  ${partialDossierPattern('?procedure')}
  OPTIONAL { ?procedure cdm:dossier_adopted-proposal ?adoptedFlag . }
  OPTIONAL { ?procedure cdm:dossier_withdrawn-proposal ?withdrawnFlag . }
  OPTIONAL { ?procedure cdm:dossier_pending-proposal ?pendingFlag . }
  OPTIONAL { ?procedure cdm:dossier_not-adopted-proposal ?notAdoptedFlag . }
} GROUP BY ?actWork ?procedure ?procedureRef`;
}

/**
 * Read the interinstitutional procedure summaries (`{ reference, status? }`, sorted by
 * reference) for a page of act works (#282), split across as few requests as CELLAR's
 * 8,192-byte limit allows ({@link queryRequestChunks}). Only URIs passing
 * {@link isSafeSparqlIri} are sent, deduplicated in order; no valid URI sends no query.
 *
 * Best-effort: bounded by {@link BEST_EFFORT_READ_TIMEOUT_MS}, a degradable CELLAR
 * failure logs a warning and returns `{ kind: 'unread' }` so the caller still serves
 * the page and discloses the omission in `notice`. Caller cancellation, `RequestCancelled`,
 * and non-`McpError` failures propagate.
 */
export async function fetchLegislativeProceduresBatch(
  svc: Pick<CellarSparqlService, 'query'>,
  actWorks: readonly string[],
  ctx: Context,
): Promise<LegislativeProceduresBatchRead> {
  const safeWorks = [...new Set(actWorks.filter(isSafeSparqlIri))];
  const partialWorks = new Set<string>();
  if (safeWorks.length === 0) return { kind: 'read', proceduresByWork: new Map(), partialWorks };

  let bindings: SparqlBinding[];
  try {
    bindings = await queryRequestChunks(svc, safeWorks, batchedProceduresQuery, ctx, {
      timeoutMs: BEST_EFFORT_READ_TIMEOUT_MS,
    });
  } catch (error) {
    if (!isDegradableCellarError(error, ctx.signal)) throw error;
    ctx.log.warning('Batched legislative procedures read failed; serving rows without them', {
      workCount: safeWorks.length,
      error: error.message,
    });
    return { kind: 'unread' };
  }

  const proceduresByWork = new Map<string, LegislativeProcedureSummary[]>();
  for (const b of bindings) {
    const actWork = CellarSparqlService.bindingValue(b, 'actWork');
    if (actWork && CellarSparqlService.bindingValue(b, 'partialDossier') === '1') {
      partialWorks.add(actWork);
    }
    const stored = CellarSparqlService.bindingValue(b, 'procedureRef');
    if (!actWork || !stored) continue;
    const { status } = readStatusFlags(b);
    let list = proceduresByWork.get(actWork);
    if (!list) {
      list = [];
      proceduresByWork.set(actWork, list);
    }
    list.push({
      reference: citedReference(stored),
      ...(status ? { status } : {}),
    });
  }
  for (const list of proceduresByWork.values()) list.sort(compareByReference);

  return { kind: 'read', proceduresByWork, partialWorks };
}
