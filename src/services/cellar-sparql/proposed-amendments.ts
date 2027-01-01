/** @fileoverview Proposal outcomes on amendment relations and act notices (#311). */
import type { Context } from '@cyanheads/mcp-ts-core';
import { BEST_EFFORT_READ_TIMEOUT_MS, isDegradableCellarError } from './cellar-read.js';
import { CellarSparqlService } from './cellar-sparql-service.js';
import { isSafeSparqlIri } from './eli-resolution.js';
import {
  fetchLegislativeProceduresBatch,
  hasPartialDossier,
  partialDossierPattern,
} from './legislative-procedures.js';
import { queryRequestChunks } from './request-chunks.js';
import { cellarDate } from './sort-window.js';
import type { SparqlBinding, WorkRelation } from './types.js';

/** The direct edge in either direction. */
export const PROPOSES_AMENDMENT = 'cdm:resource_legal_proposes_to_amend_resource_legal';
const ADOPTION =
  '(cdm:resource_legal_adopts_resource_legal|cdm:resource_legal_partially_adopts_resource_legal)';
const value = CellarSparqlService.bindingValue;

/** Keep the page and each independent source of evidence even if the other fails. */
export async function enrichProposals(
  svc: Pick<CellarSparqlService, 'query'>,
  rows: readonly WorkRelation[],
  ctx: Context,
): Promise<string[]> {
  const works = [...new Set(rows.map((r) => r.relatedWorkUri).filter(isSafeSparqlIri))];
  const [procedures, adopters] = await Promise.all([
    fetchLegislativeProceduresBatch(svc, works, ctx),
    queryRequestChunks(
      svc,
      works,
      (chunk) => `SELECT DISTINCT ?actWork ?adopter ?adopterCelex WHERE {
      VALUES ?actWork { ${chunk.map((uri) => `<${uri}>`).join(' ')} }
      ?adopter ${ADOPTION} ?actWork .
      OPTIONAL { ?adopter cdm:resource_legal_id_celex ?adopterCelex . }
    }`,
      ctx,
      { timeoutMs: BEST_EFFORT_READ_TIMEOUT_MS },
    ).catch((error) => {
      if (!isDegradableCellarError(error, ctx.signal)) throw error;
      return;
    }),
  ]);
  const notices: string[] = [];
  if (procedures.kind === 'unread' || procedures.partialWorks.size)
    notices.push('CELLAR returned incomplete amendment proposal procedures. Retry to check.');
  if (!adopters || adopters.some((b) => !value(b, 'adopterCelex')))
    notices.push(
      'CELLAR returned incomplete adopting act identifiers for amendment proposals. Retry to check.',
    );
  const adoptersByWork = Map.groupBy(adopters ?? [], (b) => value(b, 'actWork'));
  for (const row of rows) {
    const refs =
      procedures.kind === 'read' ? procedures.proceduresByWork.get(row.relatedWorkUri) : undefined;
    if (refs?.length) row.procedures = refs;
    const ids = new Set(
      adoptersByWork.get(row.relatedWorkUri)?.flatMap((b) => value(b, 'adopterCelex') ?? []),
    );
    if (ids.size) row.adoptedBy = [...ids].sort();
  }
  return notices;
}

/**
 * A terminal flag matters even without a reference, or beside a contradictory
 * pending flag. Mere containment in another proposal's dossier is not an outcome.
 * Collapse copies by CELEX before deciding which proposals to name.
 */
export async function proposalNotice(
  svc: Pick<CellarSparqlService, 'query'>,
  work: string,
  ctx: Context,
): Promise<{ complete: boolean; notice: string | undefined }> {
  const query = `SELECT DISTINCT ?proposal ?proposalId ?proposalDate ?adopter ?terminal
    ?procedureRef ?_procedureType ?_procedureAlias ?_dossierType ?_dossierAlias ?_partial WHERE {
    ?proposal ${PROPOSES_AMENDMENT} <${work}> .
    OPTIONAL { ?proposal cdm:resource_legal_id_celex ?proposalId . }
    OPTIONAL { ?proposal cdm:work_date_document ?proposalDate . }
    OPTIONAL { ?adopter ${ADOPTION} ?proposal . }
    OPTIONAL {
      ?proposal (cdm:work_part_of_dossier|^cdm:dossier_initiated_by_act_preparatory|^cdm:dossier_produces_resource_legal) ?dossier .
      ${partialDossierPattern('?dossier')}
      OPTIONAL { ?dossier (cdm:dossier_adopted-proposal|cdm:dossier_withdrawn-proposal|cdm:dossier_not-adopted-proposal) ?terminal . }
    }
  }`;
  const incomplete =
    'CELLAR returned incomplete amendment proposal data. Retry amendment_proposed_by with eurlex_get_relations.';
  let bindings: SparqlBinding[];
  try {
    bindings = await svc.query(query, ctx, { timeoutMs: BEST_EFFORT_READ_TIMEOUT_MS });
  } catch (error) {
    if (!isDegradableCellarError(error, ctx.signal)) throw error;
    return { complete: false, notice: incomplete };
  }
  const proposals = new Map<string, string>();
  const excluded = new Set<string>();
  let partial = !bindings.length;
  for (const binding of bindings) {
    const id = value(binding, 'proposalId');
    if (!id) {
      partial = true;
      continue;
    }
    if (!/^5\d{4}[PJ]C\d/.test(id)) continue;
    if (
      value(binding, 'adopter') ||
      CellarSparqlService.parseBoolean(value(binding, 'terminal')) === true
    ) {
      excluded.add(id);
      continue;
    }
    const date = cellarDate(value(binding, 'proposalDate')?.slice(0, 10));
    if (!date || hasPartialDossier(binding)) {
      partial = true;
      excluded.add(id);
      continue;
    }
    proposals.set(id, date);
  }
  const names = [...proposals]
    .filter(([id]) => !excluded.has(id))
    .map(([id, date]) => `${id} (${date})`)
    .sort();
  const sentence = names.length
    ? `CELLAR lists amendment proposals ${names.join(', ')} without a recorded adopting act, adoption, withdrawal or non-adoption. This does not establish that they are pending. See amendment_proposed_by in eurlex_get_relations.`
    : undefined;
  return {
    complete: !partial,
    notice: [sentence, partial ? incomplete : undefined].filter(Boolean).join(' ') || undefined,
  };
}
