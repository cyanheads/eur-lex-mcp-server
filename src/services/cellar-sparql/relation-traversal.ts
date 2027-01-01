/**
 * @fileoverview Shared CELLAR CDM relation traversal, used by the
 * eurlex_get_relations tool and the eurlex://document/{celex}/relations
 * resource. Owns the relation-type → CDM predicate + direction model so both
 * surfaces resolve relations identically.
 * @module services/cellar-sparql/relation-traversal
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { isCaseLawCelex } from '@/services/eurlex-content/act-structure.js';
import { type ArticleFilter, articleLocationPattern } from './article-designator.js';
import { type CaseLawFacts, fetchCaseLawFacts } from './case-law-facts.js';
import { ENG_LANGUAGE_URI, parseCaseLawTitle, resolveResourceTypeLabels } from './cdm-labels.js';
import { BEST_EFFORT_READ_TIMEOUT_MS, isDegradableCellarError } from './cellar-read.js';
import { CellarSparqlService } from './cellar-sparql-service.js';
import {
  CITES_PREDICATE,
  citationEdge,
  nationalReferences,
  readCitations,
} from './citation-annotations.js';
import {
  CELEX_ALIAS_NAMESPACE,
  celexAliasUri,
  celexLiteral,
  decodeCelexAlias,
  escapeSparqlLiteral,
  isSafeSparqlIri,
} from './eli-resolution.js';
import { INCOMPLETE_WORK, incompleteWorksNotice, withIncompleteWorks } from './incomplete-works.js';
import type { CelexSector } from './keyword-match.js';
import { citedReference, partialDossierPattern } from './legislative-procedures.js';
import { ACTION_VALUES, CASE_ACTIONS, readRulings } from './lodged-case.js';
import { fetchNationalDecisions } from './national-decisions.js';
import { enrichProposals, PROPOSES_AMENDMENT } from './proposed-amendments.js';
import { queryRequestChunks } from './request-chunks.js';
import {
  cellarDate,
  readWindowedPage,
  UNDATED_PLACEHOLDERS,
  windowedLimit,
} from './sort-window.js';
import type { SparqlBinding, WorkRelation } from './types.js';
import { aliasRivalPattern } from './work-resolution.js';

/** The relation types this server exposes over the CDM graph. */
export const RELATION_TYPES = [
  'cites',
  'amends',
  'amended_by',
  'repeals',
  'repealed_by',
  'implicitly_repeals',
  'implicitly_repealed_by',
  'legal_basis',
  'basis_for',
  'interprets',
  'interpreted_by',
  'consolidated_version',
  'national_transposition',
  'adopts',
  'adopted_by',
  'declares_void',
  'declared_void_by',
  'declares_invalid',
  'declared_invalid_by',
  'declares_valid',
  'declared_valid_by',
  'confirms',
  'confirmed_by',
  'corrects',
  'corrected_by',
  'lodged_case',
  'proposes_to_amend',
  'amendment_proposed_by',
  'procedure_documents',
] as const;

export type RelationType = (typeof RELATION_TYPES)[number];

/** Public fields shared by the tool and the relation summary resource. */
export function relationFields(r: WorkRelation) {
  return {
    relation_type: r.relationType,
    direction: r.direction,
    related_work_uri: r.relatedWorkUri,
    ...(r.relatedCelexNumber ? { related_celex_number: r.relatedCelexNumber } : {}),
    ...(r.relatedMemberState ? { related_member_state: r.relatedMemberState } : {}),
    ...(r.relatedDate ? { related_date: r.relatedDate } : {}),
    ...(r.publicationDate ? { publication_date: r.publicationDate } : {}),
    ...(r.notificationDate ? { notification_date: r.notificationDate } : {}),
    ...(r.relatedTitle ? { related_title: r.relatedTitle } : {}),
    ...(r.countries ? { countries: r.countries } : {}),
    ...(r.ecli ? { ecli: r.ecli } : {}),
    ...(r.recordedAgainst ? { recorded_against: r.recordedAgainst } : {}),
    ...(r.resourceType ? { resource_type: r.resourceType } : {}),
    ...(r.procedureReferences ? { procedure_references: r.procedureReferences } : {}),
    ...(r.caseActions ? { case_actions: r.caseActions } : {}),
    ...(r.rulings ? { rulings: r.rulings } : {}),
    ...(r.procedures ? { procedures: r.procedures } : {}),
    ...(r.adoptedBy ? { adopted_by: r.adoptedBy } : {}),
  };
}

type Direction = 'outgoing' | 'incoming' | 'both';

/**
 * The link from a consolidated text to its base act. Every CELEX-bearing
 * consolidation carries exactly one, so it names an act's consolidations however
 * they are numbered (`32000O0007` is consolidated as `02000X0776-…` as well as
 * `02000O0007-…`). The broader `cdm:act_consolidated_consolidates_resource_legal`
 * also points at amending acts and at consolidations of other acts, and needed an
 * act-number match that missed every consolidation outside the `0{act}-YYYYMMDD`
 * shape.
 */
const CONSOLIDATION_BASE_PREDICATE = 'cdm:act_consolidated_based_on_resource_legal';
const ACTION_PREDICATE = '?actionPredicate';
const MEMBER_PREDICATE = 'cdm:dossier_contains_work';
const MEMBERSHIP =
  '(cdm:work_part_of_dossier|^cdm:dossier_initiated_by_act_preparatory|^cdm:dossier_produces_resource_legal|^cdm:dossier_contains_work)';

/**
 * Per-relation-type CDM traversal spec: the predicate to follow and the
 * direction(s) relative to the source work.
 *
 * CELLAR models amendment and consolidation one-directionally, so two types are
 * the INCOMING side of a predicate whose name reads the other way — the
 * dedicated `…amended_by…` and `…has_consolidated_version…` predicates carry
 * zero triples:
 *  - `amended_by` is the incoming side of `…amends…` (`?amender amends <work>`).
 *  - `consolidated_version` is the incoming side of
 *    {@link CONSOLIDATION_BASE_PREDICATE} (each consolidated text points back to
 *    its one base act; there is no forward `…has_consolidated_version…` link).
 *
 * Repeal carries triples in the natural direction on `…repeals…` and
 * `…implicitly_repeals…`, so each is exposed as a pair of distinct enum values —
 * `repeals`/`repealed_by` and `implicitly_repeals`/`implicitly_repealed_by` — the
 * outgoing and incoming sides of one predicate, the same inversion `amends`/
 * `amended_by` uses. That lets a caller ask either "what did this act repeal?" or
 * "what repealed it?", and keeps explicit and implicit repeal distinguishable.
 *
 * Legal basis and case-law interpretation pair the same way:
 *  - `legal_basis` is the outgoing side of `…based_on…` (the treaty article or act
 *    this act rests on); `basis_for` is its incoming side, the works naming this
 *    act among their legal bases — implementing and delegated acts, but also
 *    Parliament resolutions and drafts, which CELLAR links with the same predicate.
 *  - `interprets` is the outgoing side of `…case-law_interpretes…`, whose subject is
 *    always sector-6 case law (what a ruling interprets); `interpreted_by` is its
 *    incoming side, the rulings interpreting this act.
 *  - `adopts` is the outgoing side of `…adopts…`, whose subject is the adopting act:
 *    usually the Commission proposal it adopts, but also the international agreement
 *    a concluding decision adopts or the joint-committee decision a regulation
 *    implements; `adopted_by` is its incoming side, the act that adopted this work.
 *    Like `basis_for`, both are unfiltered: callers tell targets apart by CELEX.
 *
 * Case-law outcomes pair the same way (#237, #325), each predicate's subject a ruling:
 *  - `declares_void` is the outgoing side of `…case-law_declares_void…`: the act a
 *    ruling annuls or the ruling it sets aside; `declared_void_by` is its incoming side.
 *  - `declares_invalid` is the outgoing side of
 *    `…case-law_declares_void_by_preliminary_ruling…`: the act a preliminary ruling
 *    declares invalid, an edge CELLAR records under this predicate alone (none of its
 *    170 is also a `declares_void` edge, 2026-12-18); `declared_invalid_by` is its
 *    incoming side. Annulment and invalidity stay distinguishable, as explicit and
 *    implicit repeal do.
 *  - `declares_valid` and its inverse `declared_valid_by` record validity on the
 *    grounds examined. A ruling can invalidate a different provision of the same act.
 *  - `confirms` is the outgoing side of `…case-law_confirms…`: the work a ruling leaves
 *    standing by dismissing an action or appeal against it, as unfounded or
 *    inadmissible; `confirmed_by` is its incoming side.
 *
 * Correction pairs the same way (#242): `corrects` is the outgoing side of
 * `…resource_legal_corrects_resource_legal`, whose subject is the corrigendum, so it
 * names the act a corrigendum corrects; `corrected_by` is its incoming side, an act's
 * corrigenda, and a judgment's rectification orders. Its inverse predicate
 * `…corrected_by…` carries no triple (2026-12-18).
 *
 * Each of these types is one direction only; `cites` is symmetric ("citation
 * graph"), so both directions are surfaced and tagged via `?direction`.
 *
 * `annotated` marks the types whose predicate CELLAR reifies with location axioms
 * ({@link locationAxiom}) naming a provision of the edge's object: amendment,
 * explicit and implicit repeal, interpretation, and adoption (2026-10-24: 203,244,
 * 978, 1,156, 19,539, and 4 axioms), and annulment, invalidity, and confirmation
 * (2026-12-18: 300, 151, and 864), as well as validity. Citation, legal basis, consolidation, and national
 * transposition carry none, so their rows never read provisions; a citation edge carries
 * its own annotation instead, read by {@link readCitations}. Correction is not
 * annotated either: 78 of its 29,722 axioms record a location, and that location is in
 * the corrigendum (`RCART.1 VERS.ES`), not the act it corrects (2026-12-18).
 */
const RELATION_SPECS: Record<
  RelationType,
  { predicate: string; direction: Direction; annotated?: true }
> = {
  cites: { predicate: CITES_PREDICATE, direction: 'both' },
  amends: {
    predicate: 'cdm:resource_legal_amends_resource_legal',
    direction: 'outgoing',
    annotated: true,
  },
  amended_by: {
    predicate: 'cdm:resource_legal_amends_resource_legal',
    direction: 'incoming',
    annotated: true,
  },
  repeals: {
    predicate: 'cdm:resource_legal_repeals_resource_legal',
    direction: 'outgoing',
    annotated: true,
  },
  repealed_by: {
    predicate: 'cdm:resource_legal_repeals_resource_legal',
    direction: 'incoming',
    annotated: true,
  },
  implicitly_repeals: {
    predicate: 'cdm:resource_legal_implicitly_repeals_resource_legal',
    direction: 'outgoing',
    annotated: true,
  },
  implicitly_repealed_by: {
    predicate: 'cdm:resource_legal_implicitly_repeals_resource_legal',
    direction: 'incoming',
    annotated: true,
  },
  legal_basis: { predicate: 'cdm:resource_legal_based_on_resource_legal', direction: 'outgoing' },
  basis_for: { predicate: 'cdm:resource_legal_based_on_resource_legal', direction: 'incoming' },
  interprets: {
    predicate: 'cdm:case-law_interpretes_resource_legal',
    direction: 'outgoing',
    annotated: true,
  },
  interpreted_by: {
    predicate: 'cdm:case-law_interpretes_resource_legal',
    direction: 'incoming',
    annotated: true,
  },
  consolidated_version: { predicate: CONSOLIDATION_BASE_PREDICATE, direction: 'incoming' },
  national_transposition: {
    predicate: 'cdm:measure_national_implementing_implements_resource_legal',
    direction: 'incoming',
  },
  adopts: {
    predicate: 'cdm:resource_legal_adopts_resource_legal',
    direction: 'outgoing',
    annotated: true,
  },
  adopted_by: {
    predicate: 'cdm:resource_legal_adopts_resource_legal',
    direction: 'incoming',
    annotated: true,
  },
  declares_void: {
    predicate: 'cdm:case-law_declares_void_resource_legal',
    direction: 'outgoing',
    annotated: true,
  },
  declared_void_by: {
    predicate: 'cdm:case-law_declares_void_resource_legal',
    direction: 'incoming',
    annotated: true,
  },
  declares_invalid: {
    predicate: 'cdm:case-law_declares_void_by_preliminary_ruling_resource_legal',
    direction: 'outgoing',
    annotated: true,
  },
  declared_invalid_by: {
    predicate: 'cdm:case-law_declares_void_by_preliminary_ruling_resource_legal',
    direction: 'incoming',
    annotated: true,
  },
  declares_valid: {
    predicate: 'cdm:case-law_declares_valid_resource_legal',
    direction: 'outgoing',
    annotated: true,
  },
  declared_valid_by: {
    predicate: 'cdm:case-law_declares_valid_resource_legal',
    direction: 'incoming',
    annotated: true,
  },
  confirms: {
    predicate: 'cdm:case-law_confirms_resource_legal',
    direction: 'outgoing',
    annotated: true,
  },
  confirmed_by: {
    predicate: 'cdm:case-law_confirms_resource_legal',
    direction: 'incoming',
    annotated: true,
  },
  corrects: { predicate: 'cdm:resource_legal_corrects_resource_legal', direction: 'outgoing' },
  corrected_by: { predicate: 'cdm:resource_legal_corrects_resource_legal', direction: 'incoming' },
  lodged_case: { predicate: ACTION_PREDICATE, direction: 'incoming', annotated: true },
  proposes_to_amend: { predicate: PROPOSES_AMENDMENT, direction: 'outgoing' },
  amendment_proposed_by: { predicate: PROPOSES_AMENDMENT, direction: 'incoming' },
  procedure_documents: { predicate: MEMBER_PREDICATE, direction: 'incoming' },
};

/**
 * The types a call that names none reads best-effort: its other types answer without them,
 * and the notice names the ones CELLAR did not return. A type the caller names, and every
 * type outside this set, ends the call when CELLAR does not return it.
 */
const BEST_EFFORT_TYPES: ReadonlySet<RelationType> = new Set([
  'declares_valid',
  'declared_valid_by',
  'lodged_case',
  'proposes_to_amend',
  'amendment_proposed_by',
  'procedure_documents',
]);

/**
 * Bound all attempts together, leaving time for follow-ups. The 292 dossiers of
 * 52009DC0665 took up to 10.5 s for `procedure_documents` (2026-12-29).
 */
const BEST_EFFORT_TYPE_TIMEOUT_MS = 15_000;

/** A stalled validity lookup must leave time to read the other relations' provisions. */
function validityTimeoutMs(remainingMs: number): number {
  return Math.min(BEST_EFFORT_TYPE_TIMEOUT_MS, Math.ceil(remainingMs / 2));
}

/** True when `type` reads incoming edges or membership in the source's dossiers. */
export function readsIncoming(type: RelationType): boolean {
  return RELATION_SPECS[type].direction !== 'outgoing';
}

const OWL = 'http://www.w3.org/2002/07/owl#';
const MODIFIED_LOCATION =
  '<http://publications.europa.eu/ontology/annotation#reference_to_modified_location>';

/**
 * The `owl:Axiom` CELLAR reifies an edge `source predicate target` with, binding
 * the provision designator it records to `location`. The axiom's annotated source
 * and target are the edge's own work URIs; one edge carries one axiom per
 * designator, and CELLAR records some twice. Full IRIs, since the service's prefix
 * block declares neither vocabulary.
 */
export function locationAxiom(
  axiom: string,
  source: string,
  predicate: string,
  target: string,
  location: string,
): string {
  return `${axiom} <${OWL}annotatedSource> ${source} ; <${OWL}annotatedProperty> ${predicate} ; <${OWL}annotatedTarget> ${target} ; ${MODIFIED_LOCATION} ${location} .`;
}

/**
 * An edge's two ends: the related work's variable on one side, on the other the term
 * the source reads — its work `<…>`, or {@link VERSION_WORK} over a version set.
 */
function edgeEnds(
  source: string,
  related: string,
  direction: 'outgoing' | 'incoming',
): [source: string, target: string] {
  return direction === 'outgoing' ? [source, related] : [related, source];
}

/**
 * The consolidated versions of the post-Lisbon treaties, each numbered with its own
 * sector-1 CELEX: the TFEU (`E`) and TEU (`M`) of 2008, 2010, 2012, and 2016, and the
 * Charter of Fundamental Rights (`P`) of 2007, 2010, 2012, and 2016. A provision keeps
 * its number in every version, and CELLAR files its incoming edges against whichever
 * version their author cited (#199): rulings mostly on 2007/2008, legal-basis links on
 * the later versions, citations on all four. No predicate links the versions to one
 * another, so the set is the CELEX suffix under the four prefixes.
 */
const LISBON_TREATY_YEARS = new Map<string, readonly string[]>([
  ['E', ['2008', '2010', '2012', '2016']],
  ['M', ['2008', '2010', '2012', '2016']],
  ['P', ['2007', '2010', '2012', '2016']],
]);

/** A post-Lisbon treaty by its CELEX letter: the TFEU (`E`), the TEU (`M`), the Charter (`P`). */
export type LisbonTreaty = 'E' | 'M' | 'P';

/**
 * The CELEX of article `article` (1–999) in the newest consolidated version of
 * `treaty`: `1`, that version's year, the letter, and the number zero-padded to three
 * digits, as CELLAR numbers each article's work (`12016E102`, #207).
 */
export function currentTreatyArticleCelex(treaty: LisbonTreaty, article: number): string {
  // Every LisbonTreaty is a key of the table, so the fallback never fires.
  const newest = LISBON_TREATY_YEARS.get(treaty)?.at(-1) ?? '';
  return `1${newest}${treaty}${String(article).padStart(3, '0')}`;
}

/** A Lisbon treaty article (`12016E102`, three digits) or whole text (`12016E/TXT`). */
const LISBON_TREATY_CELEX = /^1(\d{4})([EMP])(\d{3}|\/TXT)$/;

/**
 * The same-numbered CELEX of every version of the Lisbon treaty article or whole text
 * `celex` names, oldest first, `celex` among them; `undefined` for any other CELEX —
 * a protocol, annex, or declaration, a pre-Lisbon treaty, every act.
 */
export function treatyVersionCelex(celex: string): string[] | undefined {
  const [, year = '', treaty = '', part = ''] = LISBON_TREATY_CELEX.exec(celex) ?? [];
  const years = LISBON_TREATY_YEARS.get(treaty);
  return years?.includes(year) ? years.map((version) => `1${version}${treaty}${part}`) : undefined;
}

/** One version of a Lisbon treaty article or text: its CELEX and the work CELLAR files it under. */
export interface TreatyVersion {
  celex: string;
  workUri: string;
}

/** The versions among `celexNumbers` that resolved to a work, in that order. */
export function resolvedVersions(
  celexNumbers: readonly string[],
  works: ReadonlyMap<string, string>,
): TreatyVersion[] {
  return celexNumbers.flatMap((celex) => {
    const workUri = works.get(celex);
    return workUri ? [{ celex, workUri }] : [];
  });
}

/**
 * Where `article` points on a Lisbon treaty CELEX (#199):
 *  - `text`: on a whole text, the article's own versions (`12016P/TXT` with 47 reads
 *    `12007P047` … `12016P047`). Interpretation edges on a whole text record no
 *    provision, so the provision filter would match nothing there. No Lisbon treaty
 *    article carries a letter or a four-digit number, so such an article names none;
 *  - `same`: on an article, the article it names, which needs no filter;
 *  - `other`: on an article, any other article — provisions recorded on an article's
 *    work are relative to it (`L2LA`), so no other article can match.
 * `undefined` for any other CELEX, whose `interpreted_by` the provision filter narrows.
 */
export type TreatyArticleRoute =
  | { kind: 'text'; versionCelex: string[] }
  | { kind: 'same' }
  | { kind: 'other'; celexArticle: string };

export function treatyArticleRoute(
  celex: string,
  article: ArticleFilter,
): TreatyArticleRoute | undefined {
  const versions = treatyVersionCelex(celex);
  if (!versions) return;
  // After the sector, year, and treaty letter: `102` or `/TXT`.
  const part = celex.slice(6);
  if (part === '/TXT') {
    const named = !article.letter && article.number.length <= 3;
    const number = article.number.padStart(3, '0');
    return {
      kind: 'text',
      versionCelex: named ? versions.map((version) => version.replace('/TXT', number)) : [],
    };
  }
  const celexArticle = part.replace(/^0+/, '');
  return !article.letter && article.number === celexArticle
    ? { kind: 'same' }
    : { kind: 'other', celexArticle };
}

/** The variable a version set's arms bind to each version's work. */
const VERSION_WORK = '?versionWork';

/**
 * `VALUES` binding `variable` to each IRI the IRI guard accepts; CELLAR's own work
 * URIs always pass.
 */
function iriValues(variable: string, iris: readonly string[]): string {
  return `VALUES ${variable} { ${iris
    .filter(isSafeSparqlIri)
    .map((iri) => `<${iri}>`)
    .join(' ')} }`;
}

/** The `VALUES` block binding {@link VERSION_WORK} to a version set's works. */
function versionValues(versions: readonly TreatyVersion[]): string {
  return iriValues(
    VERSION_WORK,
    versions.map((version) => version.workUri),
  );
}

/**
 * Collapse each `{CODE|…/CODE}` authority token of a recorded designator to its
 * code, the token's last URI segment repeated: `{AR|…/fd_370/AR} 43 {PA|…/fd_370/PA} 4`
 * reads `AR 43 PA 4`. A token whose code differs from its URI's last segment
 * (`{TIRE |…/fd_370/TIRE}`), and any other brace text, stays verbatim. The pattern
 * cannot backtrack across a brace or a bar, so the pass is linear in the value.
 */
export function compactProvision(value: string): string {
  return value.replace(/\{([^{}|]+)\|([^{}|]*)\}/g, (token, code: string, uri: string) =>
    uri.endsWith(`/${code}`) ? code : token,
  );
}

/**
 * The filter keeping a row only when CELLAR records its edge as reaching `article`: an
 * `interpreted_by` row by one of its recorded provisions, an incoming `cites` row by one
 * of its cited fragments ({@link citationEdge}). Pushed into the paged query, so
 * LIMIT, OFFSET, and the sentinel row count matching works alone.
 */
function articleFilterClause(
  sourceTerm: string,
  related: string,
  predicate: string,
  direction: 'outgoing' | 'incoming',
  article: ArticleFilter,
): string {
  const [source, target] = edgeEnds(sourceTerm, related, direction);
  return `FILTER EXISTS { ${locationAxiom('?articleAxiom', source, predicate, target, '?articleLocation')} FILTER(REGEX(STR(?articleLocation), "${escapeSparqlLiteral(articleLocationPattern(article))}")) }`;
}

/**
 * Ceiling on the per-direction page size: the largest `limit` the
 * eurlex_get_relations tool serves, clamping anything above it. It is not the
 * tool's default, which its input schema sets. Each relation type is queried
 * independently with its own LIMIT so a high-volume type (e.g. `cites`) can't
 * starve rarer types under a single shared cap; a symmetric type splits its cap
 * per direction too (see `buildRelationQuery`). The service caps further if
 * MAX_SPARQL_RESULTS is lower — callers clamp to it to keep both sides of a
 * symmetric query capped consistently.
 */
export const PER_TYPE_LIMIT_CEILING = 100;

/**
 * CELEX constraint pushed into a relation arm before LIMIT/OFFSET and continuation
 * proof. Consolidations require a CELEX; national transposition measures require a
 * sector-`7` CELEX with the source directive's act core; a caller's `relatedSectors`
 * requires one opening with a listed sector. Requiring and filtering the related
 * CELEX before grouping also makes one work with several CELEX values occupy exactly
 * one page row, reported by a CELEX that passed. Client-side checks remain as
 * belt-and-suspenders for the pattern.
 */
interface CelexConstraint {
  /** Regular expression applied to the related work's required CELEX identifier. */
  pattern?: string;
  /** Sectors the related work's required CELEX must open with. */
  sectors?: readonly CelexSector[];
}

/**
 * The FILTERs a CELEX constraint applies to `variable`, the related work's CELEX. The
 * sector test lists members of the closed sector set, so no caller character reaches
 * it; the pattern is built from the source act core and member-state codes.
 */
function celexFilters(variable: string, celex: CelexConstraint): string[] {
  return [
    ...(celex.pattern ? [`FILTER(REGEX(STR(${variable}), "${celex.pattern}"))`] : []),
    ...(celex.sectors
      ? [
          `FILTER(SUBSTR(STR(${variable}), 1, 1) IN (${celex.sectors.map((sector) => `"${sector}"`).join(', ')}))`,
        ]
      : []),
  ];
}

/**
 * `FILTER NOT EXISTS` leaving out `related` when it is a copy (#209): a work holding a
 * CELEX that another work carries the alias of ({@link aliasRivalPattern}), as the
 * `cdm:do_not_index` copies of case law and preparatory acts do beside the work their
 * CELEX resolves to (#97). Each such CELEX then reads as that one work, with its own
 * title, date, and provisions. The filter binds the CELEX itself, so a related work
 * with no CELEX passes. No copy was found carrying an edge that the work its CELEX
 * resolves to lacks, and no national implementing measure shares a CELEX with another
 * work (2026-11-17). Provisions can sit on the copy alone, and go unread: on 2026-12-21,
 * five `interpreted_by` provisions on three rulings and 21 `confirmed_by` provisions on
 * two rulings did. The annotations of a citation edge can too, and are read from the copy
 * ({@link readCitations}). On one line, since a window-end continuation query carrying it
 * is handed to callers as one.
 */
function copyExclusion(related: string): string {
  const rival = aliasRivalPattern(related, '?ownCelex').replace(/\n\s*/g, ' ');
  return `FILTER NOT EXISTS { ${related} cdm:resource_legal_id_celex ?ownCelex . ${rival} }`;
}

/** Only national decisions can originate the additional citation paths. */
function nationalCitations(
  direction: 'outgoing' | 'incoming',
  celex?: CelexConstraint,
  outgoing?: readonly string[],
) {
  if (direction === 'outgoing') return outgoing;
  return celex?.sectors?.includes('8') === false ? undefined : ('incoming' as const);
}

/** The triple from `source` to `target`, or the longer pattern a shared procedure or a case notice needs. */
function relationEdge(
  source: string,
  predicate: string,
  target: string,
  national: 'incoming' | readonly string[] | undefined,
  article?: ArticleFilter,
): string {
  if (predicate === CITES_PREDICATE) return citationEdge(source, target, national, article);
  if (predicate === MEMBER_PREDICATE) {
    // Virtuoso miscorrelates EXISTS in this grouped query and admits bare objects.
    return `${target} ${MEMBERSHIP} ?dossier . ?dossier cdm:procedure_code_interinstitutional_reference_procedure ?procedureRef ; cdm:dossier_contains_work ${source} . FILTER(${source} != ${target}) ${source} ?property ?object .`;
  }
  if (predicate === ACTION_PREDICATE) {
    return `${ACTION_VALUES} ${source} ${predicate} ${target} . ${source} a cdm:communication_case_new .`;
  }
  return `${source} ${predicate} ${target} .`;
}

/**
 * One direction's graph pattern for a relation predicate, tagged with its direction.
 * With `versions`, the edge reaches any of the version works rather than `workUri`.
 * A related work that is a copy of another's CELEX is left out ({@link copyExclusion}).
 */
function relationArm(
  workUri: string,
  predicate: string,
  direction: 'outgoing' | 'incoming',
  celex?: CelexConstraint,
  article?: ArticleFilter,
  versions?: readonly TreatyVersion[],
  outgoing?: readonly string[],
): string {
  const sourceTerm = versions ? VERSION_WORK : `<${workUri}>`;
  const [source, target] = edgeEnds(sourceTerm, '?relatedWork', direction);
  const national = nationalCitations(direction, celex, outgoing);
  const edge = `${versions ? `${versionValues(versions)}\n    ` : ''}${relationEdge(source, predicate, target, national, article)}`;
  const celexFilter = celex
    ? celexFilters('?relatedCelex', celex)
        .map((filter) => `\n    ${filter}`)
        .join('')
    : '';
  // Partial consolidated replicas (#295) drop `cdm:resource_legal_id_celex` and
  // `cdm:work_date_document` while keeping `owl:sameAs` under `resource/celex/` and
  // `cdm:act_consolidated_date`. Use a two-arm UNION without `copyExclusion` (an
  // OPTIONAL+OPTIONAL+COALESCE+copyExclusion shape times out on Virtuoso, and no
  // consolidation alias names two works or a non-sector-0 work).
  if (predicate === CONSOLIDATION_BASE_PREDICATE) {
    return `${edge}
    {
      ?relatedWork cdm:resource_legal_id_celex ?ownCelex .
      BIND(STR(?ownCelex) AS ?relatedCelex)
    }
    UNION
    {
      ?relatedWork <${OWL}sameAs> ?celexAlias .
      FILTER(STRSTARTS(STR(?celexAlias), "${CELEX_ALIAS_NAMESPACE}"))
      BIND(STRAFTER(STR(?celexAlias), "${CELEX_ALIAS_NAMESPACE}") AS ?relatedCelex)
    }${celexFilter}
    OPTIONAL { ?relatedWork cdm:work_date_document ?docDate . }
    OPTIONAL { ?relatedWork cdm:act_consolidated_date ?consDate . }
    BIND(COALESCE(STR(?docDate), STR(?consDate)) AS ?relatedDate)
    BIND("${direction}" AS ?direction)`;
  }
  // A pushed constraint requires the related CELEX; other relation types keep it
  // OPTIONAL so CELEX-less related works still return.
  const celexTriple = celex
    ? `?relatedWork cdm:resource_legal_id_celex ?relatedCelex .`
    : `OPTIONAL { ?relatedWork cdm:resource_legal_id_celex ?relatedCelex . }`;
  const articleFilter =
    article && predicate !== CITES_PREDICATE
      ? `\n    ${articleFilterClause(sourceTerm, '?relatedWork', predicate, direction, article)}`
      : '';
  // `?relatedDate` drives the per-direction ordering below; it stays OPTIONAL so
  // related works without a document date still return (they sort last under DESC).
  return `${edge}
    ${celexTriple}${celexFilter}
    ${copyExclusion('?relatedWork')}
    OPTIONAL { ?relatedWork cdm:work_date_document ?relatedDate . }${articleFilter}
    BIND("${direction}" AS ?direction)`;
}

/** CELLAR's no-date placeholders formatted for a SPARQL `NOT IN (...)` filter. */
const UNDATED_PLACEHOLDER_LITERALS = UNDATED_PLACEHOLDERS.map((date) => `"${date}"`).join(', ');

/** When a national implementing measure was notified to the Commission. */
const NOTIFICATION_DATE_PREDICATE = 'cdm:measure_national_implementing_date_notification';

/** When a national implementing measure was published in its national official journal. */
const JOURNAL_DATE_PREDICATE = 'cdm:measure_national_implementing_date_official_journal';

/**
 * Filtered `OPTIONAL` reading a date of a national implementing measure while excluding
 * CELLAR's undated placeholders before `MIN`/`MAX` aggregation, so placeholders cannot
 * dominate `MIN` on directives with mixed real and placeholder dates (#221, #260).
 */
function measureDateOptional(subject: string, predicate: string, variable: string): string {
  return `OPTIONAL {\n    ${subject} ${predicate} ${variable} .\n    FILTER(STR(${variable}) NOT IN (${UNDATED_PLACEHOLDER_LITERALS}))\n  }`;
}

/**
 * Build a single-relation-type SPARQL query, ordered by the related work's
 * document date DESC, then by work URI, and paged (LIMIT + OFFSET).
 *
 * Ordering is the fix for the unordered-cap bug: an incoming edge on a
 * heavily-related act (e.g. works citing the GDPR) returns thousands of rows, so
 * an unordered LIMIT dropped the newest. Newest-first keeps the most recent within
 * the cap; `OFFSET` reaches the rest.
 *
 * Each arm leaves copies out before grouping ({@link copyExclusion}, #209), so `LIMIT`,
 * `OFFSET`, the sentinel row, and the 10,000-row window count one row per related
 * CELEX, the work it resolves to. Dropping copies from a page already cut would return
 * it short, and its sentinel could prove a row that is then dropped.
 *
 * The date is aggregated as `MAX(STR(?relatedDate))`. CELLAR evaluates `MAX` over the
 * OPTIONAL `xsd:date` wrongly in this grouped query, attaching dates of other works
 * and not the same ones on every call, so pages were neither the newest works nor
 * stable across calls. ISO `YYYY-MM-DD` strings sort lexically in date order, and
 * the string aggregate returns each work its own date. `?relatedWork` breaks ties:
 * it is the GROUP BY key, so the order is total and a same-date run cannot reorder
 * across a page boundary. An undated work's aggregate stays unbound and sorts after
 * every dated one.
 *
 * A symmetric type (`cites`, direction `both`) is a UNION of two subqueries, each
 * ordered and capped independently, so a dense outgoing set can't consume the
 * incoming budget and vice versa. The per-direction LIMITs must each be ≤
 * MAX_SPARQL_RESULTS: this query carries no outer LIMIT, and the internal `query`
 * path passes its subselect LIMITs through unchanged (the service imposes an outer
 * bound only on the raw escape hatch), so an over-cap here would return an
 * over-budget arm — callers pass a limit already clamped to the service ceiling.
 *
 * Each row's English title is joined after paging (#119): the per-direction
 * subqueries find the page, and the outer query adds one `OPTIONAL` English
 * expression title per paged work, so the join touches at most `limit` works per
 * direction however many works relate. Joining it inside the subqueries would
 * aggregate a title for every related work before `LIMIT`. The title aggregates as
 * `MAX(STR(?relatedTitle))` — one value, the same on every call, for a work with
 * several English titles — grouped by the subquery's projected variables, so the
 * rows, dates, and CELEX values are the subqueries' own.
 *
 * The outer query carries its own `ORDER BY ?direction DESC(?relatedDateMax)
 * ?relatedWork`, the subquery order within each direction. Without it the union
 * (and the regrouped rows) come back in an implementation-defined order, and the
 * caller slices each direction to `perTypeLimit` after grouping the rows by
 * direction — so an arbitrary interleaving can place the private continuation
 * sentinel inside the kept slice and drop a real relation instead.
 *
 * With `versions` (#199), the incoming arm binds {@link VERSION_WORK} to each version's
 * work in a `VALUES` block and follows the edge to any of them, so a related work whose
 * edges reach two versions still groups into one row, dated and paged once. A `FILTER`
 * joining the versions' CELEX literals instead was timed at 51–117 s on Charter Article
 * 47; the `VALUES` arm answers in well under a second there.
 */
function buildRelationQuery(
  workUri: string,
  spec: { predicate: string; direction: Direction },
  limit: number,
  offset: number,
  celex?: CelexConstraint,
  article?: ArticleFilter,
  versions?: readonly TreatyVersion[],
  includeMeasureDates = false,
  outgoing?: readonly string[],
): string {
  const actions = spec.predicate === ACTION_PREDICATE;
  const members = spec.predicate === MEMBER_PREDICATE;
  const projection =
    'SELECT ?relatedWork (SAMPLE(?relatedCelex) AS ?relatedCelexSample) ?direction (MAX(STR(?relatedDate)) AS ?relatedDateMax)' +
    (actions ? ' (GROUP_CONCAT(DISTINCT ?action; separator=" ") AS ?caseActions)' : '');
  // Over a version set, the incoming arm also names the versions each related work's
  // edges reach: at most four work URIs, far inside the size a grouped concatenation
  // fails at (SR319, about 4 KB).
  const recordedAgainst = versions
    ? ` (GROUP_CONCAT(DISTINCT STR(${VERSION_WORK}); separator=" ") AS ?recordedAgainst)`
    : '';
  const paging = `GROUP BY ?relatedWork ?direction ORDER BY DESC(?relatedDateMax) ?relatedWork LIMIT ${limit} OFFSET ${offset}`;
  // An article is one of the source work's, so it narrows the edges reaching that work.
  const subquery = (direction: 'outgoing' | 'incoming') => {
    const [armVersions, armArticle] = direction === 'incoming' ? [versions, article] : [];
    return `{ ${projection}${armVersions ? recordedAgainst : ''} WHERE {
    ${relationArm(workUri, spec.predicate, direction, celex, armArticle, armVersions, outgoing)}
  } ${paging} }`;
  };
  const page =
    spec.direction === 'both'
      ? `${subquery('outgoing')} UNION ${subquery('incoming')}`
      : subquery(spec.direction);
  const recorded = (versions ? ' ?recordedAgainst' : '') + (actions ? ' ?caseActions' : '');
  // For national_transposition, join the work-level journal and notification dates in
  // the outer query (zero extra round trips) with placeholder filtering inside each
  // OPTIONAL (#221, #260).
  const measureDateProjection = includeMeasureDates
    ? ' (MIN(STR(?publicationDate)) AS ?publicationDateMin) (MIN(STR(?notificationDate)) AS ?notificationDateMin)'
    : '';
  const measureDateBlocks = includeMeasureDates
    ? `\n  ${measureDateOptional('?relatedWork', JOURNAL_DATE_PREDICATE, '?publicationDate')}\n  ${measureDateOptional('?relatedWork', NOTIFICATION_DATE_PREDICATE, '?notificationDate')}`
    : '';
  const order = 'ORDER BY ?direction DESC(?relatedDateMax) ?relatedWork';
  const result = `SELECT ?relatedWork ?relatedCelexSample ?direction ?relatedDateMax${recorded} (MAX(STR(?relatedTitle)) AS ?relatedTitleMax)${measureDateProjection} WHERE {
  ${page}
  OPTIONAL {
    ?relatedExpr cdm:expression_belongs_to_work ?relatedWork .
    ?relatedExpr cdm:expression_uses_language <${ENG_LANGUAGE_URI}> .
    ?relatedExpr cdm:expression_title ?relatedTitle .
  }${measureDateBlocks}
} GROUP BY ?relatedWork ?relatedCelexSample ?direction ?relatedDateMax${recorded} ${order}`;
  if (!members) {
    // These edges can only lead to case notices, consolidations, or national measures.
    if (actions || spec.predicate === CONSOLIDATION_BASE_PREDICATE || includeMeasureDates)
      return result;
    // An unidentified work may also lack its provision annotations. Check the
    // relation before article and sector filters, without inferring either match.
    const incompleteEdge = (direction: 'incoming' | 'outgoing') => {
      const acrossVersions = direction === 'incoming' && versions;
      const term = acrossVersions ? VERSION_WORK : `<${workUri}>`;
      const [from, to] = edgeEnds(term, '?incompleteWork', direction);
      return `${acrossVersions ? versionValues(acrossVersions) : ''} ${from} ${spec.predicate} ${to} .`;
    };
    const edge =
      spec.direction === 'both'
        ? `{ ${incompleteEdge('outgoing')} } UNION { ${incompleteEdge('incoming')} }`
        : incompleteEdge(spec.direction);
    return `${withIncompleteWorks(result, `${edge} ?incompleteWork a cdm:legislation_secondary .`)} ${order}`;
  }
  // Expand references only after paging by work. A shared work can have hundreds
  // of references (past Virtuoso's GROUP_CONCAT limit). The second arm warns
  // about incomplete dossiers independently of the requested page and sectors.
  const source = versions ? versionValues(versions) : `VALUES ${VERSION_WORK} { <${workUri}> }`;
  // The four-version VALUES block recurs in each unpaged arm. Drop indentation
  // here so even maximum-length work IRIs fit CELLAR's request limit.
  return `SELECT * WHERE {
    {
      { ${result} }
      ${source}
      ${VERSION_WORK} ${MEMBERSHIP} ?shared .
      ?shared cdm:dossier_contains_work ?relatedWork ; cdm:procedure_code_interinstitutional_reference_procedure ?procedureRef .
      OPTIONAL { ?relatedWork cdm:work_has_resource-type ?memberType . }
    }
    UNION
    {
      SELECT DISTINCT ?_partial WHERE {
        ${source}
        ${VERSION_WORK} ${MEMBERSHIP} ?linked .
        ${partialDossierPattern('?linked')}
        FILTER(?_partial = 1)
      }
    }
    UNION
    {
      SELECT DISTINCT ?incompleteWork WHERE {
        ${source}
        ${VERSION_WORK} ${MEMBERSHIP} ?d .
        ?d cdm:dossier_contains_work ?incompleteWork ; cdm:procedure_code_interinstitutional_reference_procedure ?ref .
        ?incompleteWork a cdm:legislation_secondary .
        FILTER(?incompleteWork != ${VERSION_WORK})
        ${INCOMPLETE_WORK}
      }
    }
  } ORDER BY DESC(?relatedDateMax) ?relatedWork`.replace(/\n +/g, '\n');
}

/**
 * Extract a CELEX's act-identifying core — the `{year}{type}{number}` that
 * follows the one-character sector — so a national implementing measure (sector
 * `7`) can be matched to the directive it transposes (`32016L0680` and
 * `72016L0680CZE_225030` both yield `2016L0680`). Returns `undefined` when the
 * string doesn't parse as a CELEX.
 */
const CELEX_ACT_CORE_RE = /^[0-9A-Z](\d{4}[A-Z]{1,2}\d+)/;
function celexActCore(celex: string): string | undefined {
  return CELEX_ACT_CORE_RE.exec(celex)?.[1];
}

/**
 * The member-state codes a sector-7 CELEX carries after the act core: ISO 3166-1
 * alpha-3 for the 27 member states plus `GBR` for the United Kingdom. Every CELEX of
 * a national implementing measure in CELLAR carries one of these 28, in upper case,
 * and nothing else (268,076 values, 2026-10-14).
 */
export const MEMBER_STATE_CODES = [
  'AUT',
  'BEL',
  'BGR',
  'CYP',
  'CZE',
  'DEU',
  'DNK',
  'ESP',
  'EST',
  'FIN',
  'FRA',
  'GBR',
  'GRC',
  'HRV',
  'HUN',
  'IRL',
  'ITA',
  'LTU',
  'LUX',
  'LVA',
  'MLT',
  'NLD',
  'POL',
  'PRT',
  'ROU',
  'SVK',
  'SVN',
  'SWE',
] as const;

export type MemberStateCode = (typeof MEMBER_STATE_CODES)[number];

/**
 * Each member state's two-letter code: ISO 3166-1 alpha-2 plus the EU's own `EL`
 * (Greece) and `UK` (the United Kingdom). A two-letter code never reaches the CELEX
 * pattern as given — the pattern is right-unanchored, so `ES` would match the
 * Estonian `EST` measures rather than the Spanish `ESP` ones.
 */
const MEMBER_STATE_ALPHA2 = new Map<string, MemberStateCode>([
  ['AT', 'AUT'],
  ['BE', 'BEL'],
  ['BG', 'BGR'],
  ['CY', 'CYP'],
  ['CZ', 'CZE'],
  ['DE', 'DEU'],
  ['DK', 'DNK'],
  ['EE', 'EST'],
  ['EL', 'GRC'],
  ['ES', 'ESP'],
  ['FI', 'FIN'],
  ['FR', 'FRA'],
  ['GB', 'GBR'],
  ['GR', 'GRC'],
  ['HR', 'HRV'],
  ['HU', 'HUN'],
  ['IE', 'IRL'],
  ['IT', 'ITA'],
  ['LT', 'LTU'],
  ['LU', 'LUX'],
  ['LV', 'LVA'],
  ['MT', 'MLT'],
  ['NL', 'NLD'],
  ['PL', 'POL'],
  ['PT', 'PRT'],
  ['RO', 'ROU'],
  ['SE', 'SWE'],
  ['SI', 'SVN'],
  ['SK', 'SVK'],
  ['UK', 'GBR'],
]);

/**
 * The member-state code a caller's value names — one of {@link MEMBER_STATE_CODES}
 * or its two-letter code, in any case and with surrounding whitespace — as the
 * three-letter code a sector-7 CELEX carries; `undefined` for anything else.
 */
export function toMemberStateCode(value: string): MemberStateCode | undefined {
  const code = value.trim().toUpperCase();
  return (
    MEMBER_STATE_CODES.find((memberState) => memberState === code) ?? MEMBER_STATE_ALPHA2.get(code)
  );
}

/**
 * CELEX pattern for a national implementing measure that transposes the act
 * identified by `sourceActCore`: sector `7`, the source act core, then the
 * three-letter member-state code every sector-7 CELEX carries
 * (`72016L0680CZE_225030`, `72014L0056FIN_240353`) — any code, or one of
 * `memberStates` when the caller narrows to them (`^72022L2555(DEU|FRA)`).
 *
 * The country code is what anchors the act core on its right-hand side, and it
 * has to be there: a left-anchored `^7{core}` alone also matches a longer act
 * number that merely starts with the same digits, so measures transposing a
 * hypothetical `32016L06801` would be returned as transpositions of
 * `32016L0680`. The trailing measure number is deliberately left
 * unanchored — no digit can extend the act core across three letters, so
 * anchoring it would add false-rejection risk without closing anything.
 * Verified against 3,000 sector-7 CELEX values pulled live from CELLAR: all
 * carry the three-letter code. The codes come from the closed
 * {@link MEMBER_STATE_CODES} set, so no caller character reaches the pattern.
 */
function nationalMeasureCelexPattern(
  sourceActCore: string,
  memberStates?: readonly MemberStateCode[],
): string {
  const memberState = memberStates?.length ? `(${memberStates.join('|')})` : '[A-Z]{3}';
  return `^7${sourceActCore}${memberState}`;
}

/**
 * True when a CELEX names a consolidated text: sector `0` is the consolidated-text
 * sector, and every CELEX-bearing consolidation linked to a base act carries it,
 * including those outside the `0{act}-YYYYMMDD` shape (`02006A0901(01)-20090301`,
 * `02003T0000-20040501`).
 */
export function isConsolidatedCelex(celex: string): boolean {
  return celex.startsWith('0');
}

/** A consolidated text's base act, as its based-on link names it. */
export interface ConsolidationBase {
  /** CELEX of the base act. */
  celex: string;
  workUri: string;
}

/**
 * Outcome of reading a consolidated work's base-act CELEX through
 * {@link CONSOLIDATION_BASE_PREDICATE} (#277): found, absent (no link or no CELEX on
 * the base work), or unread because CELLAR failed.
 */
export type ConsolidationBaseCelexRead =
  { baseCelex: string; kind: 'found' } | { kind: 'none' } | { kind: 'unread' };

/**
 * Resolve a consolidated work's base-act CELEX via {@link CONSOLIDATION_BASE_PREDICATE}
 * without scanning consolidated versions (#277). Best-effort: bounded by
 * {@link BEST_EFFORT_READ_TIMEOUT_MS}; CELLAR failures log a warning and return
 * `{ kind: 'unread' }`, while caller abort, `RequestCancelled`, and non-CELLAR errors
 * propagate.
 */
export async function findConsolidationBaseCelex(
  svc: Pick<CellarSparqlService, 'query'>,
  workUri: string,
  ctx: Context,
): Promise<ConsolidationBaseCelexRead> {
  if (!isSafeSparqlIri(workUri)) return { kind: 'none' };
  const query = `SELECT ?baseCelex WHERE {
  <${workUri}> ${CONSOLIDATION_BASE_PREDICATE} ?baseWork .
  ?baseWork cdm:resource_legal_id_celex ?baseCelex .
} ORDER BY ?baseCelex LIMIT 1`;
  let bindings: SparqlBinding[];
  try {
    bindings = await svc.query(query, ctx, { timeoutMs: BEST_EFFORT_READ_TIMEOUT_MS });
  } catch (error) {
    if (!isDegradableCellarError(error, ctx.signal)) throw error;
    ctx.log.warning('Consolidated base-act lookup failed; continuing without base_act_celex', {
      workUri,
      error: error.message,
    });
    return { kind: 'unread' };
  }
  const baseCelex = CellarSparqlService.bindingValue(bindings[0], 'baseCelex');
  return baseCelex ? { kind: 'found', baseCelex } : { kind: 'none' };
}

/**
 * Count canonical interpreting rulings of `workUri` for which CELLAR records no
 * `reference_to_modified_location` axiom (#281), excluding `do_not_index` copies via
 * {@link copyExclusion}. Best-effort: bounded by {@link BEST_EFFORT_READ_TIMEOUT_MS};
 * returns `undefined` on a degradable CELLAR error or missing/non-integer count, while
 * caller abort, `RequestCancelled`, and non-CELLAR errors propagate.
 */
export async function countUnannotatedInterpretingRulings(
  svc: Pick<CellarSparqlService, 'query'>,
  workUri: string,
  ctx: Context,
): Promise<number | undefined> {
  if (!isSafeSparqlIri(workUri)) return;
  const { predicate } = RELATION_SPECS.interpreted_by;
  const query = `SELECT (COUNT(DISTINCT ?relatedWork) AS ?unannotated) WHERE {
  ?relatedWork ${predicate} <${workUri}> .
  ${copyExclusion('?relatedWork')}
  FILTER NOT EXISTS { ${locationAxiom('?axiom', '?relatedWork', predicate, `<${workUri}>`, '?location')} }
}`;
  let bindings: SparqlBinding[];
  try {
    bindings = await svc.query(query, ctx, { timeoutMs: BEST_EFFORT_READ_TIMEOUT_MS });
  } catch (error) {
    if (!isDegradableCellarError(error, ctx.signal)) throw error;
    ctx.log.warning('Unannotated interpreting rulings count failed; continuing without count', {
      workUri,
      error: error.message,
    });
    return;
  }
  const raw = CellarSparqlService.bindingValue(bindings[0], 'unannotated');
  if (raw === undefined || !/^\d+$/.test(raw)) return;
  const count = Number(raw);
  return Number.isSafeInteger(count) ? count : undefined;
}

/** Where a CELEX stands among its act's consolidated versions. */
export interface ConsolidationContext {
  /**
   * The base act of the consolidated versions: the linked base of a consolidated
   * text, or the requested act itself when it has a current consolidated version.
   * Absent for a consolidated text with no based-on link, or whose base work
   * carries no CELEX — a base that can't be named, so the text reads as its own.
   */
  base?: ConsolidationBase;
  /** The act's newest consolidated version in effect today. Absent when it has none. */
  current?: { asOf: string; celex: string; workUri?: string };
  /**
   * For a base-act CELEX with no consolidated version in effect, one dated after
   * today (the latest, when there are several), which does not apply yet. Absent
   * otherwise.
   */
  pending?: { asOf: string; celex: string; workUri?: string };
  /** Consolidation date of a consolidated-text CELEX, ISO 8601. */
  requestedAsOf?: string;
  /** CELLAR work URI of the requested consolidated-text CELEX (#295). */
  requestedWorkUri?: string;
}

/**
 * Locate a CELEX among its act's consolidated versions in one query. A base-act
 * CELEX reads its newest consolidation; a consolidated-text CELEX (sector `0`)
 * reads its own work URI and consolidation date, its optional base act's work and
 * CELEX, and that base act's newest consolidation.
 *
 * An act's consolidations are the works whose {@link CONSOLIDATION_BASE_PREDICATE}
 * is its work, carrying `cdm:act_consolidated_date` and either
 * `cdm:resource_legal_id_celex` or an `owl:sameAs` alias under `resource/celex/`
 * (covering partial SPARQL replicas, #295, while excluding CELEX-less works). The
 * newest is the latest `cdm:act_consolidated_date` on or before today, which also
 * supplies its `asOf`: a consolidation dated in the future does not apply yet and is
 * never the current one. The date orders the versions, not the CELEX, because one
 * act's consolidations can be numbered differently. Dates compare as ISO strings, the
 * form `STR()` renders an `xsd:date` in.
 *
 * A base act whose consolidations are all dated in the future has no current
 * version; the same query reads one of those as `pending`, so a caller can say no
 * consolidated version is in effect yet. Both arms are OPTIONAL, and unbound values
 * sort last under `DESC`, so a current version always wins the one row returned.
 *
 * Self-contained: returns the consolidated work URI(s) so callers need not emit a
 * second CELEX resolution query (#295).
 */
export async function findConsolidation(
  svc: Pick<CellarSparqlService, 'query'>,
  celex: string,
  ctx: Context,
): Promise<ConsolidationContext> {
  const today = new Date().toISOString().slice(0, 10);
  const versionPattern = (
    workVar: string,
    dateVar: string,
    celexVar: string,
    ownVar: string,
    aliasVar: string,
    dateFilter: string,
  ) => `${workVar} ${CONSOLIDATION_BASE_PREDICATE} ?baseWork ;
      cdm:act_consolidated_date ${dateVar} .
    ${dateFilter}
    OPTIONAL { ${workVar} cdm:resource_legal_id_celex ${ownVar} . }
    OPTIONAL {
      ${workVar} <${OWL}sameAs> ${aliasVar} .
      FILTER(STRSTARTS(STR(${aliasVar}), "${CELEX_ALIAS_NAMESPACE}"))
    }
    BIND(COALESCE(STR(${ownVar}), STRAFTER(STR(${aliasVar}), "${CELEX_ALIAS_NAMESPACE}")) AS ${celexVar})
    FILTER(BOUND(${celexVar}) && ${celexVar} != "")`;

  const currentPattern = versionPattern(
    '?current',
    '?currentDate',
    '?currentCelex',
    '?currentOwn',
    '?currentAlias',
    `FILTER(STR(?currentDate) <= "${today}")`,
  );
  const pendingPattern = versionPattern(
    '?pending',
    '?pendingDate',
    '?pendingCelex',
    '?pendingOwn',
    '?pendingAlias',
    `FILTER(STR(?pendingDate) > "${today}")`,
  );
  const newestFirst = 'ORDER BY DESC(STR(?currentDate)) DESC(?currentCelex)';

  const aliasUri = celexAliasUri(celex);
  const safeAlias = isSafeSparqlIri(aliasUri) ? aliasUri : undefined;
  const requestedMatch = safeAlias
    ? `{
    ?requested cdm:resource_legal_id_celex ${celexLiteral(celex)} .
  }
  UNION
  {
    ?requested <${OWL}sameAs> <${safeAlias}> ;
      cdm:act_consolidated_date ?_reqDateCheck .
  }`
    : `?requested cdm:resource_legal_id_celex ${celexLiteral(celex)} .`;

  const query = isConsolidatedCelex(celex)
    ? `
SELECT ?requested ?requestedDate ?baseWork ?baseCelex ?current ?currentCelex ?currentDate WHERE {
  ${requestedMatch}
  OPTIONAL { ?requested cdm:act_consolidated_date ?requestedDate . }
  OPTIONAL {
    ?requested ${CONSOLIDATION_BASE_PREDICATE} ?baseWork .
    OPTIONAL { ?baseWork cdm:resource_legal_id_celex ?baseCelex . }
    OPTIONAL {
      ${currentPattern}
    }
  }
} ${newestFirst} LIMIT 1`
    : `
SELECT ?baseWork ?current ?currentCelex ?currentDate ?pending ?pendingCelex ?pendingDate WHERE {
  ?baseWork cdm:resource_legal_id_celex ${celexLiteral(celex)} .
  OPTIONAL {
    ${currentPattern}
  }
  OPTIONAL {
    ${pendingPattern}
  }
} ${newestFirst} DESC(STR(?pendingDate)) LIMIT 1`;

  const [row] = await svc.query(query, ctx);
  if (!row) return {};

  const version = (workVariable: string, celexVariable: string, dateVariable: string) => {
    const rawCelex = CellarSparqlService.bindingValue(row, celexVariable);
    const date = CellarSparqlService.bindingValue(row, dateVariable);
    const workUri = CellarSparqlService.bindingValue(row, workVariable);
    const versionCelex = rawCelex ? decodeCelexAlias(rawCelex) : undefined;
    return versionCelex && date
      ? { celex: versionCelex, asOf: date.slice(0, 10), ...(workUri ? { workUri } : {}) }
      : undefined;
  };
  const baseWork = CellarSparqlService.bindingValue(row, 'baseWork');
  const current = version('current', 'currentCelex', 'currentDate');

  if (!isConsolidatedCelex(celex)) {
    if (!baseWork) return {};
    if (current) return { base: { workUri: baseWork, celex }, current };
    const pending = version('pending', 'pendingCelex', 'pendingDate');
    return pending ? { pending } : {};
  }
  const requestedWorkUri = CellarSparqlService.bindingValue(row, 'requested');
  if (!requestedWorkUri && !baseWork) return {};
  const baseCelex = CellarSparqlService.bindingValue(row, 'baseCelex');
  const requestedAsOf = CellarSparqlService.bindingValue(row, 'requestedDate')?.slice(0, 10);
  return {
    ...(requestedWorkUri ? { requestedWorkUri } : {}),
    ...(baseWork && baseCelex ? { base: { workUri: baseWork, celex: baseCelex } } : {}),
    ...(current ? { current } : {}),
    ...(requestedAsOf ? { requestedAsOf } : {}),
  };
}

/** A relation type and direction whose page ends at CELLAR's sort window (#154). */
export interface RelationWindowEnd {
  /**
   * A ready-to-run SELECT, for the raw SPARQL tool, listing the direction's related
   * works past the page — see {@link continuationQuery}.
   */
  continuationQuery: string;
  direction: 'outgoing' | 'incoming';
  /** Related date of the direction's last row on the page; absent when that row reports none. */
  lastDate?: string;
  relationType: RelationType;
}

/**
 * The SELECT that lists a direction's related works past a page ending at row
 * 10,000, ordered as the page was: the works dated on or before the date the page's
 * last row sorted on (CELLAR's undated placeholder included), newest first, or — when
 * the page ended among the undated works, which sort last — the undated works. Either
 * way the page's own last rows come first again, and nothing past them is skipped.
 *
 * Ungrouped by design: CELLAR evaluates a grouped `MAX` over the date wrongly (see
 * {@link buildRelationQuery}), so a work with several dates or CELEX numbers repeats
 * rather than being aggregated. The CELEX constraint of the relation type carries
 * over, `relatedSectors` included, and so do an `article` filter and the exclusion of
 * copies ({@link copyExclusion}), so the rows are the ones the traversal would have
 * returned.
 */
function continuationQuery(
  workUri: string,
  predicate: string,
  direction: 'outgoing' | 'incoming',
  lastDate: string | undefined,
  celex?: CelexConstraint,
  article?: ArticleFilter,
  versions?: readonly TreatyVersion[],
  outgoing?: readonly string[],
): string {
  // Over a version set (#199) the edge reaches any version, and DISTINCT lists a work
  // whose edges reach two of them once per date and CELEX, as without one.
  const sourceTerm = versions ? VERSION_WORK : `<${workUri}>`;
  const [source, target] = edgeEnds(sourceTerm, '?work', direction);
  const national = nationalCitations(direction, celex, outgoing);
  const edge = `${versions ? `${versionValues(versions)} ` : ''}${relationEdge(source, predicate, target, national, article)}`;
  const select =
    versions ||
    predicate === MEMBER_PREDICATE ||
    predicate === ACTION_PREDICATE ||
    (predicate === CITES_PREDICATE && national)
      ? 'SELECT DISTINCT'
      : 'SELECT';
  const celexPattern = `${
    celex
      ? `?work cdm:resource_legal_id_celex ?celex .${celexFilters('?celex', celex)
          .map((filter) => ` ${filter}`)
          .join('')}`
      : 'OPTIONAL { ?work cdm:resource_legal_id_celex ?celex }'
  } ${copyExclusion('?work')}${article && predicate !== CITES_PREDICATE ? ` ${articleFilterClause(sourceTerm, '?work', predicate, direction, article)}` : ''}`;
  return lastDate
    ? `${select} ?work ?celex ?date WHERE { ${edge} ?work cdm:work_date_document ?date . ${celexPattern} FILTER(?date <= "${lastDate}"^^xsd:date) } ORDER BY DESC(?date) ?work`
    : `${select} ?work ?celex WHERE { ${edge} ${celexPattern} FILTER NOT EXISTS { ?work cdm:work_date_document ?date } } ORDER BY ?work`;
}

/** The case-law facts a sector-6 relation row carries: two arms and one label join (#220, #243). */
const RELATION_CASE_LAW_FACTS = ['countries', 'procedure_types'] as const;

/**
 * Traverse the requested CDM relation types for a work — one query per type, run
 * concurrently — and return de-duplicated relations tagged with their type and
 * direction. Each type is resolved through its own query (and its own LIMIT) so
 * the per-type caps are independent.
 *
 * `sourceCelex` is the CELEX identity of the work being traversed, supplied from
 * the CELEX input or resolved from the work URI. It gates the act-number filter of
 * `national_transposition`, which requires a sector-`7` CELEX carrying the source
 * directive's act core followed by a member-state code, selecting the matching
 * identifier before grouping when one national measure has several CELEX values,
 * and reports that code as the row's `relatedMemberState` — the only relation type
 * that carries one. The filter is pushed into the SPARQL query (see
 * `CelexConstraint`) so LIMIT/OFFSET and the truncation count operate on valid rows
 * only (issue #45), and re-applied client-side below as belt-and-suspenders. An
 * absent `sourceCelex` — an addressed work with no CELEX, or one whose CELEX
 * identity is ambiguous because the work carries several — returns no
 * `national_transposition` rows without issuing a query at all, since selecting
 * measures with no source act is precisely the arbitrary binding the constraint
 * exists to prevent.
 *
 * `consolidated_version` follows the based-on link, which reaches this act's
 * consolidations alone, and requires only that the related work carry a CELEX:
 * a CELEX-less `CONS_TEXT` member or manifestation work can't be fetched via
 * get_document. Every other relation type is returned unfiltered.
 *
 * `memberStates`, when non-empty, narrows `national_transposition` to the measures
 * of those member states by replacing the pattern's any-code segment with their
 * alternation, so paging and `hasMore` count matching measures only. Every other
 * relation type ignores it.
 *
 * `perTypeLimit` bounds each direction of each type; `offset` (below 10,000) pages
 * within a direction. Each query requests one additional grouped row per direction,
 * then removes that private sentinel before returning. `hasMore` is true only when a
 * direction produced that additional row. Near row 10,000 CELLAR's sort window cuts
 * the request (#154): the sentinel, then part of the page, no longer fit, and a
 * direction that fills what the window allows is listed in `windowEnds` with its
 * last related date and the query that continues it — its rows may continue past
 * row 10,000, where no offset reaches.
 *
 * Each relation carries the related work's date — the value its page is ordered
 * by — and its English title (#119), each omitted when the work has none. CELLAR's
 * undated placeholder reads as no date (#184), and no other language stands in for
 * a missing English title.
 *
 * `article` narrows `interpreted_by` to the rulings with a recorded provision in
 * that article ({@link articleLocationPattern}), and with `citations` set the incoming
 * side of `cites` to the works recorded as citing it ({@link citationEdge}),
 * pushed into the paged query and its window-end continuation; every other type, and
 * the outgoing side of `cites`, ignores it.
 *
 * `relatedSectors`, when non-empty, keeps the related works whose CELEX opens with
 * one of those sectors, in every type: each arm requires the CELEX and tests its first
 * character before grouping, so paging and `hasMore` count matching works only, and
 * a related work with no CELEX is left out. `national_transposition` is sector 7 by
 * its pattern, so with `7` listed its query is the unfiltered one, and without `7` it
 * returns no rows and sends no query.
 *
 * With `provisions` set, each page row of an annotated type (see
 * {@link RELATION_SPECS}) carries the distinct designators its edge's location
 * axioms record, compacted ({@link compactProvision}) and sorted; a row with none
 * carries no `provisions`. They are read by one follow-up query per annotated type
 * with rows on the page, keyed on those rows (`VALUES`) and ungrouped: a
 * `GROUP_CONCAT` inside the paged query fails once an edge's designators pass
 * about 4 KB (Virtuoso SR319, HTTP 500). The follow-up runs after the page query,
 * so it adds one round-trip to the call; its keys are split into as many requests as
 * CELLAR's request limit needs ({@link queryRequestChunks}), sent together. A follow-up CELLAR
 * fails, in any of its requests, is reported in `provisionsUnavailable` and the type's
 * rows are returned without provisions; the caller's cancellation still ends the call.
 *
 * With `caseLaw` set (#220), every kept page row whose `relatedCelexNumber` is sector
 * 6 (`isCaseLawCelex`) parses `referringCourt` and `caseReference` from `relatedTitle`
 * (keeping `relatedTitle` intact) and reads its {@link RELATION_CASE_LAW_FACTS}, the
 * originating countries and procedure types (#243), in one {@link fetchCaseLawFacts}
 * follow-up keyed on those rows' works and running alongside `readProvisions`.
 * Non-sector-6 rows stay untouched and send no facts query. A CELLAR failure on the
 * facts follow-up (excluding caller abort and `RequestCancelled`) sets
 * `caseLawFactsUnavailable` and keeps all rows with their parsed title fields, without
 * `countries` or `procedureTypes`.
 *
 * `versions`, for a Lisbon treaty article or text (#199), are its versions, the source
 * work among them: every incoming arm but `national_transposition` (a measure's CELEX
 * names the one act it transposes) reads the edges reaching any of them as one arm —
 * one row per related work, paged as one, its provisions read from the versions its
 * edges reach — and each of its rows carries `recordedAgainst`, the CELEX of those
 * versions. `articleVersions` replaces them for the types `article` narrows, which then
 * read no article filter: an article's versions on a whole text, or none, when their
 * incoming arm is not sent. Outgoing arms read the source work alone.
 *
 * With `bestEffort` set, for a call that names no type, a {@link BEST_EFFORT_TYPES} page
 * query CELLAR fails, or leaves unanswered for {@link BEST_EFFORT_TYPE_TIMEOUT_MS}, is
 * reported in `unreadTypes` beside every other type's rows; the caller's cancellation
 * still ends the call.
 *
 * With `citations` set (#257), each `cites` page row carries the places CELLAR annotates
 * its edge with ({@link readCitations}), read in one follow-up beside the others and just
 * as best-effort: a CELLAR failure sets `citationsUnavailable` and leaves the rows
 * without them.
 */
export async function traverseRelations(
  svc: Pick<CellarSparqlService, 'query' | 'queryWithContinuation'>,
  workUri: string,
  types: readonly RelationType[],
  ctx: Context,
  options: {
    article?: ArticleFilter | undefined;
    articleVersions?: readonly TreatyVersion[] | undefined;
    bestEffort?: boolean;
    caseLaw?: boolean;
    citations?: boolean;
    memberStates?: readonly MemberStateCode[] | undefined;
    offset?: number;
    perTypeLimit: number;
    provisions?: boolean;
    relatedSectors?: readonly CelexSector[] | undefined;
    sourceCelex?: string | undefined;
    versions?: readonly TreatyVersion[] | undefined;
  },
): Promise<{
  caseLawFactsUnavailable: boolean;
  citationsUnavailable: boolean;
  graphNotices: string[];
  hasMore: boolean;
  provisionsUnavailable: RelationType[];
  relations: WorkRelation[];
  /** Types with no answer from CELLAR: neither rows nor evidence that there are none. */
  unreadTypes: RelationType[];
  windowEnds: RelationWindowEnd[];
}> {
  const { article, memberStates, offset = 0, perTypeLimit, relatedSectors, sourceCelex } = options;
  const sectors = relatedSectors?.length ? relatedSectors : undefined;
  const narrowedByArticle = (type: RelationType) =>
    type === 'interpreted_by' ||
    type === 'lodged_case' ||
    (type === 'cites' && options.citations === true);
  const articleFor = (type: RelationType) => (narrowedByArticle(type) ? article : undefined);
  const versionsFor = (type: RelationType): readonly TreatyVersion[] | undefined => {
    if (narrowedByArticle(type) && options.articleVersions) return options.articleVersions;
    return readsIncoming(type) && type !== 'national_transposition' ? options.versions : undefined;
  };
  const sourceActCore = sourceCelex ? celexActCore(sourceCelex) : undefined;
  const fetchLimit = windowedLimit(offset, perTypeLimit);
  const unreadTypes: RelationType[] = [];
  /** A type's page rows, or none and an entry in `unreadTypes` for a best-effort one. */
  const readPage = async (type: RelationType, query: string): Promise<SparqlBinding[]> => {
    const optional = options.bestEffort && BEST_EFFORT_TYPES.has(type);
    try {
      // `query`, whose deadline ends the whole retry ladder. The page's LIMITs, sentinel
      // row included, sit in its subselects, which neither method rewrites.
      const timeoutMs =
        type === 'declares_valid' || type === 'declared_valid_by'
          ? validityTimeoutMs
          : BEST_EFFORT_TYPE_TIMEOUT_MS;
      const rows = optional
        ? await svc.query(query, ctx, { timeoutMs })
        : await svc.queryWithContinuation(query, ctx);
      if (
        rows.some(
          (row) =>
            !row.relatedWork?.value &&
            !row.incompleteWork?.value &&
            !(type === 'procedure_documents' && row._partial),
        )
      ) {
        throw serviceUnavailable('CELLAR returned a relation without a related work.', {
          reason: 'sparql_unavailable',
        });
      }
      return rows;
    } catch (error) {
      if (!optional || !isDegradableCellarError(error, ctx.signal)) throw error;
      ctx.log.warning('Relation type not returned; page returned without it', {
        relationType: type,
        error: error.message,
      });
      unreadTypes.push(type);
      return [];
    }
  };
  const perType = await Promise.all(
    types.map(
      async (
        type,
      ): Promise<{
        type: RelationType;
        bindings: SparqlBinding[];
        outgoing?: Map<string, Set<string>>;
        celex?: CelexConstraint;
        versions?: readonly TreatyVersion[];
      }> => {
        const armVersions = versionsFor(type);
        // With no version to read, no incoming edge can match: a symmetric type keeps its
        // outgoing arm, and any other sends no query.
        const versions = armVersions?.length ? armVersions : undefined;
        const { predicate, direction } = RELATION_SPECS[type];
        const outgoingOnly = armVersions?.length === 0;
        if (outgoingOnly && direction !== 'both') return { type, bindings: [] };
        /**
         * Push relation-specific CELEX validity into the query before pagination:
         * sector-7 same-act national measures, the caller's sectors, and CELEX-bearing
         * consolidations.
         */
        let celex: CelexConstraint | undefined;
        if (type === 'national_transposition') {
          // With no source act core there is no pattern that selects this act's
          // implementing measures, and every row is dropped either way; nor without
          // sector 7 among the caller's sectors, since every measure is sector 7. Return
          // the empty result directly rather than spending a CELLAR round-trip on a
          // query whose filter can match nothing.
          if (!sourceActCore || (sectors && !sectors.includes('7'))) return { type, bindings: [] };
          celex = { pattern: nationalMeasureCelexPattern(sourceActCore, memberStates) };
        } else if (sectors) {
          celex = { sectors };
        } else if (type === 'consolidated_version') {
          celex = {};
        }
        const outgoing =
          type === 'cites' && sourceCelex?.startsWith('8')
            ? await nationalReferences(svc, workUri, ctx)
            : undefined;
        return {
          type,
          ...(outgoing ? { outgoing } : {}),
          bindings: await readPage(
            type,
            buildRelationQuery(
              workUri,
              { predicate, direction: outgoingOnly ? 'outgoing' : direction },
              fetchLimit,
              offset,
              celex,
              articleFor(type),
              versions,
              type === 'national_transposition',
              outgoing ? [...outgoing.keys()] : undefined,
            ),
          ),
          ...(celex ? { celex } : {}),
          ...(versions ? { versions } : {}),
        };
      },
    ),
  );

  const nationalMeasureRe = sourceActCore
    ? new RegExp(nationalMeasureCelexPattern(sourceActCore, memberStates))
    : undefined;
  const relations: WorkRelation[] = [];
  const windowEnds: RelationWindowEnd[] = [];
  const pageRowsByType = new Map<RelationType, WorkRelation[]>();
  const graphNotices: string[] = [];
  let hasMore = false;
  for (const { type, bindings, celex, versions, outgoing } of perType) {
    const versionCelex = new Map(versions?.map((version) => [version.workUri, version.celex]));
    // Each row beside the date its page sorted it on, CELLAR's undated placeholder
    // included: the row reports a real date alone, and a window end continues from
    // the sort date.
    const rowsByDirection = new Map<
      'outgoing' | 'incoming',
      { row: Omit<WorkRelation, 'direction'>; sortDate: string | undefined }[]
    >();
    // Rows CELLAR returned per direction, before the client-side re-checks: the
    // window is reached by what the query read, not by what survived them.
    const fetchedByDirection = new Map<'outgoing' | 'incoming', number>();
    const seenForType = new Set<string>();
    const members = new Map<string, { refs: Set<string>; types: Set<string> }>();
    const incomplete = incompleteWorksNotice(type, bindings);
    if (incomplete) graphNotices.push(incomplete);
    if (type === 'procedure_documents') {
      for (const b of bindings) {
        const work = CellarSparqlService.bindingValue(b, 'relatedWork');
        if (!work) continue;
        const ref = CellarSparqlService.bindingValue(b, 'procedureRef');
        const resource = CellarSparqlService.bindingValue(b, 'memberType');
        const fields = members.get(work) ?? { refs: new Set<string>(), types: new Set<string>() };
        if (ref) fields.refs.add(citedReference(ref));
        if (resource) fields.types.add(resource);
        members.set(work, fields);
      }
      // Only the filtered UNION arm binds _partial. Virtuoso can project 0 even after filtering for 1.
      if (bindings.some((b) => b._partial && !b.relatedWork))
        graphNotices.push(
          'CELLAR is missing a dossier reference. The procedure_documents page may be incomplete even when empty. Retry to check.',
        );
    }
    for (const b of bindings) {
      const relatedWorkUri = CellarSparqlService.bindingValue(b, 'relatedWork');
      if (!relatedWorkUri || b.incompleteWork) continue;
      if (type === 'procedure_documents' && seenForType.has(`incoming|${relatedWorkUri}`)) continue;
      const direction =
        CellarSparqlService.bindingValue(b, 'direction') === 'incoming' ? 'incoming' : 'outgoing';
      fetchedByDirection.set(direction, (fetchedByDirection.get(direction) ?? 0) + 1);
      const rawRelatedCelex = CellarSparqlService.bindingValue(b, 'relatedCelexSample');
      const relatedCelex =
        type === 'consolidated_version' && rawRelatedCelex
          ? decodeCelexAlias(rawRelatedCelex)
          : rawRelatedCelex;
      const sortDate = CellarSparqlService.bindingValue(b, 'relatedDateMax')?.slice(0, 10);
      const relatedDate = cellarDate(sortDate);
      const measureDate = (variable: string) =>
        type === 'national_transposition'
          ? cellarDate(CellarSparqlService.bindingValue(b, variable)?.slice(0, 10))
          : undefined;
      const publicationDate = measureDate('publicationDateMin');
      const notificationDate = measureDate('notificationDateMin');
      const relatedTitle = CellarSparqlService.bindingValue(b, 'relatedTitleMax');
      const fields = members.get(relatedWorkUri);
      const resourceType = fields && resolveResourceTypeLabels([...fields.types].join(' '));
      const actions = CellarSparqlService.bindingValue(b, 'caseActions')?.split(' ');
      // The version works the grouped incoming row's edges reach, as their CELEX.
      const recordedAgainst = [
        ...new Set(
          (CellarSparqlService.bindingValue(b, 'recordedAgainst') ?? '')
            .split(' ')
            .flatMap((versionWork) => versionCelex.get(versionWork) ?? []),
        ),
      ].toSorted();

      // Keep CELEX-constrained relation lists trustworthy at a glance. These
      // checks mirror the SPARQL filters as client-side belt-and-suspenders.
      if (type === 'consolidated_version' && !relatedCelex) continue;
      let relatedMemberState: string | undefined;
      if (type === 'national_transposition') {
        const match = relatedCelex ? nationalMeasureRe?.exec(relatedCelex) : undefined;
        if (!match) continue;
        // The anchored pattern ends on the member-state code, so the match's last
        // three characters are that code (#85).
        relatedMemberState = match[0].slice(-3);
      }

      // Redundant since the query groups by ?relatedWork ?direction, which already
      // yields one row per pair; kept as a guard so a future projection change
      // cannot reintroduce duplicate relations in the output.
      const typeKey = `${direction}|${relatedWorkUri}`;
      if (seenForType.has(typeKey)) continue;
      seenForType.add(typeKey);
      const rows = rowsByDirection.get(direction) ?? [];
      rows.push({
        row: {
          relationType: type,
          relatedWorkUri,
          ...(actions
            ? { caseActions: CASE_ACTIONS.filter((k) => actions.includes(k)).sort() }
            : {}),
          ...(fields?.refs.size ? { procedureReferences: [...fields.refs].sort() } : {}),
          ...(resourceType ? { resourceType } : {}),
          ...(relatedCelex ? { relatedCelexNumber: relatedCelex } : {}),
          ...(relatedMemberState ? { relatedMemberState } : {}),
          ...(relatedDate ? { relatedDate } : {}),
          ...(publicationDate ? { publicationDate } : {}),
          ...(notificationDate ? { notificationDate } : {}),
          ...(relatedTitle ? { relatedTitle } : {}),
          ...(recordedAgainst.length > 0 ? { recordedAgainst } : {}),
        },
        sortDate,
      });
      rowsByDirection.set(direction, rows);
    }

    for (const [direction, rows] of rowsByDirection) {
      if (rows.length > perTypeLimit) hasMore = true;
      const kept = rows.slice(0, perTypeLimit);
      const page = kept.map(({ row }) => ({ ...row, direction }));
      relations.push(...page);
      pageRowsByType.set(type, [...(pageRowsByType.get(type) ?? []), ...page]);
      const fetched = fetchedByDirection.get(direction) ?? 0;
      if (readWindowedPage(fetched, offset, perTypeLimit).atWindowEnd) {
        // A page ending among placeholder-dated works continues through them, bounded
        // by the placeholder; reporting no date must not send it to the undated works.
        const lastSortDate = kept.at(-1)?.sortDate;
        const lastDate = cellarDate(lastSortDate);
        windowEnds.push({
          relationType: type,
          direction,
          ...(lastDate ? { lastDate } : {}),
          continuationQuery: continuationQuery(
            workUri,
            RELATION_SPECS[type].predicate,
            direction,
            lastSortDate,
            celex,
            direction === 'incoming' ? articleFor(type) : undefined,
            direction === 'incoming' ? versions : undefined,
            outgoing ? [...outgoing.keys()] : undefined,
          ),
        });
      }
    }
  }

  const provisionsUnavailable: RelationType[] = [];
  let caseLawFactsUnavailable = false;
  let citationsUnavailable = false;
  const followUps: Promise<void>[] = [];
  const proposals = pageRowsByType.get('amendment_proposed_by');
  if (proposals)
    followUps.push(
      enrichProposals(svc, proposals, ctx).then((notices) => {
        graphNotices.push(...notices);
      }),
    );
  const lodged = pageRowsByType.get('lodged_case');
  if (lodged) {
    graphNotices.push(
      'lodged_case rulings include judgments and orders, including interim orders. Neither a match nor its absence establishes final disposition.',
    );
    followUps.push(
      readRulings(svc, lodged, ctx, BEST_EFFORT_READ_TIMEOUT_MS).catch((error) => {
        if (!isDegradableCellarError(error, ctx.signal)) throw error;
        graphNotices.push('CELLAR did not return rulings for lodged_case. Retry to check.');
      }),
    );
  }

  const citesRows = options.citations ? pageRowsByType.get('cites') : undefined;
  if (citesRows) {
    const outgoingReferences = perType.find(({ type }) => type === 'cites')?.outgoing;
    const versions = versionsFor('cites');
    followUps.push(
      (async () => {
        try {
          const citations = await readCitations(
            svc,
            versions?.length
              ? {
                  workUri,
                  outgoing: outgoingReferences,
                  citedTerm: VERSION_WORK,
                  versionValues: versionValues(versions),
                }
              : { workUri, outgoing: outgoingReferences, citedTerm: `<${workUri}>` },
            citesRows,
            ctx,
          );
          for (const [row, places] of citations) row.citations = places;
        } catch (error) {
          // Best effort, as the provisions follow-up is: the rows stay, and the notice says so.
          if (!isDegradableCellarError(error, ctx.signal)) throw error;
          ctx.log.warning('Citations follow-up failed; rows returned without them', {
            error: error.message,
          });
          citationsUnavailable = true;
        }
      })(),
    );
  }

  if (options.provisions) {
    for (const [type, rows] of pageRowsByType) {
      if (!RELATION_SPECS[type].annotated) continue;
      followUps.push(
        (async () => {
          let byWork: Map<string, string[]>;
          try {
            byWork = await readProvisions(svc, workUri, type, rows, ctx, versionsFor(type));
          } catch (error) {
            // Best effort: rows stay, without provisions, and the type is reported.
            // Cancellation and anything that is not a CELLAR failure still end the call.
            if (!isDegradableCellarError(error, ctx.signal)) throw error;
            ctx.log.warning('Provisions follow-up failed; rows returned without them', {
              relationType: type,
              error: error.message,
            });
            provisionsUnavailable.push(type);
            return;
          }
          for (const row of rows) {
            const provisions = byWork.get(row.relatedWorkUri);
            if (provisions) row.provisions = provisions;
          }
        })(),
      );
    }
  }

  const decisions = relations.filter((row) => row.relatedCelexNumber?.startsWith('8'));
  if (decisions.length) {
    followUps.push(
      (async () => {
        const national = await fetchNationalDecisions(
          svc,
          decisions.map((row) => ({
            work_uri: row.relatedWorkUri,
            celex_number: row.relatedCelexNumber,
          })),
          ctx,
        );
        if (national.notice) graphNotices.push(national.notice);
        for (const row of decisions) {
          const data = national.byWork.get(row.relatedWorkUri);
          if (!data) continue;
          if (!row.relatedTitle?.trim() && data.title) row.relatedTitle = data.title;
          if (data.countries) row.countries = data.countries;
          if (data.ecli) row.ecli = data.ecli;
        }
      })(),
    );
  }

  if (options.caseLaw) {
    // Sector-6 case-law enrichment (#220, #243): parse referring_court and
    // case_reference from related_title and read countries and procedure types in one
    // follow-up alongside provisions, leaving non-sector-6 rows and related_title untouched.
    const caseLawRows = relations.filter(
      (row) => row.relatedCelexNumber !== undefined && isCaseLawCelex(row.relatedCelexNumber),
    );
    for (const row of caseLawRows) {
      if (!row.relatedTitle) continue;
      const parsed = parseCaseLawTitle(row.relatedTitle, row.relatedDate);
      if (parsed.referringCourt) row.referringCourt = parsed.referringCourt;
      if (parsed.caseReference) row.caseReference = parsed.caseReference;
    }
    if (caseLawRows.length > 0) {
      followUps.push(
        (async () => {
          let byWork: Map<string, Pick<CaseLawFacts, (typeof RELATION_CASE_LAW_FACTS)[number]>>;
          try {
            byWork = await fetchCaseLawFacts(
              svc,
              caseLawRows.map((row) => row.relatedWorkUri),
              RELATION_CASE_LAW_FACTS,
              ctx,
            );
          } catch (error) {
            // Best effort: rows stay with parsed title fields, without countries or
            // procedure types. Caller abort, RequestCancelled, and non-CELLAR failures
            // still end the call.
            if (!isDegradableCellarError(error, ctx.signal)) throw error;
            ctx.log.warning('Case-law facts follow-up failed; rows returned without them', {
              facts: RELATION_CASE_LAW_FACTS,
              error: error.message,
            });
            caseLawFactsUnavailable = true;
            return;
          }
          for (const row of caseLawRows) {
            const facts = byWork.get(row.relatedWorkUri);
            if (facts?.countries) row.countries = facts.countries;
            if (facts?.procedure_types) row.procedureTypes = facts.procedure_types;
          }
        })(),
      );
    }
  }

  if (followUps.length > 0) await Promise.all(followUps);
  return {
    relations,
    hasMore,
    // In the order the types were asked for, not the order their queries failed.
    unreadTypes: types.filter((type) => unreadTypes.includes(type)),
    windowEnds,
    provisionsUnavailable,
    caseLawFactsUnavailable,
    citationsUnavailable,
    graphNotices,
  };
}

/** The types CELLAR did not return, and the call that reads them or carries its error. */
export function unreadTypesNotice(types: readonly RelationType[], readWith: string): string {
  const names = new Intl.ListFormat('en', { type: 'conjunction' }).format(types);
  const them = types.length === 1 ? 'it' : 'them';
  return `CELLAR did not return ${names}, so no rows of ${them} are listed here, whether or not CELLAR holds any. To read ${them} or see CELLAR's error, ${readWith}.`;
}

/** One member state's national implementing measures of an act. */
export interface MemberStateTransposition {
  /** Earliest recorded notification date among the measures (YYYY-MM-DD); absent when none has a real one. */
  firstNotification?: string;
  /** Latest recorded notification date among the measures (YYYY-MM-DD); absent when none has a real one. */
  lastNotification?: string;
  /** Newest document date among the measures (YYYY-MM-DD); absent when none has a real one. */
  latestDate?: string;
  /** Distinct measures whose CELEX carries this code after the act core. */
  measures: number;
  /** The three-letter code the measures' CELEX carries after the act core. */
  memberState: string;
}

/** An act's national transposition tallied per member state, or CELLAR's failure to give it. */
export type TranspositionSummary =
  | {
      /** Every code with at least one measure, sorted. */
      byMemberState: MemberStateTransposition[];
      status: 'summarized';
      /** The codes in scope with no measure, sorted. */
      withoutMeasures: string[];
    }
  | { status: 'unavailable' };

/** The 27 current member states: every code a sector-7 CELEX carries but the United Kingdom's. */
const CURRENT_MEMBER_STATES = MEMBER_STATE_CODES.filter((code) => code !== 'GBR');

/** Prefix of the IRI each member state's group is keyed on (see {@link summarizeTransposition}). */
const MEMBER_STATE_KEY = 'urn:member-state:';

/**
 * Tally the national implementing measures of the act `sourceCelex` names per member
 * state, in one grouped query over the same pushed CELEX pattern its
 * `national_transposition` rows page through, `memberStates` included: each state's
 * distinct measures and their newest document date, and the states in scope with
 * none — the `memberStates` filter, or else the 27 current member states.
 *
 * The group key is an IRI built from the code after the act core, never that code
 * as a computed string: CELLAR splits a computed-string GROUP BY key into several
 * groups by the length of the CELEX it came from (NIS2's CZE measures came back as
 * groups of 27 and 56, its HUN measures as 4 and 36). The date aggregates as
 * `MAX(STR(?date))`, as the paged query's does, so each state's `latestDate` is the
 * `relatedDate` of its first row. CELLAR's undated placeholder is its earliest date, so
 * the aggregate returns it only when no measure of the state has a real date, and it
 * is then dropped as on rows; the `measures` count includes every measure either way.
 *
 * Returns `undefined` without a query when the CELEX carries no act core, and
 * `undefined` when no member state in scope has a measure. A CELLAR failure returns
 * `unavailable`, for the caller to serve its page without the summary; cancellation
 * and anything that is not a CELLAR failure still end the call.
 */
export async function summarizeTransposition(
  svc: Pick<CellarSparqlService, 'query'>,
  workUri: string,
  sourceCelex: string | undefined,
  memberStates: readonly MemberStateCode[] | undefined,
  ctx: Context,
): Promise<TranspositionSummary | undefined> {
  const sourceActCore = sourceCelex ? celexActCore(sourceCelex) : undefined;
  if (!sourceActCore) return;
  const query = `SELECT ?memberState (COUNT(DISTINCT ?measure) AS ?measures) (MAX(STR(?date)) AS ?latestDate) (MIN(STR(?notificationDate)) AS ?firstNotification) (MAX(STR(?notificationDate)) AS ?lastNotification) WHERE {
  ?measure cdm:measure_national_implementing_implements_resource_legal <${workUri}> .
  ?measure cdm:resource_legal_id_celex ?celex .
  FILTER(REGEX(STR(?celex), "${nationalMeasureCelexPattern(sourceActCore, memberStates)}"))
  BIND(IRI(CONCAT("${MEMBER_STATE_KEY}", SUBSTR(STRAFTER(STR(?celex), "7${sourceActCore}"), 1, 3))) AS ?memberState)
  OPTIONAL { ?measure cdm:work_date_document ?date . }
  ${measureDateOptional('?measure', NOTIFICATION_DATE_PREDICATE, '?notificationDate')}
} GROUP BY ?memberState`;
  let bindings: SparqlBinding[];
  try {
    bindings = await svc.query(query, ctx);
  } catch (error) {
    if (!isDegradableCellarError(error, ctx.signal)) throw error;
    ctx.log.warning('Transposition summary failed; page returned without it', {
      error: error.message,
    });
    return { status: 'unavailable' };
  }
  const byMemberState: MemberStateTransposition[] = [];
  for (const binding of bindings) {
    const key = CellarSparqlService.bindingValue(binding, 'memberState');
    const measures = Number(CellarSparqlService.bindingValue(binding, 'measures'));
    if (!key?.startsWith(MEMBER_STATE_KEY) || !Number.isInteger(measures)) continue;
    const latestDate = cellarDate(
      CellarSparqlService.bindingValue(binding, 'latestDate')?.slice(0, 10),
    );
    const firstNotification = cellarDate(
      CellarSparqlService.bindingValue(binding, 'firstNotification')?.slice(0, 10),
    );
    const lastNotification = cellarDate(
      CellarSparqlService.bindingValue(binding, 'lastNotification')?.slice(0, 10),
    );
    byMemberState.push({
      memberState: key.slice(MEMBER_STATE_KEY.length),
      measures,
      ...(latestDate ? { latestDate } : {}),
      ...(firstNotification ? { firstNotification } : {}),
      ...(lastNotification ? { lastNotification } : {}),
    });
  }
  if (byMemberState.length === 0) return;
  byMemberState.sort((a, b) => a.memberState.localeCompare(b.memberState));
  const present = new Set(byMemberState.map((entry) => entry.memberState));
  return {
    status: 'summarized',
    byMemberState,
    withoutMeasures: (memberStates ?? CURRENT_MEMBER_STATES)
      .filter((code) => !present.has(code))
      .toSorted(),
  };
}

/**
 * The compacted, de-duplicated, sorted designators each page row of an annotated
 * type records, by related work URI: ungrouped queries keyed on the rows, split so
 * each request fits CELLAR's request limit and sent together
 * ({@link queryRequestChunks}). Only a URI the IRI guard accepts is keyed; CELLAR's
 * own work URIs always pass. With `versions`, the axioms are those of the edges
 * reaching any version, each designator read from the version its edge targets. Every
 * request settles before a failure among them is thrown.
 */
async function readProvisions(
  svc: Pick<CellarSparqlService, 'query'>,
  workUri: string,
  type: RelationType,
  rows: readonly WorkRelation[],
  ctx: Context,
  versions?: readonly TreatyVersion[],
): Promise<Map<string, string[]>> {
  const keys = [...new Set(rows.map((row) => row.relatedWorkUri))].filter(isSafeSparqlIri);
  if (keys.length === 0) return new Map();
  const { predicate, direction } = RELATION_SPECS[type];
  // Annotated types are one-directional by construction.
  const [source, target] = edgeEnds(
    versions ? VERSION_WORK : `<${workUri}>`,
    '?relatedWork',
    direction as 'outgoing' | 'incoming',
  );
  const versionBlock = versions ? `${versionValues(versions)} ` : '';
  const queryFor = (chunk: readonly string[]) =>
    `SELECT DISTINCT ?relatedWork ?location WHERE { ${iriValues('?relatedWork', chunk)} ${versionBlock}${type === 'lodged_case' ? `${ACTION_VALUES} ${source} ${predicate} ${target} . ` : ''}${locationAxiom('?axiom', source, predicate, target, '?location')} }`;
  const bindings = await queryRequestChunks(svc, keys, queryFor, ctx);
  const sets = new Map<string, Set<string>>();
  for (const binding of bindings) {
    const work = CellarSparqlService.bindingValue(binding, 'relatedWork');
    const location = CellarSparqlService.bindingValue(binding, 'location');
    if (!work || location === undefined) continue;
    const set = sets.get(work) ?? new Set<string>();
    set.add(compactProvision(location));
    sets.set(work, set);
  }
  return new Map([...sets].map(([work, set]) => [work, [...set].sort()]));
}
