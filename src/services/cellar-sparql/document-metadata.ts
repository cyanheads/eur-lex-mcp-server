/**
 * @fileoverview CELLAR facts shared by views of the same document.
 * @module services/cellar-sparql/document-metadata
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import { BoundedCache } from '@cyanheads/mcp-ts-core/utils';
import {
  actCitationQuery,
  dateAmendmentsQuery,
  fetchUnmergedAmendments,
  isActCitationPartial,
  readActCitation,
  readDateAmendments,
} from '@/services/cellar-sparql/act-citation.js';
import { CASE_LAW_FACTS, fetchCaseLawFacts } from '@/services/cellar-sparql/case-law-facts.js';
import {
  ENG_LANGUAGE_URI,
  LANGUAGE_AUTHORITY_URI,
  resolveResourceTypeLabels,
} from '@/services/cellar-sparql/cdm-labels.js';
import { CellarSparqlService } from '@/services/cellar-sparql/cellar-sparql-service.js';
import { fetchCorrigenda } from '@/services/cellar-sparql/corrigenda.js';
import {
  CONS_TEXT_RESOURCE_TYPE_URI,
  celexLiteral,
} from '@/services/cellar-sparql/eli-resolution.js';
import { INCOMPLETE_WORK } from '@/services/cellar-sparql/incomplete-works.js';
import { fetchLegislationSummaries } from '@/services/cellar-sparql/legislation-summaries.js';
import { fetchLegislativeProcedures } from '@/services/cellar-sparql/legislative-procedures.js';
import { fetchNationalDecisions } from '@/services/cellar-sparql/national-decisions.js';
import {
  PROPOSES_AMENDMENT,
  proposalNotice,
} from '@/services/cellar-sparql/proposed-amendments.js';
import {
  type ConsolidationContext,
  isConsolidatedCelex,
} from '@/services/cellar-sparql/relation-traversal.js';
import { cellarDate, UNDATED_PLACEHOLDER } from '@/services/cellar-sparql/sort-window.js';
import type { SparqlBinding } from '@/services/cellar-sparql/types.js';
import {
  readVoidingRulings,
  VOIDING_RULINGS_SELECT,
  voidingRulingsPattern,
} from '@/services/cellar-sparql/voiding-rulings.js';
import { fetchWorkAgents } from '@/services/cellar-sparql/work-agents.js';
import { isCaseLawCelex } from '@/services/eurlex-content/act-structure.js';
import {
  type EurLexLanguage,
  LANGUAGE_TO_ISO_639_2,
} from '@/services/eurlex-content/eurlex-content-service.js';

/** Bound each multi-valued dimension independently of the others. */
const META_DIMENSION_LIMIT = 100;
const OPEN_ENDED_VALIDITY = '9999-12-31';

/** Sparse national-measure citation facts retain CELLAR's lexical strings. */
export const NationalMeasureSchema = z.object({
  journal: z.string().optional().describe('National official journal name; absent if unrecorded.'),
  number: z
    .string()
    .optional()
    .describe('Official journal issue number, verbatim; absent if unrecorded.'),
  pages: z
    .string()
    .optional()
    .describe('Official journal pages (leading zeroes kept); absent if unrecorded.'),
  publication_date: z
    .string()
    .optional()
    .describe(
      `National journal publication date (distinct from document date); absent if unrecorded or ${UNDATED_PLACEHOLDER}.`,
    ),
  notification_date: z
    .string()
    .optional()
    .describe(
      `Notification date (not proof of complete transposition); absent if unrecorded or ${UNDATED_PLACEHOLDER}.`,
    ),
});

/** Read the served work's identity and, for a consolidation, its base act's facts. */
export async function readDocumentMetadata(
  sparqlSvc: CellarSparqlService,
  ctx: Context,
  {
    workUri,
    celex,
    language,
    today,
    includeProcedureEvents,
    consolidationData,
    identityNotice,
    partialWork,
  }: {
    workUri: string;
    celex: string;
    language: EurLexLanguage;
    today: string;
    includeProcedureEvents: boolean;
    consolidationData: ConsolidationContext | undefined;
    identityNotice: string | undefined;
    partialWork: boolean;
  },
) {
  const baseAct = consolidationData?.base;
  const actWork = baseAct?.workUri ?? workUri;
  const currentConsolidated =
    baseAct && consolidationData?.current?.celex === celex ? consolidationData.current : undefined;
  // Two of the in-force reasons (#111) ride the core query as aggregates: the
  // latest end of validity and the CELEX of every act explicitly repealing this
  // one. The end date aggregates over STR(): CELLAR computes a grouped MIN/MAX
  // over an OPTIONAL xsd:date wrongly. The open-ended placeholder is filtered
  // inside its OPTIONAL, so the MAX sees only real dates on an act that records
  // one alongside it. The third, the earliest entry into force, is the first of
  // the dates of effect the citation query reads.
  //
  // A case-law record's ECLI rides it too (#117), by eurlex_lookup_celex's
  // rule: the resolved work's own, else the lowest any work of the CELEX
  // records, since the canonical work can carry none while a copy does.
  const caseLaw = isCaseLawCelex(celex);
  const ecliSelect = caseLaw
    ? '\n  (MIN(STR(?ownEcli)) AS ?ecli) (MIN(STR(?celexEcli)) AS ?anyEcli)'
    : '';
  const ecliPatterns = caseLaw
    ? `
  OPTIONAL { <${workUri}> cdm:case-law_ecli ?ownEcli . }
  OPTIONAL {
    ?celexWork cdm:resource_legal_id_celex ${celexLiteral(celex)} .
    ?celexWork cdm:case-law_ecli ?celexEcli .
  }`
    : '';
  // The rulings against an act (#256) ride it as well, so an act struck down is never
  // served as if CELLAR recorded no ruling. A case-law record reads its own fate among
  // the case-law facts.
  const rulingsSelect = caseLaw ? '' : `\n  ${VOIDING_RULINGS_SELECT}`;
  const rulingsPattern = caseLaw ? '' : voidingRulingsPattern(actWork);
  // The title is read in English and, for any other language, in that language
  // too (#133), each through its own expression variable: which one is served
  // is known only once the body settles on a language, and the metadata stays
  // one query. MAX(STR()) rather than SAMPLE picks the same title on every call
  // when the work carries several in that language.
  const languageTitleSelect =
    language === 'EN' ? '' : '\n  (MAX(STR(?languageTitleValue)) AS ?languageTitle)';
  const languageTitlePattern =
    language === 'EN'
      ? ''
      : `
  OPTIONAL {
    ?languageExpr cdm:expression_belongs_to_work <${workUri}> .
    ?languageExpr cdm:expression_uses_language <${LANGUAGE_AUTHORITY_URI}${LANGUAGE_TO_ISO_639_2[language].toUpperCase()}> .
    ?languageExpr cdm:expression_title ?languageTitleValue .
  }`;
  // The citation facts (#169) have their own query (#173), run beside the core
  // one: the served work's ELI, and the act's OJ reference, typed dates of
  // effect, and transposition deadlines. Folded into the core query, their
  // OPTIONALs multiplied its rows and cost more than the two queries run apart.
  //
  // Every type of the work rides as one space-separated `?type` (#197), as on
  // search rows, and the English title as its greatest value, so an empty title
  // literal CELLAR records beside the real one (12020W/PRO/01) never wins. The
  // row is one per date and in-force flag, whatever the row order.
  const citationQuery = actCitationQuery(workUri, actWork, baseAct ? baseAct.celex : celex);
  const coreQuery = `
SELECT ?date ?inForce
  (MAX(STR(?workCelex)) AS ?ownCelex)
  (MAX(STR(?linkedSummary)) AS ?summaryLink)
  (MAX(STR(?linkedProposal)) AS ?proposalLink)
  (GROUP_CONCAT(DISTINCT STR(?typeValue); separator=" ") AS ?type)
  (MAX(STR(?consDateValue)) AS ?consDate)
  (MAX(STR(?titleValue)) AS ?title)
  (MAX(STR(?endOfValidityDate)) AS ?endOfValidity)
  (GROUP_CONCAT(DISTINCT STR(?incompleteWork); separator=" ") AS ?incompleteRepealers)
  (GROUP_CONCAT(DISTINCT STR(?repealerCelex); separator=" ") AS ?repealedBy)${rulingsSelect}${ecliSelect}${languageTitleSelect}
WHERE {${ecliPatterns}
  OPTIONAL { <${workUri}> cdm:resource_legal_id_celex ?workCelex . }
  OPTIONAL { ?linkedSummary cdm:summary_legislation_eu_summarizes_resource_legal <${actWork}> ; cdm:summary_legislation_eu_obsolete false . }
  OPTIONAL { ?linkedProposal ${PROPOSES_AMENDMENT} <${actWork}> . }
  OPTIONAL { <${workUri}> cdm:work_has_resource-type ?typeValue . }
  OPTIONAL { <${workUri}> cdm:work_date_document ?date . }
  OPTIONAL { <${workUri}> cdm:act_consolidated_date ?consDateValue . }
  OPTIONAL {
    ?expr cdm:expression_belongs_to_work <${workUri}> .
    ?expr cdm:expression_uses_language <${ENG_LANGUAGE_URI}> .
    ?expr cdm:expression_title ?titleValue .
  }${languageTitlePattern}
  OPTIONAL { <${actWork}> cdm:resource_legal_in-force ?inForce . }
  OPTIONAL {
    <${actWork}> cdm:resource_legal_date_end-of-validity ?endOfValidityDate .
    FILTER(STR(?endOfValidityDate) != "${OPEN_ENDED_VALIDITY}")
  }
  OPTIONAL {
    ?repealer cdm:resource_legal_repeals_resource_legal <${actWork}> .
    ?repealer cdm:resource_legal_id_celex ?repealerCelex .
  }
  OPTIONAL {
    ?incompleteWork cdm:resource_legal_repeals_resource_legal <${actWork}> .
    ${INCOMPLETE_WORK}
  }${rulingsPattern}
} GROUP BY ?date ?inForce LIMIT 5`;
  // Legal bases and EuroVoc subjects resolve inline (#67): each dimension
  // query joins the identifying literal (CELEX / language-filtered
  // skos:prefLabel) as an OPTIONAL and groups per URI, so the label rides the
  // same round trip and a URI with no label still yields its row. Anchoring on
  // VALUES ?work + BIND(IF(EXISTS ...)) with the pattern inside OPTIONAL (#299)
  // returns a sentinel row distinguishing a zero-row full replica ("1") from a
  // split-brain partial replica ("0") with zero extra requests.
  const legalBasisQuery = `
SELECT ?legalBasis (SAMPLE(?celexValue) AS ?celex) ?hasCelex WHERE {
  VALUES ?work { <${actWork}> }
  BIND(IF(EXISTS { ?work cdm:resource_legal_id_celex ?_c . }, 1, 0) AS ?hasCelex)
  OPTIONAL {
    <${actWork}> cdm:resource_legal_based_on_resource_legal ?legalBasis .
    OPTIONAL { ?legalBasis cdm:resource_legal_id_celex ?celexValue . }
  }
} GROUP BY ?legalBasis ?hasCelex LIMIT ${META_DIMENSION_LIMIT}`;
  const eurovocQuery = `
SELECT ?eurovoc (SAMPLE(?labelValue) AS ?label) ?hasCelex WHERE {
  VALUES ?work { <${actWork}> }
  BIND(IF(EXISTS { ?work cdm:resource_legal_id_celex ?_c . }, 1, 0) AS ?hasCelex)
  OPTIONAL {
    <${actWork}> cdm:work_is_about_concept_eurovoc ?eurovoc .
    OPTIONAL {
      ?eurovoc skos:prefLabel ?labelValue .
      FILTER(LANG(?labelValue) = "${language.toLowerCase()}")
    }
  }
} GROUP BY ?eurovoc ?hasCelex LIMIT ${META_DIMENSION_LIMIT}`;

  const nationalQuery = `SELECT ?field (MIN(STR(?rawValue)) AS ?value) ?hasCelex WHERE {
  VALUES ?work { <${workUri}> }
  BIND(IF(EXISTS { ?work cdm:resource_legal_id_celex ?_c . }, 1, 0) AS ?hasCelex)
  OPTIONAL {
    VALUES (?predicate ?field) {
      (cdm:measure_national_implementing_name_official_journal "journal")
      (cdm:measure_national_implementing_number_official_journal "number")
      (cdm:measure_national_implementing_page_official_journal "pages")
      (cdm:measure_national_implementing_date_official_journal "publication_date")
      (cdm:measure_national_implementing_date_notification "notification_date")
    }
    <${workUri}> ?predicate ?rawValue .
  }
} GROUP BY ?field ?hasCelex LIMIT 5`;
  // A case-law record reads the facts CELLAR records on the case (#178), from
  // its resolved work; any other act the legislative procedures it belongs to
  // (#180), from its base act for a consolidated text. No case-law work links
  // to a procedure dossier, so each kind sends only the query that can match.
  // The article locations the act's amending acts changed (#188) are read
  // alongside, for legislation only, and matched to the articles setting its dates
  // of effect once the citation row is in.
  //
  // The corrigenda (#242) are read for the work served, never a consolidated text's
  // base act: no corrigendum corrects a consolidated text (none of the 29,722
  // corrects edges targets a sector-0 work, 2026-12-18), so one is not asked about.
  // Case law sends no read either; eurlex_get_relations lists its rectification
  // orders under corrected_by. Best-effort, as the unmerged-amendments read is, each
  // ending at its own deadline inside the budget the call's queries share.
  const [
    coreBindings,
    citationBindings,
    agents,
    legalBasisBindings,
    eurovocBindings,
    nationalBindings,
    nationalDecisions,
    caseLawFacts,
    proceduresResult,
    dateAmendmentBindings,
    unmergedAmendments,
    corrigenda,
  ] = await Promise.all([
    sparqlSvc.query(coreQuery, ctx),
    sparqlSvc.query(citationQuery, ctx),
    fetchWorkAgents(sparqlSvc, actWork, ctx),
    sparqlSvc.query(legalBasisQuery, ctx),
    sparqlSvc.query(eurovocQuery, ctx),
    celex.startsWith('7') ? sparqlSvc.query(nationalQuery, ctx) : Promise.resolve([]),
    fetchNationalDecisions(sparqlSvc, [{ celex_number: celex, work_uri: workUri }], ctx),
    caseLaw
      ? fetchCaseLawFacts(sparqlSvc, [workUri], CASE_LAW_FACTS, ctx)
      : Promise.resolve(undefined),
    caseLaw
      ? Promise.resolve({ procedures: [], partialMetadata: false, eventsRead: 'read' as const })
      : fetchLegislativeProcedures(sparqlSvc, actWork, ctx, includeProcedureEvents),
    caseLaw ? Promise.resolve([]) : sparqlSvc.query(dateAmendmentsQuery(actWork), ctx),
    currentConsolidated && !caseLaw
      ? fetchUnmergedAmendments(sparqlSvc, actWork, currentConsolidated.asOf, today, ctx)
      : Promise.resolve(undefined),
    caseLaw || isConsolidatedCelex(celex)
      ? Promise.resolve(undefined)
      : fetchCorrigenda(sparqlSvc, workUri, ctx),
  ]);

  /** One entry per distinct URI, carrying the companion literal when bound. */
  const collectResolved = (
    bindings: SparqlBinding[],
    uriVariable: string,
    literalVariable: string,
  ): { uri: string; literal?: string }[] => {
    const byUri = new Map<string, string | undefined>();
    for (const b of bindings) {
      const uri = CellarSparqlService.bindingValue(b, uriVariable);
      if (!uri) continue;
      const literal = CellarSparqlService.bindingValue(b, literalVariable);
      if (!byUri.has(uri) || (literal && !byUri.get(uri))) byUri.set(uri, literal);
    }
    return [...byUri].map(([uri, literal]) => ({ uri, ...(literal ? { literal } : {}) }));
  };

  const hasMissingCelex = (bindings: readonly SparqlBinding[]) =>
    bindings.some((b) => CellarSparqlService.bindingValue(b, 'hasCelex') === '0');

  const first = coreBindings[0];
  const [summaries, proposalGuidance] = await Promise.all([
    CellarSparqlService.bindingValue(first, 'summaryLink')
      ? fetchLegislationSummaries(sparqlSvc, actWork, language, ctx)
      : [],
    CellarSparqlService.bindingValue(first, 'proposalLink')
      ? proposalNotice(sparqlSvc, actWork, ctx)
      : undefined,
  ]);
  const citation = readActCitation(citationBindings[0]);
  const nationalMeasure = NationalMeasureSchema.parse(
    Object.fromEntries(
      nationalBindings.flatMap((binding) => {
        const field = CellarSparqlService.bindingValue(binding, 'field');
        const raw = CellarSparqlService.bindingValue(binding, 'value');
        // publication_date and notification_date carry CELLAR's undated placeholder too.
        const value = field?.endsWith('_date') ? cellarDate(raw) : raw;
        return field && value ? [[field, value]] : [];
      }),
    ),
  );
  const ownCelex = CellarSparqlService.bindingValue(first, 'ownCelex');
  const consDate = cellarDate(CellarSparqlService.bindingValue(first, 'consDate'));
  const unlinkedPartialConsolidated =
    isConsolidatedCelex(celex) && !baseAct && consDate !== undefined;
  const actWorkPartial =
    !unlinkedPartialConsolidated &&
    (isActCitationPartial(citationBindings[0]) ||
      agents.partialMetadata ||
      hasMissingCelex(legalBasisBindings) ||
      hasMissingCelex(eurovocBindings) ||
      proceduresResult.partialMetadata);
  const partialMetadata =
    partialWork ||
    (!ownCelex && !(isConsolidatedCelex(celex) && consDate !== undefined)) ||
    actWorkPartial ||
    hasMissingCelex(nationalBindings);
  const incompleteRepealers = CellarSparqlService.bindingValue(first, 'incompleteRepealers');
  const resourceType =
    resolveResourceTypeLabels(CellarSparqlService.bindingValue(first, 'type')) ??
    (consDate ? resolveResourceTypeLabels(CONS_TEXT_RESOURCE_TYPE_URI) : undefined);
  const date = cellarDate(CellarSparqlService.bindingValue(first, 'date')) ?? consDate;
  return {
    workUri,
    identityNotice,
    partialMetadata,
    summaries,
    proposalGuidance: proposalGuidance?.notice,
    // A usable reply can still be missing facts. Never retain a transient gap
    // or a partial consolidated replica whose date kept it readable.
    complete:
      !!ownCelex &&
      !partialMetadata &&
      !identityNotice &&
      !nationalDecisions.notice &&
      summaries !== undefined &&
      proposalGuidance?.complete !== false &&
      proceduresResult.eventsRead === 'read' &&
      !incompleteRepealers &&
      (!corrigenda || (corrigenda.kind === 'read' && !corrigenda.notice)) &&
      (!unmergedAmendments ||
        (unmergedAmendments.kind === 'checked' && !unmergedAmendments.notice)),
    nationalMeasure: Object.keys(nationalMeasure).length ? nationalMeasure : undefined,
    nationalDecision: nationalDecisions.byWork.get(workUri),
    nationalDecisionNotice: nationalDecisions.notice,
    baseActCelex: baseAct?.celex,
    resourceType,
    date,
    title: CellarSparqlService.bindingValue(first, 'title'),
    languageTitle: CellarSparqlService.bindingValue(first, 'languageTitle'),
    ecli:
      CellarSparqlService.bindingValue(first, 'ecli') ||
      CellarSparqlService.bindingValue(first, 'anyEcli'),
    inForce: CellarSparqlService.parseBoolean(CellarSparqlService.bindingValue(first, 'inForce')),
    // Every date of effect is a real cdm:resource_legal_date_entry-into-force value
    // (#187), sorted by date, so the first is the earliest entry into force.
    entryIntoForce: citation.dates_of_effect?.[0]?.date,
    // The MAX sees a no-date value only when the act records no real end date (#187).
    endOfValidity: cellarDate(CellarSparqlService.bindingValue(first, 'endOfValidity'))?.slice(
      0,
      10,
    ),
    incompleteRepealers,
    repealedBy: (CellarSparqlService.bindingValue(first, 'repealedBy') ?? '')
      .split(' ')
      .filter(Boolean)
      .sort(),
    voidingRulings: readVoidingRulings(first),
    citation,
    agents,
    legalBases: collectResolved(legalBasisBindings, 'legalBasis', 'celex').map(
      ({ uri, literal }) => ({ work_uri: uri, ...(literal ? { celex_number: literal } : {}) }),
    ),
    eurovoc: collectResolved(eurovocBindings, 'eurovoc', 'label').map(({ uri, literal }) => ({
      concept_uri: uri,
      ...(literal ? { label: literal } : {}),
    })),
    caseLawFacts: caseLawFacts?.get(workUri),
    procedures: proceduresResult.procedures,
    procedureEventsRead: proceduresResult.eventsRead,
    dateAmendments: readDateAmendments(
      dateAmendmentBindings,
      citationBindings[0],
      citation.deadlines,
    ),
    unmergedAmendments,
    corrigenda,
  };
}

interface DocumentSnapshot {
  context: ConsolidationContext;
  metaResult: Awaited<ReturnType<typeof readDocumentMetadata>>;
  servedCelex: string;
}

const snapshots = new WeakMap<CellarSparqlService, BoundedCache<DocumentSnapshot>>();

/** A redirect and the facts about the selected version must expire together. */
export function documentSnapshots(service: CellarSparqlService) {
  let cache = snapshots.get(service);
  if (!cache) {
    cache = new BoundedCache<DocumentSnapshot>({
      name: 'eurlex-document-metadata',
      maxBytes: 8 * 1024 * 1024,
      ttlMs: 5 * 60 * 1000,
    });
    snapshots.set(service, cache);
  }
  return cache;
}
