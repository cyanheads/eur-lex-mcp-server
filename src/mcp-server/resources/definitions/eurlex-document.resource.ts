/**
 * @fileoverview eurlex://document/{celexNumber} — Metadata snapshot for a CELLAR work.
 * @module mcp-server/resources/definitions/eurlex-document
 */

import { resource, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  actCitationQuery,
  isActCitationPartial,
  readActCitation,
} from '@/services/cellar-sparql/act-citation.js';
import {
  ENG_LANGUAGE_URI,
  parseCaseLawTitle,
  resolveResourceTypeLabels,
} from '@/services/cellar-sparql/cdm-labels.js';
import {
  BEST_EFFORT_READ_TIMEOUT_MS,
  isDegradableCellarError,
  SOURCE_CELEX_MAX_LENGTH,
} from '@/services/cellar-sparql/cellar-read.js';
import {
  CellarSparqlService,
  getCellarSparqlService,
} from '@/services/cellar-sparql/cellar-sparql-service.js';
import { consolidationFields } from '@/services/cellar-sparql/consolidation-fields.js';
import {
  CELEX_PATTERN,
  CONS_TEXT_RESOURCE_TYPE_URI,
  normalizeCelex,
} from '@/services/cellar-sparql/eli-resolution.js';
import { endNotice, futureEnd } from '@/services/cellar-sparql/end-dates.js';
import { celexMissError, findHeldCelex } from '@/services/cellar-sparql/held-celex.js';
import { fetchLegislativeProcedures } from '@/services/cellar-sparql/legislative-procedures.js';
import { fetchNationalDecisions } from '@/services/cellar-sparql/national-decisions.js';
import { procedureEventNotice } from '@/services/cellar-sparql/procedure-events.js';
import {
  type ConsolidationContext,
  findConsolidation,
  isConsolidatedCelex,
} from '@/services/cellar-sparql/relation-traversal.js';
import { cellarDate, UNDATED_PLACEHOLDERS } from '@/services/cellar-sparql/sort-window.js';
import type { SparqlBinding } from '@/services/cellar-sparql/types.js';
import {
  readVoidingRulings,
  VOIDING_RULINGS_SELECT,
  voidingRulingFields,
  voidingRulingsPattern,
} from '@/services/cellar-sparql/voiding-rulings.js';
import { fetchWorkAgents } from '@/services/cellar-sparql/work-agents.js';
import {
  PARTIAL_METADATA_NOTICE,
  resolveCelexViaNotice,
  resolveRequestedCelex,
} from '@/services/cellar-sparql/work-resolution.js';
import { isCaseLawCelex } from '@/services/eurlex-content/act-structure.js';
import { getEurLexContentService } from '@/services/eurlex-content/eurlex-content-service.js';

/** Per-dimension row cap for the legal-basis and EuroVoc queries. */
const DIMENSION_LIMIT = 100;

/** One entry per distinct URI, carrying the companion literal when bound. */
function collectResolved(
  bindings: SparqlBinding[],
  uriVariable: string,
  literalVariable: string,
): { uri: string; literal?: string }[] {
  const byUri = new Map<string, string | undefined>();
  for (const b of bindings) {
    const uri = CellarSparqlService.bindingValue(b, uriVariable);
    if (!uri) continue;
    const literal = CellarSparqlService.bindingValue(b, literalVariable);
    if (!byUri.has(uri) || (literal && !byUri.get(uri))) byUri.set(uri, literal);
  }
  return [...byUri].map(([uri, literal]) => ({ uri, ...(literal ? { literal } : {}) }));
}

export const eurlex_document_resource = resource('eurlex://document/{celexNumber}', {
  name: 'EUR-Lex document metadata',
  description: `Metadata snapshot for a CELLAR work by CELEX number — human-readable document type (each type, comma-separated, for a work filed under several), authors by English authority label (an EU institution or body, a member state, an MEP, or a national court; each usable as the author_institution filter of eurlex_search_documents), Advocates General of a case-law record (from CELLAR's link, or from the English title when CELLAR links none), date, English title (recorded work title fallback for national decisions, with countries and ecli when available), in-force flag, recorded end_dates and the latest future end_of_validity for an act in force excluding partial ends and terms of office, the CELEX numbers of the rulings that annulled an act (declared_void_by), any of those annulling rulings themselves set aside on appeal (declared_void_by_set_aside: [{ ruling, set_aside_by }]), or rulings that declared an act invalid (declared_invalid_by), in whole or in part and whatever the in-force flag says (each absent when CELLAR records none, and for case law; eurlex_get_document names the provisions), ELI (eli), Official Journal reference (oj_reference, e.g. OJ L 119, 4.5.2016, p. 1–88), every date of effect with its type and the clause that sets it (dates_of_effect: [{ date, type?, provision? }], type one of entry_into_force, application, partial_application, provisional_application, takes_effect, takes_partial_effect; provision e.g. Article 113(a), numbered as CELLAR records it), deadlines by provision (deadlines), a directive's transposition deadlines (transposition_deadlines), each list leaving out the values CELLAR records for no date (${UNDATED_PLACEHOLDERS.join(', ')}) and reading CELLAR's dates, which can lag an amending act that moves one (eurlex_get_document names such an act and the current consolidated version, whose text states the dates that apply), legal basis acts (work URI plus CELEX), EuroVoc subjects (concept URI plus English label), and the legislative procedures the act belongs to, sorted (procedures: [{ reference, status?, withdrawal_date?, adopted_acts?, latest_events? }], reference e.g. 2021/0106(COD), status one of adopted, withdrawn, pending, not_adopted and absent when CELLAR flags none or several, withdrawal_date when CELLAR flags the procedure withdrawn, adopted_acts the CELEX numbers the procedure produced, latest_events the steps on its newest date). A consolidated text keeps its own type, date, title, and ELI, and reports its base act (base_act_celex) with that act's authors, in-force flag, rulings, OJ reference, dates of effect, transposition deadlines, legal bases, subjects, and procedures. When a consolidation is in effect, current_consolidated_celex and consolidated_as_of identify it. is_superseded flags a newer consolidation in effect than the requested text. This does not imply repeal or guarantee all amendments are merged. notice discloses incomplete metadata, copy or version checks. A CELEX containing "/" (a treaty text, a protocol, an OJ C publication such as C/2026/01099) is read with each "/" encoded as %2F: eurlex://document/12016E%2FTXT.`,
  mimeType: 'application/json',
  params: z.object({
    celexNumber: z
      .string()
      .overwrite(normalizeCelex)
      .regex(
        CELEX_PATTERN,
        'celexNumber must be a CELEX identifier — a sector character followed by the year, type letters, and number (e.g. 32016R0679). Resolve a citation to its CELEX with eurlex_lookup_celex first.',
      )
      .describe(
        'CELEX number of the EU act (e.g. 32016R0679 for GDPR), percent-decoded once, then trimmed and uppercased before validation. A CELEX containing "/" is sent with each "/" encoded as %2F (12016E/TXT as 12016E%2FTXT), since a literal "/" ends the template variable.',
      ),
  }),

  errors: [
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No CELLAR work holds the CELEX number. One numbering convention away from a CELEX CELLAR holds — a consolidated CELEX with no date or a date no version carries, a (nn) suffix missing or extra, a number not zero-padded to four digits, or to three for a Lisbon treaty article — each held CELEX is named in the message and in data.held_celex.',
      recovery:
        'Confirm the CELEX number with eurlex_lookup_celex, then read the resource again with the CELEX it returns.',
    },
    {
      reason: 'sparql_error',
      code: JsonRpcErrorCode.ValidationError,
      when: 'CELLAR rejected a query this read sent to resolve the CELEX or read its metadata.',
      recovery:
        'Fetch the same metadata with the eurlex_get_document tool, passing celex_number and content_mode "metadata_only".',
      thrownBy: 'service',
    },
    {
      reason: 'sparql_timeout',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: "A query this read sent to CELLAR ran past the time budget the read's queries share (retryable: CELLAR's response time varies, so a later read can finish), or CELLAR refused it as too costly to run (not retryable: the same query is refused again). Neither is retried within the read, apart from one re-send, inside the same budget, of a lookup CELLAR leaves unanswered for 20 s.",
      recovery:
        'When the error is retryable, read the resource again shortly; or fetch the metadata with the eurlex_get_document tool and content_mode "metadata_only".',
      thrownBy: 'service',
    },
    {
      reason: 'sparql_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'CELLAR SPARQL returned an outage, network failure, non-JSON body, or empty HTTP 202 throttle.',
      recovery:
        'Retry reading the resource shortly if CELLAR had a temporary outage; if throttled (HTTP 202), wait about a minute before calling again.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'request_too_large',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A query built from the CELEX number is over the 8,192 bytes CELLAR accepts in one request, which only a value thousands of characters long reaches. It is refused before it is sent.',
      recovery:
        "Read the resource with the CELEX number as CELLAR writes it (e.g. 32016R0679): no CELEX is long enough to reach CELLAR's 8,192-byte request limit, so a value this long names no work.",
      thrownBy: 'service',
    },
  ],

  async handler(params, ctx) {
    const svc = getCellarSparqlService();
    const celexNumber = params.celexNumber.trim();

    // The CELEX resolves to one work first (#97): CELLAR holds some CELEX numbers
    // under several works, and a CELEX-keyed join would read the union of all of
    // them. Every metadata query then keys on the resolved work's IRI.
    //
    // A consolidated text (sector 0) resolves in one read through findConsolidation
    // (#110, #295), returning its own work URI (even when unlinked or on a partial
    // SPARQL replica) alongside its linked base act, eliminating split-brain between
    // two separate queries.
    let workUri: string | undefined;
    let consolidation: ConsolidationContext | undefined;
    let resolvedPartial = false;
    let identityNotice: string | undefined;
    if (isConsolidatedCelex(celexNumber)) {
      consolidation = await findConsolidation(svc, celexNumber, ctx);
      workUri = consolidation.requestedWorkUri;
    } else {
      const resolved = await resolveRequestedCelex(svc, [celexNumber], ctx);
      workUri = resolved.works.get(celexNumber);
      identityNotice = resolved.notice;
    }
    if (!workUri) {
      // #296 Step 1–2: before findHeldCelex, check CELLAR's identifiers notice on a CELEX miss.
      let resolverUnchecked: string | undefined;
      if (celexNumber.length <= SOURCE_CELEX_MAX_LENGTH) {
        const fallback = await resolveCelexViaNotice(
          svc,
          getEurLexContentService(),
          celexNumber,
          ctx,
        );
        if (fallback.kind === 'full' || fallback.kind === 'partial') {
          workUri = fallback.workUri;
          resolvedPartial = fallback.kind === 'partial';
        } else if (fallback.kind === 'unchecked') {
          resolverUnchecked = fallback.sentence;
        }
      }
      if (!workUri) {
        // A CELEX one numbering convention away from a held CELEX names it (#196).
        const miss = celexMissError(
          `No CELLAR work found for CELEX: ${celexNumber}`,
          await findHeldCelex(svc, celexNumber, ctx),
          resolverUnchecked,
        );
        throw ctx.fail('not_found', miss.message, { celexNumber, ...miss.data }, miss.options);
      }
    }
    const baseAct = consolidation?.base;
    const actWork = baseAct?.workUri ?? workUri;

    /** Read all types, the greatest title (so a blank never wins) and rulings
     * against an act in the same query as eurlex_get_document. */
    const caseLaw = isCaseLawCelex(celexNumber);
    const sparql = `
SELECT ?date ?inForce
  (MAX(STR(?workCelex)) AS ?ownCelex)
  (GROUP_CONCAT(DISTINCT STR(?typeValue); separator=" ") AS ?type)
  (MAX(STR(?consDateValue)) AS ?consDate)
  (MAX(STR(?titleValue)) AS ?title)${caseLaw ? '' : `\n  ${VOIDING_RULINGS_SELECT}`}
WHERE {
  OPTIONAL { <${workUri}> cdm:resource_legal_id_celex ?workCelex . }
  OPTIONAL { <${workUri}> cdm:work_has_resource-type ?typeValue . }
  OPTIONAL { <${workUri}> cdm:work_date_document ?date . }
  OPTIONAL { <${workUri}> cdm:act_consolidated_date ?consDateValue . }
  OPTIONAL {
    ?expr cdm:expression_belongs_to_work <${workUri}> .
    ?expr cdm:expression_uses_language <${ENG_LANGUAGE_URI}> .
    ?expr cdm:expression_title ?titleValue .
  }
  OPTIONAL { <${actWork}> cdm:resource_legal_in-force ?inForce . }${caseLaw ? '' : voidingRulingsPattern(actWork)}
} GROUP BY ?date ?inForce LIMIT 5`;
    // The citation facts (#169) come from their own query (#173), the one
    // eurlex_get_document runs: the served work's ELI, the act's OJ reference,
    // typed dates of effect, and transposition deadlines.
    const citationSparql = actCitationQuery(
      workUri,
      actWork,
      baseAct ? baseAct.celex : celexNumber,
    );

    // Legal bases and EuroVoc subjects are fetched per dimension (never a
    // cross-product with the core rows) with their identifying literal joined as
    // an OPTIONAL, matching eurlex_get_document (#67). Anchoring on VALUES ?work +
    // BIND(IF(EXISTS ...)) with the pattern inside OPTIONAL (#299) surfaces a
    // split-brain partial replica without false positives on zero-row works. The
    // resource has no language input, so labels are English.
    const legalBasisSparql = `
SELECT ?legalBasis (SAMPLE(?celexValue) AS ?celex) ?hasCelex WHERE {
  VALUES ?work { <${actWork}> }
  BIND(IF(EXISTS { ?work cdm:resource_legal_id_celex ?_c . }, 1, 0) AS ?hasCelex)
  OPTIONAL {
    <${actWork}> cdm:resource_legal_based_on_resource_legal ?legalBasis .
    OPTIONAL { ?legalBasis cdm:resource_legal_id_celex ?celexValue . }
  }
} GROUP BY ?legalBasis ?hasCelex LIMIT ${DIMENSION_LIMIT}`;
    const eurovocSparql = `
SELECT ?eurovoc (SAMPLE(?labelValue) AS ?label) ?hasCelex WHERE {
  VALUES ?work { <${actWork}> }
  BIND(IF(EXISTS { ?work cdm:resource_legal_id_celex ?_c . }, 1, 0) AS ?hasCelex)
  OPTIONAL {
    <${actWork}> cdm:work_is_about_concept_eurovoc ?eurovoc .
    OPTIONAL {
      ?eurovoc skos:prefLabel ?labelValue .
      FILTER(LANG(?labelValue) = "en")
    }
  }
} GROUP BY ?eurovoc ?hasCelex LIMIT ${DIMENSION_LIMIT}`;

    // Authors come from their own query, shared with eurlex_get_document (#96),
    // never from rows cross-joined with the single-valued fields. So do the
    // legislative procedures (#180), which no case-law work belongs to.
    const [
      bindings,
      citationBindings,
      agents,
      national,
      legalBasisBindings,
      eurovocBindings,
      proceduresResult,
      versions,
    ] = await Promise.all([
      svc.query(sparql, ctx),
      svc.query(citationSparql, ctx),
      fetchWorkAgents(svc, actWork, ctx),
      fetchNationalDecisions(svc, [{ celex_number: celexNumber, work_uri: workUri }], ctx),
      svc.query(legalBasisSparql, ctx),
      svc.query(eurovocSparql, ctx),
      caseLaw
        ? { procedures: [], partialMetadata: false, eventsRead: 'read' as const }
        : fetchLegislativeProcedures(svc, actWork, ctx),
      // Sector 0 already resolved its identity and base. Only the extra check can degrade.
      consolidation ??
        (caseLaw
          ? {}
          : findConsolidation(
              {
                query: (q, context) =>
                  svc.query(q, context, { timeoutMs: BEST_EFFORT_READ_TIMEOUT_MS }),
              },
              celexNumber,
              ctx,
            ).catch((error: unknown) => {
              if (!isDegradableCellarError(error, ctx.signal)) throw error;
              ctx.log.warning('CELLAR did not answer the consolidation check', { celexNumber });
              return;
            })),
    ]);

    const hasMissingCelex = (rows: readonly SparqlBinding[]) =>
      rows.some((b) => CellarSparqlService.bindingValue(b, 'hasCelex') === '0');

    const first = bindings[0];
    const result: Record<string, unknown> = { celex_number: celexNumber, work_uri: workUri };
    if (baseAct) result.base_act_celex = baseAct.celex;
    if (versions) Object.assign(result, consolidationFields(celexNumber, versions));

    // Resolve the raw CDM authority URIs to human-readable labels, matching the
    // eurlex_get_document tool (previously the resource leaked the raw URI).
    const ownCelex = CellarSparqlService.bindingValue(first, 'ownCelex');
    const consDate = cellarDate(CellarSparqlService.bindingValue(first, 'consDate'));
    const unlinkedPartialConsolidated =
      isConsolidatedCelex(celexNumber) && !baseAct && consDate !== undefined;
    const actWorkPartial =
      !unlinkedPartialConsolidated &&
      (isActCitationPartial(citationBindings[0]) ||
        agents.partialMetadata ||
        hasMissingCelex(legalBasisBindings) ||
        hasMissingCelex(eurovocBindings) ||
        proceduresResult.partialMetadata);
    const partialMetadata =
      resolvedPartial ||
      (!ownCelex && !(isConsolidatedCelex(celexNumber) && consDate !== undefined)) ||
      actWorkPartial;
    const resourceType =
      resolveResourceTypeLabels(CellarSparqlService.bindingValue(first, 'type')) ??
      (consDate ? resolveResourceTypeLabels(CONS_TEXT_RESOURCE_TYPE_URI) : undefined);
    if (resourceType) result.resource_type = resourceType;
    const date = cellarDate(CellarSparqlService.bindingValue(first, 'date')) ?? consDate;
    if (date) result.date = date;
    const title = CellarSparqlService.bindingValue(first, 'title');
    const decision = national.byWork.get(workUri);
    if (decision) Object.assign(result, decision);
    if (title?.trim()) result.title = title;
    const inForce = CellarSparqlService.parseBoolean(
      CellarSparqlService.bindingValue(first, 'inForce'),
    );
    if (inForce !== undefined) result.in_force = inForce;
    Object.assign(result, voidingRulingFields(readVoidingRulings(first)));
    const citation = readActCitation(citationBindings[0]);
    Object.assign(result, citation);
    const recordedEnd = futureEnd(
      citation.end_dates,
      inForce,
      new Date().toISOString().slice(0, 10),
    );
    if (recordedEnd) result.end_of_validity = recordedEnd.date;

    // The first institution is the primary author_institution, the full set is
    // author_institutions; Advocates General are listed on their own (#96).
    const [primaryInstitution] = agents.institutions;
    if (primaryInstitution) {
      result.author_institution = primaryInstitution;
      result.author_institutions = agents.institutions;
    }
    if (agents.advocatesGeneral.length > 0) {
      result.advocates_general = agents.advocatesGeneral;
    } else if (caseLaw && title) {
      // #267: fall back to the English title only when CELLAR links no AG agent.
      const { advocateGeneral } = parseCaseLawTitle(title, date);
      if (advocateGeneral) result.advocates_general = [advocateGeneral];
    }

    const legalBasis = collectResolved(legalBasisBindings, 'legalBasis', 'celex').map(
      ({ uri, literal }) => ({ work_uri: uri, ...(literal ? { celex_number: literal } : {}) }),
    );
    if (legalBasis.length > 0) result.legal_basis = legalBasis;
    const eurovoc = collectResolved(eurovocBindings, 'eurovoc', 'label').map(
      ({ uri, literal }) => ({ concept_uri: uri, ...(literal ? { label: literal } : {}) }),
    );
    if (eurovoc.length > 0) result.eurovoc_subjects = eurovoc;
    if (proceduresResult.procedures.length > 0) result.procedures = proceduresResult.procedures;
    const partialNotice = partialMetadata ? PARTIAL_METADATA_NOTICE : undefined;
    const notice = [
      recordedEnd ? endNotice(recordedEnd) : undefined,
      procedureEventNotice(proceduresResult.eventsRead),
      national.notice,
      partialNotice,
      identityNotice !== partialNotice ? identityNotice : undefined,
      versions
        ? undefined
        : 'CELLAR did not answer the check for a current consolidated version. Retry to check for a newer text.',
    ]
      .filter(Boolean)
      .join(' ');
    if (notice) result.notice = notice;

    return result;
  },
});
