/**
 * @fileoverview eurlex_search_documents — Search EU legislation, case law, and preparatory acts.
 * @module mcp-server/tools/definitions/eurlex-search-documents
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { echoValue } from '@/mcp-server/tools/echo-value.js';
import { enumInput } from '@/mcp-server/tools/enum-input.js';
import {
  clampLimit,
  limitClampEnrichment,
  limitClampTrailer,
  ROW_LIMIT_CEILING,
} from '@/mcp-server/tools/limit-clamp.js';
import {
  escapeMarkdownHeading,
  renderNoticeBlockquote,
} from '@/mcp-server/tools/markdown-render.js';
import {
  OR_LIST,
  unsetFiltersHint,
  withTimeoutAlternative,
} from '@/mcp-server/tools/timeout-alternative.js';
import {
  canonicalEurovocConceptUri,
  ENG_LANGUAGE_URI,
  resolveResourceTypeLabels,
} from '@/services/cellar-sparql/cdm-labels.js';
import {
  CellarSparqlService,
  getCellarSparqlService,
} from '@/services/cellar-sparql/cellar-sparql-service.js';
import {
  authorNames,
  creatorClause,
  resolveAuthorPage,
} from '@/services/cellar-sparql/document-author.js';
import { isSafeSparqlIri, isValidCalendarDate } from '@/services/cellar-sparql/eli-resolution.js';
import { qualifyingEndPattern, realDateFilter } from '@/services/cellar-sparql/end-dates.js';
import {
  eurovocConceptClause,
  startNarrowerCount,
} from '@/services/cellar-sparql/eurovoc-hierarchy.js';
import {
  IN_FORCE_PATTERNS,
  IN_FORCE_VARIABLES,
  readFutureEnd,
  readInForce,
} from '@/services/cellar-sparql/in-force.js';
import {
  type CelexSector,
  isUnaccentedText,
  keywordMatchPattern,
  keywordTitlePhrase,
} from '@/services/cellar-sparql/keyword-match.js';
import { fetchLegalBases } from '@/services/cellar-sparql/legal-bases.js';
import {
  fetchLegislativeProceduresBatch,
  PROCEDURE_STATUS_VALUES,
} from '@/services/cellar-sparql/legislative-procedures.js';
import { fetchNationalDecisions } from '@/services/cellar-sparql/national-decisions.js';
import { isConsolidatedCelex } from '@/services/cellar-sparql/relation-traversal.js';
import {
  cellarDate,
  dateRangeFilters,
  effectiveWindowRoute,
  emptyOffsetNotice,
  isPastSortWindow,
  readWindowedPage,
  UNDATED_PLACEHOLDER,
  windowEndRoute,
  windowedLimit,
} from '@/services/cellar-sparql/sort-window.js';
import {
  CELLAR_REQUEST_LIMIT_BYTES,
  sparqlRequestBytes,
} from '@/services/cellar-sparql/sparql-request-body.js';
import {
  aliasRivalPattern,
  COPY_COLUMNS,
  columnValues,
  copyRowsNotice,
  type PerWorkColumns,
  resolveCelexWorkRows,
} from '@/services/cellar-sparql/work-resolution.js';
import { isCaseLawCelex } from '@/services/eurlex-content/act-structure.js';

const RESOURCE_TYPE_BASE = 'http://publications.europa.eu/resource/authority/resource-type/';

/** Documents served per call; a larger `limit` is clamped to it. */
const MAX_PAGE_SIZE = 100;
const EFFECTIVE_TYPES = ['effect', 'transposition', 'deadline', 'ends'] as const;
const EFFECTIVE_PREDICATES = {
  effect: 'cdm:resource_legal_date_entry-into-force',
  transposition: 'cdm:directive_date_transposition',
  deadline: 'cdm:resource_legal_date_deadline',
} as const;

const DOCUMENT_TYPES = [
  'REG',
  'DIR',
  'DEC',
  'TREATY',
  'JUDG',
  'OPIN_AG',
  'PROP',
  'REC',
  'COMMUNIC',
  'REPORT',
  'SWD',
  'AGREE',
] as const;
type DocumentType = (typeof DOCUMENT_TYPES)[number];

/**
 * A member of a document category: a CELLAR authority code, or a code admitted only
 * on works of one CELEX sector, for a code CELLAR gives to two kinds of document.
 */
type FamilyMember = string | { readonly code: string; readonly sector: CelexSector };

/**
 * Exact CELLAR authority codes admitted by each public document category.
 *
 * The resource-type authority scheme exposes these as separate top concepts, so
 * category membership cannot be derived from a hierarchy or URI prefix. Draft
 * regulation/directive/decision/recommendation concepts describe proposals and
 * are deliberately excluded from the corresponding adopted-act families.
 *
 * CELLAR types the protocols and declarations annexed to the Treaties (CELEX sector
 * 1) `TREATY` or `PROT`/`DECLAR` by no rule, and the protocols and declarations to
 * international agreements (sector 2) `PROT` and `DECLAR` too. TREATY therefore takes
 * `PROT` and `DECLAR` on sector-1 works only, and AGREE takes `PROT` on sector-2
 * works only, beside `AGREE_PROT`, which types agreement protocols since 2020 (#205).
 * The sector scopes a listed code; it never adds a code to a family. A consolidated
 * text is scoped by its basic act.
 *
 * AGREE leaves out `AGREE`, `AGREE_EUMS`, `AGREE_INTERINSTIT`, and `AGREE_INTERNAL`,
 * agreements within the EU. REPORT leaves out `OWNINI_REPORT`, which marks European
 * Parliament resolutions, and `VERBATIM_REPORT`; COMMUNIC leaves out `INFO_COMMUNIC`
 * ("Information"); no family takes `WORK_DOC` (#201).
 */
const DOCUMENT_TYPE_FAMILIES = {
  REG: ['REG', 'REG_ADOPT_INTERNATION', 'REG_DEL', 'REG_FINANC', 'REG_IMPL'],
  DIR: ['DIR', 'DIR_DEL', 'DIR_IMPL'],
  DEC: ['DEC', 'DEC_ADOPT_INTERNATION', 'DEC_DEL', 'DEC_ENTSCHEID', 'DEC_FRAMW', 'DEC_IMPL'],
  TREATY: ['TREATY', { code: 'PROT', sector: '1' }, { code: 'DECLAR', sector: '1' }],
  JUDG: ['JUDG'],
  OPIN_AG: ['OPIN_AG', 'VIEW_AG'],
  PROP: [
    'AMEND_PROP',
    'AMEND_PROP_DEC',
    'AMEND_PROP_DIR',
    'AMEND_PROP_REG',
    'JOINT_PROP_DEC',
    'JOINT_PROP_REG',
    'PROP_ACT',
    'PROP_DEC',
    'PROP_DEC_IMPL',
    'PROP_DEC_NO_ADDRESSEE',
    'PROP_DIR',
    'PROP_DRAFT',
    'PROP_JOINT_ACTION',
    'PROP_OPIN',
    'PROP_RECO',
    'PROP_REG',
    'PROP_REG_IMPL',
    'PROP_RES',
  ],
  REC: ['RECO', 'RECO_ADOPT_INTERNATION', 'RECO_DEC', 'RECO_RECO', 'RECO_REG'],
  COMMUNIC: ['COMMUNIC', 'JOINT_COMMUNIC', 'COMMUNIC_POSIT'],
  REPORT: [
    'REPORT',
    'JOINT_REPORT',
    'REPORT_SPECIAL',
    'REPORT_ANNUAL',
    'REPORT_ANNUAL_SPECIF',
    'REPORT_ANNUAL_DAS',
    'REPORT_ANNUAL_BUDGET',
    'REPORT_ANNUAL_EDF',
  ],
  SWD: [
    'SWD',
    'JOINT_SWD',
    'IMPACT_ASSESS',
    'IMPACT_ASSESS_SUM',
    'JOINT_IMPACT_ASSESS',
    'JOINT_IMPACT_ASSESS_SUM',
    'EVL',
    'EVL_SUM_EXE',
    'FC',
    'FC_SUM_EXE',
    'SYNOPSIS_REPORT_CONSULT',
    'JOINT_SYNOPSIS_REPORT_CONSULT',
  ],
  AGREE: [
    'AGREE_INTERNATION',
    'AGREE_PROT',
    'AGREE_AMEND',
    'CONVENTION',
    'EXCH_LET',
    'ARRANG',
    'MEMORANDUM_UNDERST',
    'WITHD_AGREE',
    { code: 'PROT', sector: '2' },
  ],
} as const satisfies Record<DocumentType, readonly FamilyMember[]>;

/**
 * CDM resource-type URI for consolidated texts. A point-in-time consolidation of
 * an act (e.g. 02014R0833-20260424) carries this type — NOT its base type (REG,
 * DIR, …). Its document category therefore comes from the basic act reached by
 * `cdm:act_consolidated_based_on_resource_legal`, not from this generic type.
 */
const CONS_TEXT_URI = `${RESOURCE_TYPE_BASE}CONS_TEXT`;

/**
 * The patterns admitting a document category's works. `match` lists its types in a
 * `VALUES` block, matched on the work, or with include_consolidated also on a
 * consolidated text's basic act. A family with a sector-scoped member pairs each type
 * with its sector (`UNDEF` for an unscoped one) and tests the sector in one FILTER
 * after the type match, outside its UNION, against the basic act's CELEX for a
 * consolidated text and the work's own otherwise. On CELLAR the FILTER returns no row
 * inside a UNION arm, where ?celexNumber is not yet bound, and `""` as the unscoped
 * members' prefix drops their rows, hence `UNDEF` and `!BOUND`. A family with none
 * emits no sector test.
 *
 * `guard`, the resolved-work guard (#204), follows `match` wherever a query decides
 * which CELEX match: a work's match stands unless another work holding its CELEX
 * carries the CELEX alias, so is the work the CELEX resolves to (#97), and carries no
 * type of the family. A row therefore matches a family only through that work, or
 * through a copy when that work is in the family too, so every other filter still
 * matches on any work of the CELEX, as it does without a type. The rival holds the
 * work's CELEX, so it is in the work's sector: the guard lists the same members under
 * the same sector test on ?celexNumber. It sits outside the UNION for the reason the
 * sector test does; a consolidated text's CELEX is held by one work, so it has no
 * rival. The guard names its codes as literals matched through one `IRI(CONCAT(…))`,
 * not as IRIs, which keeps it near half the request bytes of a second IRI list:
 * CELLAR refuses a request over 8,192 bytes.
 */
function documentTypeFamilyClause(
  family: readonly FamilyMember[],
  includeConsolidated: boolean,
): { guard: string; match: string } {
  const members: { code: string; sector?: CelexSector }[] = family.map((member) =>
    typeof member === 'string' ? { code: member } : member,
  );
  const scoped = members.some((member) => member.sector);
  const familyValues = (
    typeVar: string,
    sectorVar: string,
    term: (code: string) => string,
  ): string =>
    scoped
      ? `VALUES (${typeVar} ${sectorVar}) { ${members
          .map(({ code, sector }) => `(${term(code)} ${sector ? `"${sector}"` : 'UNDEF'})`)
          .join(' ')} }`
      : `VALUES ${typeVar} { ${members.map(({ code }) => term(code)).join(' ')} }`;
  const sectorTest = (sectorVar: string, celex: string) =>
    `FILTER(!BOUND(${sectorVar}) || STRSTARTS(STR(${celex}), ${sectorVar}))`;
  const guard = `FILTER NOT EXISTS {
    ${aliasRivalPattern('?work', '?celexNumber')}
    FILTER NOT EXISTS {
      ${familyValues('?canonCode', '?canonSector', (code) => `"${code}"`)}
      ?aliasRival cdm:work_has_resource-type ?canonType .
      FILTER(?canonType = IRI(CONCAT("${RESOURCE_TYPE_BASE}", ?canonCode)))${
        scoped ? `\n      ${sectorTest('?canonSector', '?celexNumber')}` : ''
      }
    }
  }`;
  const typeMatch = includeConsolidated
    ? `{
    ?work cdm:work_has_resource-type ?selectedType .
  } UNION {
    ?work cdm:work_has_resource-type <${CONS_TEXT_URI}> ;
      cdm:act_consolidated_based_on_resource_legal ?basicAct .
    ?basicAct cdm:work_has_resource-type ?selectedType .${
      scoped ? '\n    OPTIONAL { ?basicAct cdm:resource_legal_id_celex ?basicCelex . }' : ''
    }
  }`
    : '?work cdm:work_has_resource-type ?selectedType .';
  /*
   * The work's own CELEX is read through COALESCE too: beside the guard, CELLAR drops
   * every row a bare STRSTARTS(STR(?celexNumber), …) admits through a scoped member
   * (TREATY with "subsidiarity": 3 rows of 14; live, 2026-11-17).
   */
  const celex = includeConsolidated
    ? 'COALESCE(?basicCelex, ?celexNumber)'
    : 'COALESCE(?celexNumber)';
  const match = [
    familyValues('?selectedType', '?selectedSector', (code) => `<${RESOURCE_TYPE_BASE}${code}>`),
    typeMatch,
    ...(scoped ? [sectorTest('?selectedSector', celex)] : []),
  ].join('\n  ');
  return { match, guard };
}

/**
 * CDM resource-type URI for corrigenda. A corrigendum is a separate CELLAR work
 * carrying this resource type — usually, though not exclusively, with a `…R(nn)`
 * CELEX, a recent `work_date_document`, and no English expression title (some
 * sector-5 multi-volume parts carry `…R(nn)` without `CORRIGENDUM` and are primary
 * parts, not corrigenda). It is co-typed CORRIGENDUM *plus* the base type of the
 * act it corrects, so it satisfies every `document_type` family and sorts ahead of
 * the acts themselves under `ORDER BY DESC(?docDate)`, crowding primary acts off
 * the page. Excluded by default and re-admitted by include_corrigenda — the same
 * shape eurlex_get_cases uses for sector-6 derivative records.
 */
const CORRIGENDUM_URI = `${RESOURCE_TYPE_BASE}CORRIGENDUM`;

/** The works' resource types, as the page query and the resolution follow-up read them. */
const TYPE_COLUMN = 'OPTIONAL { ?work cdm:work_has_resource-type ?type . }';

/**
 * What a row reads from the work its CELEX resolves to, in the page's resolution
 * follow-up (#204, #282): its resource types, English titles, in-force flag, and, for
 * a consolidated text, its base act work URI (`?baseWork` is unconditional so it binds
 * even when the base act carries no `in_force` flag). Titles live on expressions, not
 * works: ?expr cdm:expression_belongs_to_work ?work (inverse of cdm:work_has_expression),
 * in English, carrying cdm:expression_title.
 */
const SEARCH_WORK_COLUMNS: PerWorkColumns = {
  variables: ['?type', '?title', '?baseWork', ...IN_FORCE_VARIABLES, ...COPY_COLUMNS.variables],
  patterns: [
    ...COPY_COLUMNS.patterns,
    ...IN_FORCE_PATTERNS,
    'OPTIONAL { ?work cdm:act_consolidated_based_on_resource_legal ?baseWork . }',
    TYPE_COLUMN,
    `OPTIONAL {
    ?expr cdm:expression_belongs_to_work ?work .
    ?expr cdm:expression_uses_language <${ENG_LANGUAGE_URI}> .
    ?expr cdm:expression_title ?title .
  }`,
  ],
};

/**
 * Empty-page guidance for a EuroVoc search of `JUDG` or `OPIN_AG` (#176). CELLAR tags
 * no Court of Justice, General Court, or Civil Service Tribunal ruling or AG opinion
 * with a EuroVoc concept: the judgments that carry one are EFTA Court judgments
 * (`E…J…`), and in sector 6 concepts sit only on Judicial Information Notices. No
 * broader filter reaches the rulings, so the generic guidance would send the caller
 * in circles; case law is classified by its own subject-matter authority instead.
 * The notices sit among the concept's other documents, newest first (none in the
 * first 32 rows of concept 5595), so dropping document_type alone does not list
 * them; the title word "Case", which opens every single-case notice ("Case C-…"),
 * does. Joined-case notices ("Joined Cases …") are the small remainder it misses.
 */
const CASE_LAW_EUROVOC_GUIDANCE =
  'CELLAR indexes no judgment, order, or Advocate General opinion of the Court of Justice or General Court by EuroVoc concept; only EFTA Court judgments carry one. Search case law by subject with eurlex_get_cases subject (e.g. "personal data"), or omit document_type and pass keyword "Case" to list the Judicial Information Notices that announce cases under this concept, each naming the case number eurlex_get_cases takes.';

/**
 * The filters the `sparql_timeout` and `offset_past_window` recoveries offer to
 * narrow a search with (#186). A contract recovery reaches every caller, so it names
 * none of them; each call is offered the ones it left unset, before any query for an
 * offset past the window and at the page query for a timeout. The exact-CELEX
 * keyword lookup and the page's work resolution keep the contract recovery: none of
 * these filters shrinks them.
 */
const NARROWING_FILTERS = ['document_type', 'eurovoc_concept', 'author_institution'] as const;

/** The narrowing step only an include_narrower search has, offered after the filters it left unset. */
const NARROWER_CONCEPT_HINT =
  'Setting include_narrower to false, or eurovoc_concept to a narrower concept, also narrows it.';

const DROP_CONCEPT_HINT = 'If you drop eurovoc_concept, omit include_narrower too.';

/**
 * What a search on one exact concept says of the concepts below it (#258): how many it
 * left out, nothing when there are none, and that they went unchecked when `count` is
 * undefined.
 */
function narrowerConceptsNotice(count: number | undefined): string | undefined {
  if (count === undefined) {
    return 'This search matched the exact EuroVoc concept alone, and CELLAR did not say in time whether it has narrower concepts; set include_narrower to true to match any it has.';
  }
  if (count === 0) return;
  return `This search matched the exact EuroVoc concept alone, leaving out ${count} narrower ${count === 1 ? 'concept' : 'concepts'}; set include_narrower to true to match ${count === 1 ? 'it' : 'them'} too.`;
}

/** A blank form field is unset. Calendar and ordering errors carry the tool's typed reason. */
function dateBound(
  field: `${'date' | 'published' | 'effective'}_${'from' | 'to'}`,
  description: string,
) {
  return z
    .union([
      z.literal(''),
      z
        .string()
        .regex(
          /^\d{4}-\d{2}-\d{2}$/,
          `${field} must be a calendar date in YYYY-MM-DD form, zero-padded (e.g. 2016-05-04).`,
        )
        .describe(
          field.endsWith('_from')
            ? 'Start date in ISO 8601 format (YYYY-MM-DD).'
            : 'End date in ISO 8601 format (YYYY-MM-DD).',
        ),
    ])
    .optional()
    .describe(description);
}

/**
 * Check for an earlier journal issue outside the caller's date window too. Filtering
 * the reprints after paging would leave holes and admit the same work in later windows.
 */
const PUBLICATION_PATTERN = `
      {
        ?work cdm:official-journal-act_date_publication ?published .
      } UNION {
        ?work cdm:resource_legal_published_in_official-journal/cdm:publication_general_date_publication ?published .
        FILTER NOT EXISTS {
          ?work cdm:resource_legal_published_in_official-journal/cdm:publication_general_date_publication ?earlier .
          FILTER(?earlier < ?published)
        }
      }`;

const DOCUMENT_SUMMARY = z
  .object({
    work_uri: z.string().describe('CELLAR work URI.'),
    celex_number: z.string().describe('CELEX identifier.'),
    is_consolidated: z.boolean().describe('True for a sector-0 consolidated version.'),
    is_corrigendum: z
      .boolean()
      .describe('True for a CORRIGENDUM work (excluded unless include_corrigenda is true).'),
    resource_type: z
      .string()
      .optional()
      .describe('Document type label(s), comma-separated; absent if unrecorded.'),
    effective_dates: z
      .array(z.string().describe('Matching calendar day (YYYY-MM-DD).'))
      .optional()
      .describe(
        'Distinct matching days of the requested effective_type in ascending order, only for effective date searches.',
      ),
    publication_date: z
      .string()
      .optional()
      .describe(
        'First Official Journal publication (YYYY-MM-DD), returned when either publication bound is set.',
      ),
    date: z
      .string()
      .optional()
      .describe(
        `Document date (YYYY-MM-DD); absent if unrecorded or ${UNDATED_PLACEHOLDER} (sorts last).`,
      ),
    in_force: z
      .boolean()
      .optional()
      .describe(
        'Whether the act (or consolidated base act) is in force; false includes repealed, expired, or not yet in force. Absent when unrecorded; absent does not mean false. The in_force filter returns no consolidated text.',
      ),
    end_of_validity: z
      .string()
      .optional()
      .describe(
        "Latest future end (YYYY-MM-DD UTC) recorded for an act in force or a consolidation's base act. Excludes partial ends and terms of office. Check end_dates on eurlex_get_document for dependencies.",
      ),
    title: z
      .string()
      .optional()
      .describe(
        'English title, falling back to the recorded work title for national decisions. Absent if unrecorded.',
      ),
    countries: z
      .array(z.string())
      .optional()
      .describe('Originating country codes (alpha-3) for national decisions, where recorded.'),
    ecli: z.string().optional().describe('ECLI of a national decision, where recorded.'),
    legal_basis: z
      .array(z.string().describe('CELEX number, or the target URI when no CELEX is recorded.'))
      .optional()
      .describe(
        'Distinct legal bases in sorted order, inherited from the base act for consolidated texts. Absent if none were recorded or the lookup failed.',
      ),
    procedures: z
      .array(
        z
          .object({
            reference: z
              .string()
              .describe('Procedure reference (e.g. "2021/0106(COD)"), as CELLAR records it.'),
            status: z
              .enum(PROCEDURE_STATUS_VALUES)
              .optional()
              .describe(
                'Procedure status ("adopted", "withdrawn", "pending", "not_adopted"); absent if unset or conflicting (not "pending").',
              ),
          })
          .describe('Interinstitutional procedure.'),
      )
      .optional()
      .describe(
        "Legislative procedures (sorted; base act's for consolidated texts). Absent if none or lookup failed; use eurlex_get_document for withdrawal_date and adopted_acts.",
      ),
  })
  .describe('EU document summary.');

export const eurlex_search_documents = tool('eurlex_search_documents', {
  title: 'Search EU Documents',
  description:
    'Search EU legislation, treaties, international agreements, preparatory acts, and Commission communications, reports, and staff working documents across the CELLAR corpus by document type, document, Official Journal publication or effective date range, EuroVoc subject, author institution, and in-force status. Keyword matches English titles and CELEX strings only — there is no full-text body search. Corrigenda are excluded by default so primary acts fill the page (set include_corrigenda to include them). Returns a page of CELEX numbers, work URIs, type labels, dates, and titles, soonest first for effective dates and newest first otherwise, each flagged with is_consolidated and is_corrigendum, with legal bases and in_force where CELLAR records them, and with legislative procedures (reference and status) where the work belongs to one. At least one filter is required.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: z.object({
    keyword: z
      .string()
      .optional()
      .describe(
        'Keyword matched against English document titles via the full-text index (multi-word input is treated as a phrase), and against CELEX numbers. Title matching ignores case. A keyword with accented Latin letters also matches the titles spelling it without accents — marks dropped, ß as ss, æ as ae, œ as oe, ø as o or oe, ł as l, đ as d, ħ as h, and ä, ö, ü, å also as ae, oe, ue, aa ("Møller" also finds Moller and Moeller) — unless it is one word of three letters or fewer, or its spellings together pass 2,048 bytes or would take the search past the 8,192 bytes CELLAR accepts in one request; an unaccented keyword matches only unaccented titles, so give a name its accents ("Société", not "Societe"). A keyword that is a whole CELEX (e.g. 32016R0679) matches that document, its numbered siblings (…(01) to …(20) and non-corrigendum …R(01) to …R(20) parts, which return as is_corrigendum: false), and for case law its _INF, _RES, _SUM, and _EXT records; works typed CORRIGENDUM (typically …R(01) to …R(20), plus any work recorded as correcting it) join when include_corrigenda is set. A partial CELEX that opens with the sector and year (02016R0679), the year and type letters (2016R0679), or type letters followed by the number (R0679, J0131) matches every CELEX that holds it at that position, consolidated versions included; an OJ C fragment of a year, a slash, and at least four characters of the number (2024/01469, C/2024/0146) matches every CELEX holding it; one with a shorter number (2017/111) or opening with letters not followed by a digit (R(01), ROU_2024) tests every CELEX and can take tens of seconds; a bare year (2016) or a fragment opening mid-year or mid-number (016R0679, 0679, 0679R) matches titles only. A keyword with no digit, or with a character no CELEX holds (a space, a period), matches titles only. A keyword with no letter or digit is rejected.',
      ),
    document_type: enumInput(
      DOCUMENT_TYPES,
      z
        .union([
          z.literal(''),
          z
            .enum(DOCUMENT_TYPES)
            .describe(
              'Document type: REG=Regulation, DIR=Directive, DEC=Decision, TREATY=Treaty (protocols and declarations annexed to the Treaties included), JUDG=Judgment, OPIN_AG=AG Opinion, PROP=Proposal, REC=Recommendation, COMMUNIC=Communication, REPORT=Report, SWD=Staff Working Document, AGREE=International Agreement.',
            ),
        ])
        .optional()
        .describe(
          'Document category: REG=Regulations, DIR=Directives, DEC=Decisions, TREATY=Treaties (with their annexed protocols and declarations), JUDG=Judgments, OPIN_AG=AG Opinions, PROP=Proposals, REC=Recommendations, COMMUNIC=Communications, REPORT=Reports (special and annual reports included), SWD=Staff working documents (impact assessments, evaluations, fitness checks, and their summaries included), AGREE=International agreements (protocols, amendments, conventions, exchanges of letters, arrangements, memoranda of understanding). Each category includes its explicit CELLAR authority variants (for example, delegated and implementing regulations, joint communications). Omit to search all types. Consolidated texts are excluded unless include_consolidated is true. Search case law by court, case number, or subject with eurlex_get_cases.',
        ),
    ),
    include_consolidated: z
      .boolean()
      .default(false)
      .describe(
        'Include consolidated texts in effective date searches and document_type searches. The category matches the base act, the effective date belongs to the returned text. No effect without either filter. Consolidated rows are tagged is_consolidated: true.',
      ),
    include_corrigenda: z
      .boolean()
      .default(false)
      .describe(
        'Include corrigenda — works carrying CELLAR’s CORRIGENDUM resource type (usually, though not exclusively, carrying a "…R(nn)" CELEX and often no English title; some sector-5 multi-volume parts carry "…R(nn)" without CORRIGENDUM and return by default as is_corrigendum: false). Default false: CORRIGENDUM works are excluded so primary acts fill the page. Every returned row is tagged is_corrigendum.',
      ),
    date_from: dateBound(
      'date_from',
      'Document date on or after this day (YYYY-MM-DD). For Official Journal publication use published_from. Omit for no lower bound.',
    ),
    date_to: dateBound(
      'date_to',
      'Document date on or before this day (YYYY-MM-DD). For Official Journal publication use published_to. Omit for no upper bound.',
    ),
    effective_from: dateBound(
      'effective_from',
      'Match effective_type dates on or after this day (YYYY-MM-DD). Results run soonest first, overriding publication and document date order.',
    ),
    effective_to: dateBound(
      'effective_to',
      'Match effective_type dates on or before this day (YYYY-MM-DD). Results run soonest first, overriding publication and document date order.',
    ),
    effective_type: enumInput(
      EFFECTIVE_TYPES,
      z
        .union([z.literal(''), z.enum(EFFECTIVE_TYPES).describe('Date category.')])
        .optional()
        .describe(
          'Requires effective_from or effective_to. effect (default) includes entry into force and application, transposition selects directive transposition dates, deadline selects deadlines, ends selects validity ends excluding partial ends and terms of office. An act can have several dates. CELLAR can lag amendments that move dates.',
        ),
    ),
    published_from: dateBound(
      'published_from',
      'First Official Journal publication on or after this day (YYYY-MM-DD). Excludes works without a recorded publication date and sorts by publication, newest first unless an effective bound is set.',
    ),
    published_to: dateBound(
      'published_to',
      'First Official Journal publication on or before this day (YYYY-MM-DD). Excludes works without a recorded publication date and sorts by publication, newest first unless an effective bound is set.',
    ),
    eurovoc_concept: z
      .union([
        z.literal(''),
        z
          .string()
          .refine(
            (v) => {
              const uri = canonicalEurovocConceptUri(v);
              return uri !== undefined && isSafeSparqlIri(uri);
            },
            {
              message:
                'eurovoc_concept must be a EuroVoc concept URI under http://eurovoc.europa.eu/ (as eurlex_browse_subjects returns it; an https or upper-case host is read as that form), with no whitespace, control characters, or any of < > " { } | ^ ` \\.',
            },
          )
          .describe('EuroVoc concept URI (e.g. http://eurovoc.europa.eu/2828).'),
      ])
      .optional()
      .describe(
        'EuroVoc concept URI to filter by subject (e.g. http://eurovoc.europa.eu/2828), obtained from eurlex_browse_subjects. Matches the works indexed under that exact concept; set include_narrower to match its narrower concepts too. Only EuroVoc concept URIs are accepted; https://eurovoc.europa.eu/… and an upper-case host are read as the http://eurovoc.europa.eu/… form CELLAR stores. CELLAR indexes no judgment, order, or Advocate General opinion of the Court of Justice or General Court by EuroVoc concept; only EFTA Court judgments carry one. Search case law by subject with eurlex_get_cases subject. Omit for no subject filter.',
      ),
    include_narrower: z
      .boolean()
      .default(false)
      .describe(
        'When true, match the works indexed under eurovoc_concept or under any concept below it in the EuroVoc hierarchy, at any depth, each work once. Requires eurovoc_concept. Default false: the exact concept alone, and the notice says how many narrower concepts that left out.',
      ),
    author_institution: z
      .string()
      .optional()
      .describe(
        'Author name (e.g. "European Parliament", "Council", "European Commission", "Supremo Tribunal de Justiça"), matched as a phrase against English authority labels or national-court names — the labels eurlex_get_document reports in author_institution(s), member states and MEPs included. Case is ignored, but accents must match the label as written ("Justiça", not "Justica").',
      ),
    in_force: z
      .boolean()
      .optional()
      .describe(
        'Restrict by in-force status: true returns only acts currently in force; false returns acts not in force — repealed, expired, or not yet in force (eurlex_get_document names which, where CELLAR records one). Either way the act must carry the in-force property, which a minority of works do. Omit to return all regardless of in-force status.',
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'Number of results to skip (default 0, below 10,000). CELLAR sorts at most 10,000 matches. For later effective dates advance effective_from. For older publications narrow published_from/published_to, otherwise use date_from/date_to.',
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(ROW_LIMIT_CEILING)
      .default(20)
      .describe(
        'Maximum number of results to return, served up to 100 per call; a larger value (up to 10,000) is served at 100 and reported in limit_clamp. Defaults to 20.',
      ),
  }),
  // The name callers guess for keyword (#194); tools/list still advertises keyword alone.
  inputAliases: { query: 'keyword' },
  output: z.object({
    documents: z
      .array(DOCUMENT_SUMMARY)
      .describe(
        'Earliest matching effective date first with an effective bound, otherwise newest publication first with a publication filter or newest document date first. CELEX ascending breaks ties.',
      ),
    total: z.number().describe('Documents returned in this page.'),
    offset: z.number().describe('Applied pagination offset.'),
    has_more: z
      .boolean()
      .describe('True if another row follows. False at the 10,000-row sort cap (see notice).'),
    next_offset: z.number().optional().describe('Next page offset; present when has_more is true.'),
    query_echo: z
      .object({
        keyword: z.string().optional().describe('Applied keyword filter.'),
        document_type: z.string().optional().describe('Applied document_type filter.'),
        include_consolidated: z
          .boolean()
          .describe(
            'Applied include_consolidated flag for document_type and effective date searches.',
          ),
        include_corrigenda: z.boolean().describe('Effective include_corrigenda flag.'),
        include_narrower: z
          .boolean()
          .describe('Effective include_narrower flag (applies only with eurovoc_concept).'),
        date_from: z.string().optional().describe('Applied date_from filter.'),
        date_to: z.string().optional().describe('Applied date_to filter.'),
        published_from: z.string().optional().describe('Applied published_from filter.'),
        published_to: z.string().optional().describe('Applied published_to filter.'),
        effective_from: z.string().optional().describe('Applied effective_from filter.'),
        effective_to: z.string().optional().describe('Applied effective_to filter.'),
        effective_type: z
          .enum(EFFECTIVE_TYPES)
          .optional()
          .describe('Applied effective date category, including the default.'),
        eurovoc_concept: z
          .string()
          .optional()
          .describe('Applied canonical http://eurovoc.europa.eu/ URI.'),
        author_institution: z.string().optional().describe('Applied author_institution filter.'),
        in_force: z.boolean().optional().describe('Applied in_force filter.'),
      })
      .describe('Echo of effective search filters.'),
  }),

  enrichment: {
    truncated: z.boolean().optional().describe('True when more documents exist beyond this page.'),
    shown: z.number().optional().describe('Documents returned in this page.'),
    cap: z.number().optional().describe('Applied limit.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Optional runtime note on empty results, pagination, narrower EuroVoc concepts, or omitted follow-up data; absent otherwise.',
      ),
    limit_clamp: limitClampEnrichment,
  },
  enrichmentTrailer: {
    limit_clamp: limitClampTrailer,
    // The notice quotes caller filters and a CELLAR date, so it is escaped whole and reads back as written.
    notice: {
      render: (notice?: string) => renderNoticeBlockquote(String(notice)),
    },
  },

  errors: [
    {
      reason: 'offset_past_window',
      code: JsonRpcErrorCode.ValidationError,
      when: 'offset >= 10,000 (CELLAR sort ceiling).',
      recovery:
        'Narrow the search below 10,000 matches by advancing effective_from for effective searches, using published_from/published_to through the last publication date for publication searches, or date_from/date_to through the last document date otherwise. A more specific keyword also narrows the search. Page from offset 0.',
    },
    {
      reason: 'no_filters',
      code: JsonRpcErrorCode.ValidationError,
      when: 'No narrowing filter was provided.',
      recovery:
        'Supply at least one filter: keyword, document_type, date_from/date_to, published_from/published_to, effective_from/effective_to, eurovoc_concept, author_institution, or in_force.',
    },
    {
      reason: 'narrower_without_concept',
      code: JsonRpcErrorCode.ValidationError,
      when: 'include_narrower is true without eurovoc_concept.',
      recovery:
        'Set eurovoc_concept to the EuroVoc concept URI to widen (eurlex_browse_subjects finds one by keyword), or omit include_narrower.',
    },
    {
      reason: 'effective_type_without_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'effective_type was supplied without an effective date bound.',
      recovery: 'Add effective_from or effective_to, or omit effective_type.',
    },
    {
      reason: 'invalid_date_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Invalid calendar date, date_from > date_to, published_from > published_to or effective_from > effective_to.',
      recovery:
        'Supply real calendar days in YYYY-MM-DD form, with date_from on or before date_to, published_from on or before published_to and effective_from on or before effective_to.',
    },
    {
      reason: 'invalid_author_institution',
      code: JsonRpcErrorCode.ValidationError,
      when: 'author_institution has no letters or digits.',
      recovery:
        'Pass an institution name such as "European Parliament", "Council", or "European Commission", or omit author_institution.',
    },
    {
      reason: 'invalid_keyword',
      code: JsonRpcErrorCode.ValidationError,
      when: 'keyword has no letters or digits.',
      recovery:
        'Pass a title word or phrase (e.g. "data protection") or a CELEX number (e.g. 32016R0679), or omit keyword.',
    },
    {
      reason: 'invalid_search_phrase',
      code: JsonRpcErrorCode.ValidationError,
      when: 'CELLAR rejected keyword or author_institution phrase as too long or unsearchable.',
      recovery: 'Shorten the phrase or use searchable words.',
      thrownBy: 'service',
    },
    {
      reason: 'sparql_error',
      code: JsonRpcErrorCode.ValidationError,
      when: 'CELLAR rejected the search query.',
      recovery: `Drop one of the combined filters (author_institution, keyword, eurovoc_concept, document_type), then search again. ${DROP_CONCEPT_HINT}`,
      thrownBy: 'service',
    },
    {
      reason: 'sparql_timeout',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Search exceeded time budget (retryable) or CELLAR cost limit (not retryable).',
      recovery:
        'Narrow the search with a closer date_from/date_to, published_from/published_to or effective_from/effective_to range or a more specific keyword, then search again. A partial CELEX keyword that opens with type letters needs more of its number (R0679, not R0): its lookups take as long whatever else the search sets.',
      thrownBy: 'service',
    },
    {
      reason: 'sparql_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'CELLAR outage, network failure, non-JSON body, or HTTP 202 throttle.',
      recovery:
        'Retry shortly if CELLAR had a temporary outage; if throttled (HTTP 202), wait about a minute before calling again.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'request_too_large',
      code: JsonRpcErrorCode.ValidationError,
      when: "Search query exceeds CELLAR's 8,192 bytes limit (e.g. overlong filters or short type-letter CELEX fragment).",
      recovery: `Shorten keyword, author_institution, or eurovoc_concept to the words, name, or concept URI itself, or drop a filter the search can do without. ${DROP_CONCEPT_HINT} Give a partial CELEX keyword that opens with type letters more of its number (R0679, not R0), or pass the whole CELEX. CELLAR refuses a request over 8,192 bytes.`,
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const narrowingHint =
      [
        unsetFiltersHint(NARROWING_FILTERS, input),
        input.include_narrower ? NARROWER_CONCEPT_HINT : undefined,
      ]
        .filter(Boolean)
        .join(' ') || undefined;
    if (isPastSortWindow(input.offset)) {
      throw ctx.fail(
        'offset_past_window',
        `offset ${input.offset} is past row 10,000, the last row CELLAR sorts for one search, so no page starts there.`,
        narrowingHint
          ? {
              recovery: {
                hint: `${ctx.recoveryFor('offset_past_window').recovery.hint} ${narrowingHint}`,
              },
            }
          : undefined,
      );
    }
    const svc = getCellarSparqlService();
    const pageLimit = clampLimit(ctx, input.limit, Math.min(MAX_PAGE_SIZE, svc.maxResults));

    /**
     * Date-range validity, checked before any clause is built and before the
     * no_filters gate. The schema pins the `YYYY-MM-DD` shape only, so an
     * impossible calendar day or an inverted range still reaches CELLAR as an
     * `xsd:date` comparison that Virtuoso answers with zero bindings — the caller
     * would see an empty page and never learn the input was at fault. Ordering
     * matters against the no_filters gate too: the caller did supply a filter, it
     * just failed validation, so no_filters would be the wrong diagnosis. Both
     * values are shape- and calendar-valid by the time the range is compared, so
     * a lexicographic comparison of the ISO strings is a chronological one.
     */
    const dateFrom = input.date_from;
    const dateTo = input.date_to;
    const publishedFrom = input.published_from;
    const publishedTo = input.published_to;
    const effectiveFrom = input.effective_from;
    const effectiveTo = input.effective_to;
    for (const prefix of ['date', 'published', 'effective'] as const) {
      const from = input[`${prefix}_from`];
      const to = input[`${prefix}_to`];
      if (from && !isValidCalendarDate(from)) {
        throw ctx.fail(
          'invalid_date_range',
          `${prefix}_from "${from}" is not a real calendar date.`,
        );
      }
      if (to && !isValidCalendarDate(to)) {
        throw ctx.fail('invalid_date_range', `${prefix}_to "${to}" is not a real calendar date.`);
      }
      if (from && to && from > to) {
        throw ctx.fail(
          'invalid_date_range',
          `Date range is inverted: ${prefix}_from "${from}" falls after ${prefix}_to "${to}".`,
        );
      }
    }
    const byPublication = Boolean(publishedFrom || publishedTo);
    const publicationClause = byPublication ? PUBLICATION_PATTERN : '';
    const byEffective = Boolean(effectiveFrom || effectiveTo);
    if (input.effective_type && !byEffective) {
      throw ctx.fail(
        'effective_type_without_range',
        'effective_type requires effective_from or effective_to.',
      );
    }
    const effectiveType = input.effective_type || 'effect';
    const effectiveClause = !byEffective
      ? ''
      : effectiveType === 'ends'
        ? qualifyingEndPattern('?work', '?effective')
        : `?work ${EFFECTIVE_PREDICATES[effectiveType]} ?effective . ${realDateFilter('?effective')}`;

    const filters: string[] = [];
    const familyClause = input.document_type
      ? documentTypeFamilyClause(
          DOCUMENT_TYPE_FAMILIES[input.document_type],
          input.include_consolidated,
        )
      : undefined;
    /**
     * The family match with its resolved-work guard (#204), in the query that decides
     * which CELEX match: the flat query, or a dated search's page subquery. The outer
     * query of a dated search matches no type.
     */
    const guardedTypeClause = familyClause ? `${familyClause.match}\n  ${familyClause.guard}` : '';
    filters.push(
      ...dateRangeFilters(dateFrom, dateTo),
      ...dateRangeFilters(publishedFrom, publishedTo, '?published'),
      ...dateRangeFilters(effectiveFrom, effectiveTo, '?effective'),
    );
    if (byEffective && !input.include_consolidated)
      filters.push('FILTER(!STRSTARTS(STR(?celexNumber), "0"))');
    /**
     * In-force filter, applied for either polarity. CELLAR expresses the negative:
     * Virtuoso serialises `cdm:resource_legal_in-force` as an xsd:boolean with
     * lexical form `0`/`1`, and the comparison against the `true`/`false` literal
     * matches it, so `FILTER(?inForce = false)` returns the no-longer-in-force works. Gating on `=== true` built no
     * clause for `false`, so the negative ran the same query as omitting the filter
     * while query_echo still reported it as applied (issue #82).
     */
    if (input.in_force !== undefined) {
      filters.push(`FILTER(?inForce = ${input.in_force})`);
    }

    /**
     * Exclude corrigenda by default so primary acts fill the page (issue #83),
     * mirroring the derivative exclusion eurlex_get_cases applies to sector 6.
     * A corrigendum is co-typed CORRIGENDUM plus a base type, so it passes every
     * document_type family; FILTER NOT EXISTS drops the work on the CORRIGENDUM
     * type alone, which no primary act carries, so nothing else is lost. The
     * OPTIONAL type projection below is untouched, so a row re-admitted by
     * include_corrigenda still lists every label it carries.
     */
    if (!input.include_corrigenda) {
      filters.push(`FILTER NOT EXISTS { ?work cdm:work_has_resource-type <${CORRIGENDUM_URI}> . }`);
    }

    // The schema admits EuroVoc URIs in any spelling of the namespace; CELLAR binds the http form.
    const eurovocConcept = input.eurovoc_concept
      ? canonicalEurovocConceptUri(input.eurovoc_concept)
      : undefined;
    const eurovocClause = eurovocConcept
      ? eurovocConceptClause(eurovocConcept, input.include_narrower)
      : '';
    // Checked ahead of the no_filters gate, which would name every filter but the one missing.
    if (input.include_narrower && !eurovocConcept) {
      throw ctx.fail(
        'narrower_without_concept',
        'include_narrower widens eurovoc_concept to its narrower concepts, and this call sets no eurovoc_concept.',
      );
    }

    const authorInput = input.author_institution?.trim();
    const authorPhrase = authorInput && keywordTitlePhrase(authorInput);
    if (authorInput && !authorPhrase)
      throw ctx.fail(
        'invalid_author_institution',
        `author_institution "${echoValue(authorInput)}" holds no letters or digits.`,
      );
    const names = authorPhrase ? authorNames(authorPhrase) : '';
    const inlineAuthor = creatorClause(names);

    /**
     * A keyword with no letter or digit can match no title and no CELEX, so answering
     * it would return an empty page that silently drops every other filter. The input
     * is at fault, so it is rejected before any CELLAR call, and before the no_filters
     * gate for the same reason an invalid date is.
     */
    const keywordInput = input.keyword?.trim();
    if (keywordInput && !keywordTitlePhrase(keywordInput)) {
      throw ctx.fail(
        'invalid_keyword',
        `keyword "${echoValue(keywordInput)}" holds no letters or digits.`,
      );
    }

    const inForceClause =
      input.in_force !== undefined
        ? `OPTIONAL { ?work cdm:resource_legal_in-force ?inForce . }`
        : '';

    /**
     * Reject a search with no effective narrowing filter. Unlike eurlex_get_cases
     * (always bounded to CELEX sector 6), this tool has no inherent bound — with no
     * keyword, type, date, subject, author, or in-force constraint it would scan the
     * full 2.7M-work corpus and time out, and a bare {} call has no meaningful result
     * anyway. A whitespace-only keyword trims to empty above, so it correctly counts
     * as no filter here rather than issuing a broad query (issue #25).
     * include_consolidated and include_corrigenda broaden rather than narrow, so
     * neither is a filter here.
     *
     * in_force counts for either polarity (issue #82). Only a minority of works
     * carry cdm:resource_legal_in-force at all, so both polarities bound the scan
     * to a small slice of the corpus rather than opening it. The test is
     * `!== undefined`, never truthiness: `false` is a supplied filter, while an
     * omitted optional boolean is undefined and must leave the gate closed.
     */
    const effectiveFilterCount = [
      keywordInput,
      input.document_type,
      dateFrom,
      dateTo,
      publishedFrom,
      publishedTo,
      byEffective,
      eurovocConcept,
      authorInput,
      input.in_force !== undefined,
    ].filter(Boolean).length;
    if (effectiveFilterCount === 0) {
      throw ctx.fail(
        'no_filters',
        'A document search needs at least one narrowing filter; an unfiltered query would scan the entire 2.7M-work corpus.',
      );
    }

    /**
     * Titles live on expressions, not works — traverse the expression graph:
     * ?expr cdm:expression_belongs_to_work ?work (inverse of cdm:work_has_expression),
     * ?expr cdm:expression_uses_language <.../ENG>, ?expr cdm:expression_title ?title.
     *
     * GROUP BY ?celexNumber collapses each document to one row, handling two
     * distinct CELLAR duplications at once:
     *   1. A work carrying several cdm:work_has_resource-type values (corrigenda
     *      hold 2–3) — GROUP_CONCAT gathers every type URI per document (issue #14).
     *   2. Several distinct work URIs sharing one CELEX (e.g. a titled work plus a
     *      do_not_index member work, or parallel manifestations) — grouping by
     *      CELEX rather than ?work merges them, so LIMIT N returns N distinct
     *      documents and each duplicate no longer wastes a result slot (issue #24).
     * MAX(?title) keeps a bound title across the group, so a titled member's title
     * survives over a bare duplicate's absent one; MAX(?titledWork) likewise prefers
     * the work URI that carries a title — ?titledWork binds to ?work only inside the
     * title OPTIONAL — and the handler falls back to SAMPLE(?work) when no work in the
     * group is titled. The types, title, and work URI aggregated here are fallbacks:
     * a row reads the work_uri, types, and title of the CELEX's canonical work,
     * resolved for the whole page after this query (#97, #204), and these aggregates
     * only for a CELEX that follow-up does not return. The row date uses
     * SAMPLE, NOT MAX, at every level: under ORDER BY DESC(?docDate) a MAX over the
     * ordered column lets Virtuoso pick a date-index TOP-k plan that bypasses the
     * date-range upper-bound FILTER whenever no selective graph pattern is present (a
     * bare date/type search), returning the globally-latest documents instead of the
     * in-range ones. Date is single-valued per CELEX, so SAMPLE shows the same value
     * without triggering that plan.
     *
     * The CELEX breaks date ties, so the order is total: identical calls return
     * identical pages, and consecutive offsets neither repeat nor skip a document
     * that shares its date with others (#102). The tiebreak is the GROUP BY key
     * ?celexNumber, not the projected ?celex — Virtuoso does not sort on a SAMPLE
     * alias of a string.
     */
    const projection = (dateVar: string) => `SELECT
  (SAMPLE(?celexNumber) AS ?celex)
  (MAX(?titledWork) AS ?titledWork)
  (SAMPLE(?work) AS ?work)
  (GROUP_CONCAT(DISTINCT STR(?type); SEPARATOR=" ") AS ?types)
  (SAMPLE(${dateVar}) AS ?docDate)
  (MAX(?title) AS ?docTitle)`;
    // The grouped works' English titles, the column the aggregate reads.
    const titleColumn = `OPTIONAL {
    ?expr cdm:expression_belongs_to_work ?work .
    ?expr cdm:expression_uses_language <${ENG_LANGUAGE_URI}> .
    ?expr cdm:expression_title ?title .
    BIND(?work AS ?titledWork)
  }`;
    // One sentinel row past the page, cut to CELLAR's sort window.
    const paging = `LIMIT ${windowedLimit(input.offset, pageLimit)} OFFSET ${input.offset}`;
    const order = byEffective
      ? 'ORDER BY ?firstEffective'
      : `ORDER BY DESC(${byPublication ? '?publicationDate' : '?docDate'})`;
    const pageOrder = byEffective
      ? '?pageFirst STR(?celexNumber)'
      : `DESC(${byPublication ? '?pagePublication' : '?pageDate'}) ?celexNumber`;
    // The earliest date selects the page. Keep the full matching set on that same CELEX.
    const pageDates = byEffective
      ? ' (MIN(STR(?effective)) AS ?pageFirst) (GROUP_CONCAT(DISTINCT STR(?effective); separator=" ") AS ?pageEffective)'
      : '';
    const resultDates = byEffective
      ? ' (MIN(?pageFirst) AS ?firstEffective) (SAMPLE(?pageEffective) AS ?effectiveDates)'
      : '';

    /**
     * Page-first form for a search with any date bound — the form #98 gave
     * eurlex_get_cases, for the same reason (#105). The flat query groups and
     * aggregates every matching document before ORDER BY and LIMIT pick the page, so
     * a date range, even a single day, passed the client timeout. The subquery holds
     * the whole match pattern — the CELEX, the document type with its resolved-work
     * guard, the date, the subject, the author, the keyword, the in-force flag, and
     * every filter — and pages in the same total order the outer query uses. The page
     * LIMIT sits inside the subquery, below the outer level the service's LIMIT
     * ceiling rewrites, so pageLimit stays the only clamp.
     *
     * The outer query joins the page's CELEX to their works for the type and title
     * columns alone. STR restores lexical order after regrouping, where Virtuoso
     * can otherwise reshuffle long CELEX values tied on date. A row's work URI, types, and
     * title come from the resolution follow-up (#204), and its date from the
     * subquery's ?pageDate, so a document sorts where it was paged. Its aggregates
     * therefore group every work of the CELEX, not only the works matching the
     * filters, and a row reads them only when the follow-up misses its CELEX. The
     * match is sent once, which leaves the room under CELLAR's 8,192-byte request
     * limit to the keyword and the other filters.
     *
     * An include_narrower search pages first too, dated or not: the 142,000 works under
     * a broad concept and its narrower ones took 14 s flat and 2 to 5 s paged first.
     * Any other date-less search keeps the flat form: finding a broad browse's page keys
     * costs about as much as the whole query, and a keyword-only search ran faster
     * flat than paged first.
     */
    const searchSparql = (keywordClause: string, authorClause = inlineAuthor) =>
      dateFrom || dateTo || byPublication || byEffective || input.include_narrower
        ? `
${projection('?pageDate')}${byPublication ? ' (MIN(?pagePublication) AS ?publicationDate)' : ''}${resultDates} WHERE {
  {
    SELECT ?celexNumber (SAMPLE(?date) AS ?pageDate)${byPublication ? ' (MIN(STR(?published)) AS ?pagePublication)' : ''}${pageDates} WHERE { ?work cdm:resource_legal_id_celex ?celexNumber .
      ${guardedTypeClause}${publicationClause}${effectiveClause}
      OPTIONAL { ?work cdm:work_date_document ?date . }
      ${eurovocClause}
      ${authorClause}
      ${keywordClause}
      ${inForceClause}
      ${filters.join('\n      ')}
    } GROUP BY ?celexNumber ORDER BY ${pageOrder} ${paging}
  }
  ?work cdm:resource_legal_id_celex ?celexNumber .
  ${TYPE_COLUMN}
  ${titleColumn}
} GROUP BY ?celexNumber ${order} STR(?celexNumber)`
        : `
${projection('?date')} WHERE {
  ?work cdm:resource_legal_id_celex ?celexNumber .
  ${guardedTypeClause}
  ${TYPE_COLUMN}
  OPTIONAL { ?work cdm:work_date_document ?date . }
  ${titleColumn}
  ${eurovocClause}
  ${authorClause}
  ${keywordClause}
  ${inForceClause}
  ${filters.join('\n  ')}
} GROUP BY ?celexNumber ${order} ?celexNumber ${paging}`;

    /**
     * How many concepts an exact-concept search leaves out, counted beside it. The answer
     * never waits for the count: whatever has not arrived when the notice is written is
     * aborted there, or when the search fails.
     */
    using narrowerCount =
      eurovocConcept && !input.include_narrower
        ? startNarrowerCount(svc, eurovocConcept, ctx)
        : undefined;

    /**
     * The keyword's CELLAR lookups run only once the input has passed validation. Its
     * title arm drops the unaccented spellings when they would take this search past
     * CELLAR's request limit (#240).
     */
    const keywordClause = keywordInput
      ? await keywordMatchPattern(svc, keywordInput, ctx, searchSparql)
      : '';

    const queryEcho = {
      ...(keywordInput ? { keyword: keywordInput } : {}),
      ...(input.document_type ? { document_type: input.document_type } : {}),
      // Echo the effective flags (Zod applies the false default, so each is always
      // a boolean) — a defaulted false still describes the search semantics (#57).
      include_consolidated: input.include_consolidated,
      include_corrigenda: input.include_corrigenda,
      include_narrower: input.include_narrower,
      ...(input.date_from ? { date_from: input.date_from } : {}),
      ...(input.date_to ? { date_to: input.date_to } : {}),
      ...(publishedFrom ? { published_from: publishedFrom } : {}),
      ...(publishedTo ? { published_to: publishedTo } : {}),
      ...(effectiveFrom ? { effective_from: effectiveFrom } : {}),
      ...(effectiveTo ? { effective_to: effectiveTo } : {}),
      ...(byEffective ? { effective_type: effectiveType } : {}),
      ...(eurovocConcept ? { eurovoc_concept: eurovocConcept } : {}),
      ...(authorInput ? { author_institution: authorInput } : {}),
      ...(input.in_force !== undefined ? { in_force: input.in_force } : {}),
    };

    /**
     * A second request can reach a different replica. Count recent unidentified acts
     * beside the already paged search, including when the page is empty. The outer
     * sort restores the subselect's order across the UNION. Use STR here: Virtuoso
     * can reorder long CELEX literals tied on date, moving the sentinel into the page.
     */
    const since = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
    const recent =
      (!input.document_type || ['REG', 'DIR', 'DEC'].includes(input.document_type)) &&
      (!dateTo || dateTo >= since) &&
      (!publishedTo || publishedTo >= since);
    const withLoading = (sparql: string, sort: string) =>
      recent
        ? `SELECT * WHERE {
  {${sparql}
  } UNION {
    SELECT (COUNT(DISTINCT ?candidate) AS ?incompleteActs) WHERE {
      VALUES ?class { cdm:legislation_secondary }
      ?candidate a ?class ;
        <http://publications.europa.eu/ontology/cdm/cmr#lastModificationDate> ?changed .
      FILTER(?changed >= bif:dateadd('day', -30, NOW()))
      FILTER NOT EXISTS { ?candidate cdm:resource_legal_id_celex ?id }
    } GROUP BY ?class
  }
} ${sort}`
        : sparql;
    const checked = (query: string) => withLoading(query, `${order} STR(?celex)`);
    const sparql = searchSparql(keywordClause);
    const checkedPage = checked(sparql);
    const skipCheck = recent && sparqlRequestBytes(checkedPage) > CELLAR_REQUEST_LIMIT_BYTES;
    const inline = skipCheck ? sparql : checkedPage;
    const pageQuery =
      names && !skipCheck && sparqlRequestBytes(inline) <= CELLAR_REQUEST_LIMIT_BYTES
        ? await resolveAuthorPage(
            svc,
            ctx,
            names,
            withLoading,
            (clause) => checked(searchSparql(keywordClause, clause)),
            inline,
          )
        : { query: inline };
    const response =
      'miss' in pageQuery
        ? pageQuery.miss
        : await withTimeoutAlternative(
            ctx,
            narrowingHint,
            svc.queryWithContinuation(pageQuery.query, ctx),
          );
    const count = response.find((row) => row.incompleteActs)?.incompleteActs?.value;
    const incomplete = count !== undefined && count !== '0';
    const loadingNotice = skipCheck
      ? 'Recent loading gaps could not be checked within the CELLAR request limit.'
      : incomplete
        ? `This CELLAR server holds ${count} recently modified secondary legislation ${count === '1' ? 'work' : 'works'} without a CELEX. These cannot appear in a search. Results may be incomplete. Repeat the search later.`
        : undefined;
    const bindings = response.filter((row) => !row.incompleteActs);
    ctx.log.info('Document search', {
      keyword: input.keyword,
      documentType: input.document_type,
      resultCount: bindings.length,
      offset: input.offset,
    });

    /**
     * Zero hits is an answer, not a failure (#112): an empty first page returns the
     * same shape as a page past the end, plus a notice naming the filters and how to
     * broaden them, each step on a filter the call set and leaving the call one to
     * search on (#186) — or, for a EuroVoc search of case law, where case law is
     * searched by subject (#176). Bound each echoed value here and keep it whole in query_echo.
     */
    let emptyPageNotice: string | undefined;
    if (bindings.length === 0 && input.offset === 0) {
      // With a loading warning, leave disabled expansion flags in query_echo. in_force=false is a filter.
      const filterSummary = Object.entries(queryEcho)
        .filter(([key, value]) => !loadingNotice || value !== false || key === 'in_force')
        .map(([k, v]) => `${k}=${echoValue(String(v))}`)
        .join(', ');
      const conceptFilter =
        input.include_narrower && effectiveFilterCount > 1
          ? 'both eurovoc_concept and include_narrower'
          : 'eurovoc_concept';
      const removable = [
        ...(input.document_type ? ['document_type'] : []),
        ...(eurovocConcept ? [conceptFilter] : []),
        ...(authorInput ? ['author_institution'] : []),
        ...(input.in_force !== undefined ? ['in_force'] : []),
      ];
      // Removing a call's only filter leaves a call the no_filters gate rejects, so that
      // filter is offered another value instead; a removal is named while another remains.
      const filterSteps =
        removable.length === 0
          ? []
          : effectiveFilterCount > 1
            ? [`removing ${OR_LIST.format(removable)}`]
            : [
                removable[0] === 'in_force'
                  ? `setting in_force to ${!input.in_force}`
                  : `trying a different ${removable[0]}`,
              ];
      // The no_filters gate leaves at least one of these steps.
      const steps = [
        ...(keywordInput ? ['trying a shorter keyword'] : []),
        ...(dateFrom || dateTo ? ['expanding the date range'] : []),
        ...(byPublication ? ['expanding the publication date range'] : []),
        ...(byEffective ? ['expanding the effective date range'] : []),
        ...filterSteps,
      ];
      const guidance =
        eurovocConcept && (input.document_type === 'JUDG' || input.document_type === 'OPIN_AG')
          ? CASE_LAW_EUROVOC_GUIDANCE
          : `Broaden the search by ${OR_LIST.format(steps)}.`;
      // An unaccented keyword or author never folds up to an accented title or label (#240).
      const unaccented = [
        ...(keywordInput && isUnaccentedText(keywordInput) ? ['keyword'] : []),
        ...(authorInput && isUnaccentedText(authorInput) ? ['author_institution'] : []),
      ];
      const accents =
        unaccented.length > 0
          ? ` An unaccented ${OR_LIST.format(unaccented)} misses names spelled with accents: retry with the accented spelling if there is one (Société, not Societe).`
          : '';
      // A replica-wide gap cannot tell us whether any missing act matches these filters (#329).
      const summary = loadingNotice
        ? `No rows returned for ${filterSummary}.`
        : `No documents matched the search criteria (${filterSummary}).`;
      emptyPageNotice = `${summary} ${guidance}${accents}${skipCheck ? ' Retry later for recent acts.' : ''}`;
    } else if (bindings.length === 0) {
      emptyPageNotice = emptyOffsetNotice(input.offset);
    }

    const { hasMore, atWindowEnd } = readWindowedPage(bindings.length, input.offset, pageLimit);
    const page = bindings.slice(0, pageLimit);
    // A CELEX held by several works resolves to its canonical work (#97), in one
    // follow-up query for the page that also reads each work's types and English
    // titles, so a row reports that work's (#204).
    const resolvedWorks = await resolveCelexWorkRows(
      svc,
      page.map((b) => CellarSparqlService.bindingValue(b, 'celex') ?? ''),
      ctx,
      SEARCH_WORK_COLUMNS,
    );
    const today = new Date().toISOString().slice(0, 10);
    const rowEntries = page.map((b) => {
      const celexNumber = CellarSparqlService.bindingValue(b, 'celex') ?? '';
      const resolved = resolvedWorks.get(celexNumber);
      /**
       * Every field but the date is the resolved work's, as eurlex_get_cases and
       * eurlex_get_document report it: its types, and the greatest of its English
       * titles, else of any work's, so an untitled canonical work keeps a copy's
       * (#146). The date stays the page's, the value the row was sorted on. The page's
       * CELEX came from the triple the follow-up joins on, so a miss means CELLAR
       * changed between the two queries, and that row reads the search's aggregates.
       */
      const types = resolved
        ? columnValues(resolved.workRows, 'type')
        : (CellarSparqlService.bindingValue(b, 'types')?.split(/\s+/) ?? []);
      const title = resolved
        ? (columnValues(resolved.workRows, 'title').at(-1) ??
          columnValues(resolved.celexRows, 'title').at(-1))
        : CellarSparqlService.bindingValue(b, 'docTitle');
      const doc: z.infer<typeof DOCUMENT_SUMMARY> = {
        work_uri:
          resolved?.work ??
          CellarSparqlService.bindingValue(b, 'titledWork') ??
          CellarSparqlService.bindingValue(b, 'work') ??
          '',
        celex_number: celexNumber,
        is_consolidated: isConsolidatedCelex(celexNumber),
        // Membership in the type list, not a substring test, which would also match a
        // longer code sharing the prefix. A work with no type is a definite false.
        is_corrigendum: types.includes(CORRIGENDUM_URI),
      };
      const resourceType = resolveResourceTypeLabels(types.join(' '));
      if (resourceType) doc.resource_type = resourceType;
      const date = cellarDate(CellarSparqlService.bindingValue(b, 'docDate'));
      if (date) doc.date = date;
      const published = CellarSparqlService.bindingValue(b, 'publicationDate');
      if (published) doc.publication_date = published.slice(0, 10);
      const effectiveDates = CellarSparqlService.bindingValue(b, 'effectiveDates');
      if (effectiveDates)
        doc.effective_dates = [...new Set(effectiveDates.split(' ').filter(Boolean))].sort();
      const inForce = resolved && readInForce(resolved.workRows);
      if (inForce !== undefined) doc.in_force = inForce;
      const end = resolved && readFutureEnd(resolved.workRows, inForce, today);
      if (end) doc.end_of_validity = end;
      if (title) doc.title = title;
      // Both metadata reads follow the linked base act and skip sector-6 case law.
      const baseWork = resolved ? columnValues(resolved.workRows, 'baseWork')[0] : undefined;
      const actWork = isCaseLawCelex(celexNumber) ? undefined : baseWork || doc.work_uri;
      return { doc, actWork };
    });

    const actWorks = rowEntries.map((entry) => entry.actWork).filter((work) => work !== undefined);
    const documents = rowEntries.map((entry) => entry.doc);
    const [proceduresRead, basesRead, national] = await Promise.all([
      fetchLegislativeProceduresBatch(svc, actWorks, ctx),
      fetchLegalBases(svc, actWorks, ctx),
      fetchNationalDecisions(svc, documents, ctx),
    ]);
    const partialProcedures: string[] = [];
    const partialBases: string[] = [];
    for (const { doc, actWork } of rowEntries) {
      const decision = national.byWork.get(doc.work_uri);
      if (decision) {
        if (!doc.title?.trim() && decision.title) doc.title = decision.title;
        if (decision.countries) doc.countries = decision.countries;
        if (decision.ecli) doc.ecli = decision.ecli;
      }
      if (actWork === undefined) continue;
      if (proceduresRead.kind === 'read') {
        if (proceduresRead.partialWorks.has(actWork)) partialProcedures.push(doc.celex_number);
        const procedures = proceduresRead.proceduresByWork.get(actWork);
        if (procedures && procedures.length > 0) doc.procedures = procedures;
      }
      if (basesRead.kind === 'read') {
        if (basesRead.partialWorks.has(actWork)) partialBases.push(doc.celex_number);
        const bases = basesRead.basesByWork.get(actWork);
        if (bases) doc.legal_basis = bases;
      }
    }
    const proceduresNotice =
      proceduresRead.kind === 'unread'
        ? 'Legislative procedures could not be read from CELLAR, so procedures is left out of these rows; retry, or inspect an act with eurlex_get_document.'
        : undefined;

    /**
     * What an exact-concept search left out (#258), after the page's own guidance: the
     * enrichment keeps one notice. Omit the count on an empty later page. An
     * unanswered count is said rather than dropped: silence reads as "no narrower
     * concepts". No concept at any level holds an Advocate General opinion, so a search
     * for them is not offered the wider match.
     */
    const leftOut =
      narrowerCount &&
      input.document_type !== 'OPIN_AG' &&
      (documents.length > 0 || input.offset === 0)
        ? narrowerConceptsNotice(narrowerCount.value)
        : undefined;
    // Continue inclusively on the axis used to select the page.
    const last = documents.at(-1);
    const pageGuidance = hasMore
      ? `More documents match beyond this page; call again with offset=${input.offset + pageLimit}.`
      : atWindowEnd
        ? `This page ends at row 10,000, the last row CELLAR sorts for one search, so no later page can be read and more documents may match. ${byEffective ? effectiveWindowRoute(last?.effective_dates?.[0], effectiveFrom, effectiveTo) : byPublication ? windowEndRoute('documents', last?.publication_date, publishedFrom, 'published') : windowEndRoute('documents', last?.date, dateFrom)}`
        : emptyPageNotice;
    const notice = [
      pageGuidance,
      loadingNotice,
      leftOut,
      proceduresNotice,
      national.notice,
      basesRead.kind === 'unread'
        ? 'Legal bases could not be read from CELLAR. Retry or inspect an act with eurlex_get_document.'
        : undefined,
      partialBases.length
        ? `CELLAR returned incomplete legal basis metadata for ${partialBases.join(', ')}. Retry later for missing bases.`
        : undefined,
      partialProcedures.length
        ? `CELLAR returned incomplete procedure metadata for ${partialProcedures.join(', ')}. Retry later for missing references.`
        : undefined,
      copyRowsNotice(resolvedWorks),
    ]
      .filter(Boolean)
      .join(' ');
    if (hasMore) {
      ctx.enrich.truncated({ shown: documents.length, cap: pageLimit, guidance: notice });
    } else if (notice) {
      ctx.enrich.notice(notice);
    }

    return {
      documents,
      total: documents.length,
      offset: input.offset,
      has_more: hasMore,
      ...(hasMore ? { next_offset: input.offset + pageLimit } : {}),
      query_echo: queryEcho,
    };
  },

  format: (result) => {
    const lines: string[] = [
      `## EU Documents (${result.total} results, offset ${result.offset})\n`,
      `**Has more:** ${result.has_more}`,
    ];
    if (result.next_offset !== undefined) lines.push(`**Next offset:** ${result.next_offset}`);
    lines.push('');
    const echoEntries = Object.entries(result.query_echo);
    if (echoEntries.length > 0) {
      const filters = echoEntries.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(', ');
      lines.push(`*Filters: ${escapeMarkdownInline(filters)}*\n`);
    }
    for (const doc of result.documents) {
      lines.push(
        `### ${escapeMarkdownHeading(doc.celex_number)}${doc.title ? ` — ${escapeMarkdownHeading(doc.title)}` : ''}`,
      );
      if (doc.date) lines.push(`**Date:** ${escapeMarkdownInline(doc.date)}`);
      if (doc.ecli) lines.push(`**ECLI:** ${escapeMarkdownInline(doc.ecli)}`);
      if (doc.countries) lines.push(`**Countries:** ${doc.countries.join(', ')}`);
      if (doc.publication_date)
        lines.push(`**Published:** ${escapeMarkdownInline(doc.publication_date)}`);
      if (doc.in_force !== undefined) lines.push(`**In Force:** ${doc.in_force}`);
      if (doc.effective_dates)
        lines.push(
          `**Effective dates:** ${doc.effective_dates.map((day) => escapeMarkdownInline(day)).join(', ')}`,
        );
      if (doc.end_of_validity)
        lines.push(`**End of validity:** ${escapeMarkdownInline(doc.end_of_validity)}`);
      if (doc.resource_type) lines.push(`**Type:** ${escapeMarkdownInline(doc.resource_type)}`);
      if (doc.legal_basis)
        lines.push(
          `**Legal basis:** ${doc.legal_basis.map((basis) => escapeMarkdownInline(basis)).join(', ')}`,
        );
      for (const procedure of doc.procedures ?? []) {
        const status = procedure.status ? ` — status: ${procedure.status}` : '';
        lines.push(`**Procedure:** ${escapeMarkdownInline(procedure.reference)}${status}`);
      }
      lines.push(`**Consolidated:** ${doc.is_consolidated}`);
      lines.push(`**Corrigendum:** ${doc.is_corrigendum}`);
      lines.push(`**Work URI:** ${escapeMarkdownInline(doc.work_uri)}`);
      lines.push('');
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
