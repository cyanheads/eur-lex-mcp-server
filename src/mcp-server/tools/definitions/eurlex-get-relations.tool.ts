/**
 * @fileoverview eurlex_get_relations — Traverse the CELLAR CDM relationship graph for a work.
 * @module mcp-server/tools/definitions/eurlex-get-relations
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
import { renderNoticeBlockquote } from '@/mcp-server/tools/markdown-render.js';
import {
  ARTICLE_INPUT_PATTERN,
  type ArticleFilter,
  articleLabel,
  parseArticle,
} from '@/services/cellar-sparql/article-designator.js';
import {
  SOURCE_CELEX_MAX_LENGTH,
  SOURCE_WORK_URI_MAX_LENGTH,
} from '@/services/cellar-sparql/cellar-read.js';
import { getCellarSparqlService } from '@/services/cellar-sparql/cellar-sparql-service.js';
import {
  CELEX_PATTERN,
  celexOfAliasUri,
  isSafeSparqlIri,
  normalizeCelex,
  normalizeWorkUri,
} from '@/services/cellar-sparql/eli-resolution.js';
import {
  celexMissError,
  findHeldCelex,
  type HeldCelex,
} from '@/services/cellar-sparql/held-celex.js';
import { CELEX_SECTORS } from '@/services/cellar-sparql/keyword-match.js';
import { PROCEDURE_STATUS_VALUES } from '@/services/cellar-sparql/legislative-procedures.js';
import { CASE_ACTIONS } from '@/services/cellar-sparql/lodged-case.js';
import {
  type ConsolidationBaseCelexRead,
  countUnannotatedInterpretingRulings,
  findConsolidationBaseCelex,
  isConsolidatedCelex,
  MEMBER_STATE_CODES,
  PER_TYPE_LIMIT_CEILING,
  RELATION_TYPES,
  type RelationType,
  readsIncoming,
  relationFields,
  resolvedVersions,
  summarizeTransposition,
  type TreatyArticleRoute,
  type TreatyVersion,
  toMemberStateCode,
  traverseRelations,
  treatyArticleRoute,
  treatyVersionCelex,
  unreadTypesNotice,
} from '@/services/cellar-sparql/relation-traversal.js';
import {
  emptyOffsetNotice,
  isPastSortWindow,
  UNDATED_PLACEHOLDER,
  UNDATED_PLACEHOLDERS,
} from '@/services/cellar-sparql/sort-window.js';
import {
  describeOwner,
  isCellarWorkUri,
  otherOwnerNotice,
  resolveWorkOwners,
  traversalSource,
  type WorkOwner,
} from '@/services/cellar-sparql/work-owner.js';
import {
  PARTIAL_METADATA_NOTICE,
  resolveCelexViaNotice,
  resolveCelexWorks,
  resolveRequestedCelex,
  verifyNoticeWork,
} from '@/services/cellar-sparql/work-resolution.js';
import { getEurLexContentService } from '@/services/eurlex-content/eurlex-content-service.js';

/** The tool's domain output, before framework enrichment. */
const RelationsOutputSchema = z.object({
  celex_number: z
    .string()
    .optional()
    .describe(
      'Source work CELEX; absent if unrecorded, multi-CELEX, or outgoing-only work_uri traversal.',
    ),
  work_uri: z
    .string()
    .describe(
      'Traversed CELLAR work URI (copies/aliases resolve to canonical work; see notice if copy check failed).',
    ),
  relations: z
    .array(
      z
        .object({
          relation_type: z.string().describe('CDM relation type (one of relation_types).'),
          direction: z
            .string()
            .describe(
              '"outgoing" (source → related) or "incoming" (related → source, or shared membership for procedure_documents).',
            ),
          related_work_uri: z.string().describe('Canonical CELLAR URI of the related work.'),
          case_actions: z
            .array(z.enum(CASE_ACTIONS))
            .optional()
            .describe('Requests made in a lodged_case notice, not outcomes.'),
          rulings: z
            .array(z.string())
            .optional()
            .describe(
              'Judgment and order CELEX numbers for this notice or a joined case. Orders may be interim. Presence or absence does not establish final disposition.',
            ),
          procedures: z
            .array(
              z
                .object({
                  reference: z
                    .string()
                    .describe('Interinstitutional reference, e.g. 2021/0106(COD).'),
                  status: z
                    .enum(PROCEDURE_STATUS_VALUES)
                    .optional()
                    .describe('Dossier status when exactly one flag is true.'),
                })
                .describe('An amendment proposal procedure.'),
            )
            .optional()
            .describe('Referenced procedures of an amendment_proposed_by work, where recorded.'),
          adopted_by: z
            .array(z.string())
            .optional()
            .describe(
              'CELEX numbers of acts fully or partially adopting an amendment_proposed_by work, where recorded.',
            ),
          procedure_references: z
            .array(z.string())
            .optional()
            .describe(
              'Shared procedure references on procedure_documents rows, distinct and sorted.',
            ),
          resource_type: z
            .string()
            .optional()
            .describe('Resource type labels of a procedure document, if recorded.'),
          related_celex_number: z
            .string()
            .optional()
            .describe('Related work CELEX; absent if unrecorded.'),
          related_member_state: z
            .string()
            .optional()
            .describe('Member state alpha-3 code (27 EU + GBR); national_transposition only.'),
          related_date: z
            .string()
            .optional()
            .describe(
              `Related work document date (YYYY-MM-DD), sort key per type/direction; absent if unrecorded or ${UNDATED_PLACEHOLDER} (sorts last). On national_transposition, usually publication_date; with no journal date, can be notification_date.`,
            ),
          publication_date: z
            .string()
            .optional()
            .describe(
              `National official journal publication date (YYYY-MM-DD); national_transposition only, absent if unrecorded or placeholder (${UNDATED_PLACEHOLDERS.join(', ')}).`,
            ),
          notification_date: z
            .string()
            .optional()
            .describe(
              `Lowest work-level notification date (YYYY-MM-DD), not directive-scoped or proof of complete transposition; national_transposition only, absent if unrecorded or placeholder (${UNDATED_PLACEHOLDERS.join(', ')}).`,
            ),
          related_title: z
            .string()
            .optional()
            .describe(
              'English title, falling back to the recorded work title for national decisions. Absent if unrecorded.',
            ),
          ecli: z.string().optional().describe('National decision ECLI, where recorded.'),
          countries: z
            .array(z.string())
            .optional()
            .describe(
              'Originating alpha-3 country codes (case law in sectors 6 and 8); absent if none or lookup failed.',
            ),
          procedure_types: z
            .array(z.string())
            .optional()
            .describe(
              'Court procedure type labels with outcome (sector-6 case law only); absent if none or lookup failed.',
            ),
          referring_court: z
            .string()
            .optional()
            .describe('Referring national court from title (sector-6 only); absent if none.'),
          case_reference: z
            .string()
            .optional()
            .describe('Case reference from title (sector-6 only); absent if none.'),
          provisions: z
            .array(z.string())
            .optional()
            .describe(
              "Targeted provisions on the edge's object (this act on incoming, related on outgoing), distinct and sorted; absent if unrecorded (does not mean whole act). Compact codes: A article, P paragraph, L letter/subpara, PT point, T indent, BIS/TER/QUATER… ordinal (A17P1LC = Art. 17(1)(c)). Authority codes: AR article, PA para, PO/PTA point, AN annex, ALN unnumbered para, TIRE indent, CHA chapter, TXT text.",
            ),
          citations: z
            .array(
              z
                .object({
                  cited: z
                    .string()
                    .optional()
                    .describe(
                      'Cited provision/paragraph (provisions codes plus C recital, N ruling para/annex, SNT sentence, CH chapter, TIT title); absent if unrecorded.',
                    ),
                  citing_paragraphs: z
                    .string()
                    .optional()
                    .describe(
                      'Citing location (N paragraphs/ranges, P report pages); absent if unrecorded.',
                    ),
                })
                .describe('Citation location pair.'),
            )
            .optional()
            .describe(
              'Citation places when include_citation_paragraphs is true (cites rows only), sorted; absent if none or lookup failed.',
            ),
          recorded_against: z
            .array(z.string())
            .optional()
            .describe(
              'Treaty version CELEX(es) an incoming edge is recorded against (Lisbon treaties/Charter only); absent otherwise.',
            ),
        })
        .describe('Direct CDM relation.'),
    )
    .describe('Direct CDM relations for the source work.'),
  total: z.number().describe('Relations returned in this page.'),
  offset: z.number().describe('Applied pagination offset per type and direction.'),
  has_more: z
    .boolean()
    .describe(
      'True if any type/direction has more rows. False at the 10,000-row sort cap (see notice).',
    ),
  next_offset: z
    .number()
    .optional()
    .describe('Offset + applied limit; present when has_more is true.'),
  requested_relation_types: z
    .array(z.string())
    .describe(`Requested relation types (explicit list or all ${RELATION_TYPES.length}).`),
  member_states: z
    .array(z.string())
    .optional()
    .describe('Normalized alpha-3 member_states filter; absent if omitted.'),
  article: z
    .string()
    .optional()
    .describe('Normalized article filter (e.g. "17", "28c"); absent if omitted.'),
  related_sectors: z
    .array(z.string())
    .optional()
    .describe('Normalized related_sectors filter; absent if omitted.'),
  transposition_summary: z
    .object({
      by_member_state: z
        .array(
          z
            .object({
              member_state: z.string().describe('Member state alpha-3 code (incl. GBR).'),
              measures: z
                .number()
                .int()
                .describe('Distinct national_transposition measures for this state.'),
              latest_date: z
                .string()
                .optional()
                .describe(
                  'Newest related_date (YYYY-MM-DD) for this state; with no journal date, can be notification date. Absent if none.',
                ),
              first_notification: z
                .string()
                .optional()
                .describe('Earliest work-level notification date (YYYY-MM-DD); absent if none.'),
              last_notification: z
                .string()
                .optional()
                .describe('Latest work-level notification date (YYYY-MM-DD); absent if none.'),
            })
            .describe('Per-state transposition summary.'),
        )
        .describe('States in scope with >=1 measure, sorted (GBR included if recorded).'),
      member_states_without_measures: z
        .array(z.string())
        .describe(
          'States in scope with no recorded measure, sorted: member_states when given, else the 27 current member states. Empty if none; not proof of non-transposition, and the states in scope are listed whatever date each joined.',
        ),
    })
    .optional()
    .describe(
      'Corpus-wide per-state transposition tally on offset 0 when national_transposition is in scope and >=1 measure exists; absent otherwise or if lookup failed.',
    ),
  empty_relation_types: z
    .array(z.string())
    .describe(
      'Requested types CELLAR answered with 0 rows for this page (page- and filter-scoped; does not prove absence in CELLAR). A type it did not return is named in notice instead.',
    ),
});

type RelationsPage = z.infer<typeof RelationsOutputSchema>;

/**
 * The enrichment trailer lines of `content[]`. The notice quotes CELEX numbers, work
 * URIs, and SPARQL continuations, so it is escaped as text and each of its lines kept
 * in the blockquote.
 */
const relationTrailers = {
  limit_clamp: limitClampTrailer,
  truncated: { render: (value: boolean | undefined) => `**truncated:** ${value}` },
  shown: { render: (value: number | undefined) => `**shown:** ${value}` },
  cap: { render: (value: number | undefined) => `**cap:** ${value}` },
  notice: { render: (value: string | undefined) => renderNoticeBlockquote(value ?? '') },
};

const relationEnrichment = {
  truncated: z.boolean().optional().describe('True when any type/direction has more rows.'),
  shown: z.number().optional().describe('Total relations returned across all types/directions.'),
  cap: z
    .number()
    .optional()
    .describe('Per-type, per-direction limit (not an upper bound on shown).'),
  notice: z
    .string()
    .optional()
    .describe(
      'Optional runtime note on alias/copy resolution, empty results, filter caveats, sort-window continuations, relation types CELLAR did not return, or omitted enrichment data; absent otherwise.',
    ),
  limit_clamp: limitClampEnrichment,
};

const LIST_FORMAT = new Intl.ListFormat('en', { type: 'conjunction' });

/** CELEX numbers as a sentence lists them: `A, B, and C`. */
function celexList(celex: readonly string[]): string {
  return LIST_FORMAT.format(celex);
}

/** What a Lisbon treaty source reads beyond its own work (#199). */
interface TreatyScope {
  /** The route `article` takes on it; absent without article or off the treaty versions. */
  route?: TreatyArticleRoute;
  /** Every CELEX to resolve for it: its versions, then the article's on the text route. */
  toResolve: string[];
  /** Its versions, oldest first, when an incoming type is traversed; else empty. */
  versionCelex: string[];
}

function treatyScope(
  celex: string | undefined,
  article: ArticleFilter | undefined,
  traversesIncoming: boolean,
): TreatyScope {
  const versionCelex = (celex && traversesIncoming && treatyVersionCelex(celex)) || [];
  const route =
    celex && article && versionCelex.length > 0 ? treatyArticleRoute(celex, article) : undefined;
  return {
    versionCelex,
    ...(route ? { route } : {}),
    toResolve: [...versionCelex, ...(route?.kind === 'text' ? route.versionCelex : [])],
  };
}

/** The relation types article narrows, and how a notice names their rows and works. */
const ARTICLE_NAMES = {
  lodged_case: {
    row: 'lodged_case notice',
    onArticle: 'the cases brought about',
    onText: 'the cases brought about',
  },
  interpreted_by: {
    row: 'interpreted_by ruling',
    onArticle: 'the rulings on',
    onText: 'the rulings interpreting',
  },
  cites: {
    row: 'incoming cites row',
    onArticle: 'the works citing',
    onText: 'the works citing',
  },
} as const;
type ArticleNarrowedType = keyof typeof ARTICLE_NAMES;

/**
 * The notice of a first page where `types` returned nothing under `article` on a treaty
 * CELEX: on a text, the article's versions read, or that it names none; on an article,
 * that the CELEX already names its own.
 */
function treatyArticleNotice(
  celex: string,
  article: string,
  route: TreatyArticleRoute,
  read: readonly TreatyVersion[],
  types: readonly ArticleNarrowedType[],
): string {
  const text = `${celex.slice(0, 6)}/TXT`;
  const names = types.map((type) => ARTICLE_NAMES[type]);
  const row = names.map((name) => name.row).join(' or ');
  const rows = names.map((name) => `${name.row}s`).join(' or ');
  const onArticle = names.map((name) => name.onArticle).join(' and ');
  const onText = names.map((name) => name.onText).join(' and ');
  switch (route.kind) {
    case 'text':
      return read.length > 0
        ? `No ${rows} on Article ${article} of ${celex} were found in ${celexList(read.map((v) => v.celex))}. Name another article, or drop article to list ${onText} the text as a whole.`
        : `Article ${article} names no article of ${celex} in any of its versions, so no ${row} is recorded on it. Name an article of the text, or drop article to list ${onText} the text as a whole.`;
    case 'same':
      return `No ${rows} on ${celex} were found in ${celexList(read.map((v) => v.celex))}.`;
    case 'other':
      return `${celex} already names Article ${route.celexArticle}, so article ${article} lists no ${row}: article narrows a whole-text CELEX to one of its articles. Drop article to list ${onArticle} Article ${route.celexArticle}, or pass celex_number ${text} with article ${article}.`;
  }
}

/** Notice for an empty first page on a consolidated text (#277). */
function consolidatedBaseNotice(
  source: string,
  base: ConsolidationBaseCelexRead | undefined,
): string {
  if (base?.kind === 'found') {
    return `Work ${source} is a consolidated text; CELLAR records CDM relations on its base act ${base.baseCelex}, not on consolidated versions. Call eurlex_get_relations with celex_number ${base.baseCelex}.`;
  }
  if (base?.kind === 'unread') {
    return `Work ${source} is a consolidated text; CELLAR records CDM relations on the base act, not on consolidated versions, and CELLAR did not return its base-act CELEX. Call again to retry, or look up the base act with eurlex_get_document.`;
  }
  return `Work ${source} is a consolidated text; CELLAR records CDM relations on the base act, not on consolidated versions, and no base-act CELEX is recorded for this work.`;
}

/** Pluralized phrase naming how many unannotated interpreting rulings were left out (#281). */
function unannotatedRulingsClause(count: number): string {
  return count === 1
    ? '1 interpreting ruling CELLAR records no provision for was left out.'
    : `${count} interpreting rulings CELLAR records no provision for were left out.`;
}

/** Notice on a non-empty `interpreted_by` page narrowed by `article` (#168, #281). */
function interpretedByArticleNotice(
  article: string,
  unannotatedCount: number | undefined,
  narrowsCites: boolean,
): string {
  if (unannotatedCount === 0) {
    return `interpreted_by lists only the rulings with a recorded provision in Article ${article}; no interpreting ruling of this work was left out for lacking one.`;
  }
  if (unannotatedCount !== undefined && unannotatedCount > 0) {
    const citesHint = narrowsCites
      ? ''
      : `, or query relation_types ["cites"] with include_citation_paragraphs true and article "${article}" to find rulings that cite the article`;
    return `interpreted_by lists only the rulings with a recorded provision in Article ${article}; ${unannotatedRulingsClause(unannotatedCount)} To list them, drop article with relation_types ["interpreted_by"]${citesHint}.`;
  }
  return `interpreted_by lists only the rulings with a recorded provision in Article ${article}; rulings CELLAR records no provision for are left out.`;
}

/** The notice of a first page where `type` returned nothing under `article` on any other work. */
function articleNotice(
  type: ArticleNarrowedType,
  article: string,
  source: string,
  unannotatedCount?: number,
  narrowsCites = false,
): string {
  if (type === 'lodged_case')
    return `No lodged_case notices with a recorded provision in Article ${article} were found for ${source}. Drop article to include notices without provisions.`;
  if (type !== 'interpreted_by') {
    return `No incoming cites rows with a recorded cited provision in Article ${article} were found for ${source}; works CELLAR records none for are left out. Name another article, or drop article to list every citing work.`;
  }
  if (unannotatedCount === 0) {
    return `No interpreted_by rulings with a recorded provision in Article ${article} were found for ${source}; no interpreting ruling was left out for lacking a provision. Name another article, or drop article to list every interpreting ruling.`;
  }
  if (unannotatedCount !== undefined && unannotatedCount > 0) {
    if (narrowsCites) {
      return `No interpreted_by rulings with a recorded provision in Article ${article} were found for ${source}; ${unannotatedRulingsClause(unannotatedCount)} Name another article, or drop article with relation_types ["interpreted_by"] to list every interpreting ruling.`;
    }
    return `No interpreted_by rulings with a recorded provision in Article ${article} were found for ${source}; ${unannotatedRulingsClause(unannotatedCount)} Name another article, drop article with relation_types ["interpreted_by"] to list every interpreting ruling, or query relation_types ["cites"] with include_citation_paragraphs true and article "${article}" to find rulings that cite the article.`;
  }
  return `No interpreted_by rulings with a recorded provision in Article ${article} were found for ${source}; rulings CELLAR records no provision for are left out. Name another article, or drop article to list every interpreting ruling.`;
}

export const eurlex_get_relations = tool('eurlex_get_relations', {
  title: 'Get CELLAR Relationship Graph',
  description:
    'Traverse CDM links and shared procedures of an EU act: lodged cases and their rulings, proposed amendments, documents in the same procedure, what it amends or is amended by, what it repeals or is repealed by (explicit and implicit), its consolidated versions, national transposition measures (on a first page also counted per member state, naming the member states with none), its legal basis and the works adopted under it, the proposal it adopts (or, for a proposal, the act that adopted it), the CJEU rulings interpreting it (or, for a ruling, the acts it interprets), the rulings that annulled it, upheld its validity, declared it invalid, or dismissed an action against it (for a ruling, also those that set it aside or dismissed an appeal against it, and the works it annulled, set aside, upheld, declared invalid, or left standing), the corrigenda correcting it (or, for a corrigendum, the act it corrects), and works that cite it. Citations include national decisions linked by legal basis or European reference, without implying how a court ruled. Amendment, repeal, interpretation, adoption, annulment, validity, invalidity, and confirmation rows carry the provisions CELLAR records each edge as targeting, national decisions carry their work title when English is missing, countries and ECLI where recorded, sector-6 case-law rows carry their originating countries, procedure types, referring court, and case reference where recorded, include_citation_paragraphs adds to cites rows the provision or paragraph cited and the paragraphs citing it, article narrows lodged_case and interpreted_by (and, with that input, the works citing this act) to one article, and related_sectors keeps only the related works of the named CELEX sectors (3 legal acts, 5 preparatory acts, 6 case law, …). Returns direct relations only, one hop from the act; procedure_documents reaches the other documents of a procedure through that procedure. Results are paginated per relation type and direction. Requires a CELEX number or CELLAR work URI.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    celex_number: z
      .union([
        z.literal(''),
        z
          .string()
          .overwrite(normalizeCelex)
          .regex(
            CELEX_PATTERN,
            'celex_number must be a CELEX identifier — a sector character followed by the year, type letters, and number (e.g. 32016R0679). Resolve a citation to its CELEX with eurlex_lookup_celex first.',
          )
          .describe(
            'CELEX number of the work (e.g. 32016R0679). Surrounding whitespace is trimmed and the value is uppercased before validation.',
          ),
      ])
      .optional()
      .describe(
        'CELEX number of the work to traverse (e.g. 32016R0679). A TFEU, TEU, or Charter article (12016E102) or whole text (12016E/TXT) of any Lisbon version reads its incoming edges in all four versions. Provide exactly one of celex_number or work_uri.',
      ),
    work_uri: z
      .string()
      .overwrite(normalizeWorkUri)
      .refine((v) => !v || isSafeSparqlIri(v), {
        message:
          'work_uri must be an http URI with no whitespace, control characters, or any of < > " { } | ^ ` \\.',
      })
      .optional()
      .describe(
        'CELLAR work resource URI to traverse (e.g. http://publications.europa.eu/resource/cellar/3e485e15-11bd-11e6-ba9a-01aa75ed71a1). A bare copy is traversed as the work its single CELEX resolves to, with a notice naming both. An expression, manifestation, or item URI (…/cellar/{id}.0006, ….0006.03, ….0006.03/DOC_1) and an owl:sameAs alias CELLAR records for a work or for one of those (http://publications.europa.eu/resource/eli/reg/2006/1907/oj, …/resource/oj/JOL_2016_119_R_0001, …/resource/ecli/ECLI%3AEU%3AC%3A2015%3A650) are traversed as the work they name, with a notice — for a do_not_index copy or second work (aliased …_1, …_EXT), the work its CELEX resolves to. A …/resource/celex/{CELEX} alias is traversed as that CELEX, or, when no work carries that CELEX, as the work CELLAR records the alias for. When an incoming type is traversed, its CELEX identity is resolved for the national_transposition act match and the versions of a treaty article, both of which stand down when the work carries several CELEX numbers — address such a work by celex_number to name the act you mean. Provide exactly one of celex_number or work_uri.',
      ),
    relation_types: z
      .array(enumInput(RELATION_TYPES, z.enum([...RELATION_TYPES])))
      .optional()
      .describe(
        'Subset of relation types to return; omit for all twenty-nine. When omitted, the call can still return results if CELLAR fails to answer declares_valid, declared_valid_by, lodged_case, proposes_to_amend, amendment_proposed_by, or procedure_documents. The notice names each unanswered type and empty_relation_types excludes it. A type you list fails the call when CELLAR does not return it. Types: cites, amends, amended_by, repeals, repealed_by, implicitly_repeals, implicitly_repealed_by, legal_basis (treaty/article this act rests on), basis_for (works naming this act among their legal bases — implementing and delegated acts, decisions, Parliament resolutions, drafts; the incoming side of legal_basis), interprets (for a ruling: the acts it interprets), interpreted_by (CJEU and General Court rulings interpreting this act; the incoming side of interprets), consolidated_version (consolidated texts of this act), national_transposition (member-state implementing measures), adopts (the works this act adopts — usually its Commission proposal, also an international agreement its concluding decision adopts or a joint-committee decision; tell them apart by CELEX), adopted_by (the act that adopted this work; the incoming side of adopts), declares_void (for a ruling: the acts it annuls and the rulings it sets aside), declared_void_by (the rulings annulling this act or setting this ruling aside; the incoming side of declares_void), declares_invalid (for a preliminary ruling: the acts it declares invalid), declared_invalid_by (the preliminary rulings declaring this act invalid; the incoming side of declares_invalid), declares_valid (the acts a ruling upheld on the grounds examined), declared_valid_by (the rulings upholding this act, possibly only in part — see provisions). A validity finding does not preclude later invalidation. Other types: confirms (for a ruling: the works it leaves standing by dismissing an action or appeal against them, as unfounded or inadmissible), confirmed_by (the rulings dismissing an action or appeal against this work; the incoming side of confirms), corrects (for a corrigendum: the act it corrects), corrected_by (the corrigenda correcting this act, for a judgment the orders rectifying it; the incoming side of corrects; eurlex_get_document lists the corrigenda of an act with their languages). lodged_case lists notices of actions about the act and matching judgments or orders. proposes_to_amend lists targeted acts, amendment_proposed_by lists all works proposing amendments, and procedure_documents lists other described works sharing an interinstitutional procedure (incoming membership, not citation). Name only the types you need to reduce the response.',
      ),
    member_states: z
      .array(
        z
          .string()
          .refine((value) => toMemberStateCode(value) !== undefined, {
            message: `member_states takes member-state codes: ISO 3166-1 alpha-3 (${MEMBER_STATE_CODES.join(', ')}; GBR is the United Kingdom) or the two-letter codes (DE, FR; EL or GR for Greece, UK or GB for the United Kingdom), in any case.`,
          })
          .describe(
            'A member state as its ISO 3166-1 alpha-3 code (DEU, GRC, GBR for the United Kingdom) or two-letter code (DE; EL or GR for Greece; UK or GB), in any case.',
          ),
      )
      .optional()
      .describe(
        'Narrow national_transposition rows to the measures of these member states — the 27 member states plus the United Kingdom, by alpha-3 or two-letter code, in any case. Paging, has_more, and next_offset then count matching measures only; other relation types are unaffected. With an explicit relation_types, include national_transposition. An empty list is the same as omitting it.',
      ),
    article: z
      .string()
      .regex(
        ARTICLE_INPUT_PATTERN,
        'article takes an article number with at most one letter — 17, 6a, "Article 17", "Art. 17" — not a paragraph (17(1)), a range (17-18), or a Roman numeral (XVII).',
      )
      .optional()
      .describe(
        'Narrow lodged_case and interpreted_by to notices and rulings with a recorded provision in this article of the act and, with include_citation_paragraphs true, incoming cites rows to the works recorded as citing it: an article number with at most one letter (17, 6a), optionally prefixed "Article", "Art." or "Art", in any case. The article matches at any depth (17 matches provisions recorded in Article 17(1)(c)), leading zeros are ignored, and a letter also matches its Latin ordinal (28c matches Article 28 quater). Works CELLAR records no provision for are left out, most legislation citing the act among them. Paging, has_more, and next_offset then count matching works only; outgoing cites rows and other relation types are unaffected. On a TFEU, TEU, or Charter whole text (12016E/TXT), these instead list the works on that article in all four versions (12008E102 … 12016E102), every one of them, since CELLAR records no article on a whole text; on a treaty article (12016E102), naming that article lists its works unfiltered and any other article lists none. With an explicit relation_types, include lodged_case, interpreted_by, or cites with include_citation_paragraphs true. A blank value is the same as omitting it.',
      ),
    include_citation_paragraphs: z
      .boolean()
      .default(false)
      .describe(
        'Add citations to cites rows: which provision or paragraph each citation names and which paragraphs of the citing work make it (default false). National references can carry only the cited provision. Article ranges in those references match their explicit endpoints. One ruling can cite an act in dozens of places, so rows grow. Lets article narrow incoming cites rows. With an explicit relation_types, include cites.',
      ),
    related_sectors: z
      .array(
        enumInput(
          CELEX_SECTORS,
          z
            .enum(CELEX_SECTORS)
            .describe('A CELEX sector character: a digit 0–9, C, or E (c and e read as C and E).'),
        ),
      )
      .optional()
      .describe(
        'Keep only the related works whose CELEX opens with one of these sectors: 0 consolidated texts, 1 treaties, 2 international agreements, 3 legal acts, 4 complementary legislation, 5 preparatory acts, 6 case law, 7 national transposition, 8 national case law, 9 parliamentary questions, C OJ C documents, E EFTA documents. Applies to every requested relation type; related works with no CELEX are left out. Paging, has_more, and next_offset then count matching works only. national_transposition and transposition_summary need 7, member_states needs 7, and article needs 6 unless it narrows cites (every interpreting ruling is case law). An empty list is the same as omitting it.',
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'Pagination offset applied per relation type and direction — related works to skip (default 0). Continue at the returned next_offset, the offset plus the limit served; incoming edges are newest-first, so higher offsets reach older works. Must be below 10,000: CELLAR sorts at most 10,000 related works per type and direction, so pages stop at row 10,000.',
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(ROW_LIMIT_CEILING)
      .default(10)
      .describe(
        'Maximum related works per relation type and direction, served up to 100 per call (default 10); a larger value (up to 10,000) is served at 100 and reported in limit_clamp. It bounds each type and direction independently, so one call over every type can return up to thirty times this many rows. Incoming edges are newest-first. Continue at next_offset for older works; narrow relation_types or lower limit for a smaller response.',
      ),
  }),
  /*
   * The name callers guess for celex_number (#194); tools/list still advertises
   * celex_number alone. identifier and id stay rejected: either could name
   * celex_number or work_uri.
   */
  inputAliases: { celex: 'celex_number' },
  output: RelationsOutputSchema,

  enrichment: relationEnrichment,
  enrichmentTrailer: relationTrailers,

  errors: [
    {
      reason: 'offset_past_window',
      code: JsonRpcErrorCode.ValidationError,
      when: 'offset >= 10,000 (CELLAR sort ceiling).',
      recovery:
        'Page from an offset below 10,000; the page that reaches row 10,000 gives, for each relation type and direction it ends, a ready-to-run eurlex_query_sparql query listing the older related works.',
    },
    {
      reason: 'invalid_identifier_args',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Neither or both of celex_number and work_uri were provided.',
      recovery: 'Provide exactly one of celex_number or work_uri.',
    },
    {
      reason: 'member_states_not_applicable',
      code: JsonRpcErrorCode.ValidationError,
      when: 'member_states given without national_transposition in relation_types or 7 in related_sectors.',
      recovery:
        'Add national_transposition to relation_types or omit relation_types to traverse every type, include 7 in related_sectors when you give it, or drop member_states.',
    },
    {
      reason: 'article_not_applicable',
      code: JsonRpcErrorCode.ValidationError,
      when: 'article given without lodged_case or interpreted_by (and sector 6) or cites with include_citation_paragraphs.',
      recovery:
        'Add interpreted_by or lodged_case to relation_types or omit relation_types to traverse every type, and include 6 in related_sectors when you give it; or traverse cites with include_citation_paragraphs true to narrow the works citing the act; or drop article.',
    },
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'CELEX not found in CELLAR; near-miss conventions populate data.held_celex.',
      recovery: 'Use eurlex_lookup_celex to confirm the CELEX number exists, then retry.',
    },
    {
      reason: 'sparql_error',
      code: JsonRpcErrorCode.ValidationError,
      when: 'CELLAR rejected a traversal query.',
      recovery:
        'Name fewer types in relation_types to isolate the one CELLAR rejects, or list that relation with eurlex_query_sparql.',
      thrownBy: 'service',
    },
    {
      reason: 'sparql_timeout',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Query exceeded shared time budget (retryable) or CELLAR cost limit (not retryable).',
      recovery:
        'Name only the relation types you need in relation_types, or lower limit, then call again; every type on a heavily linked act is the heaviest call.',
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
  ],

  async handler(input, ctx): Promise<RelationsPage> {
    if (isPastSortWindow(input.offset)) {
      throw ctx.fail(
        'offset_past_window',
        `offset ${input.offset} is past row 10,000, the last row CELLAR sorts for one relation type and direction, so no page starts there.`,
      );
    }
    const svc = getCellarSparqlService();
    // A type named twice is traversed, and echoed, once.
    const requestedTypes: readonly RelationType[] = input.relation_types
      ? [...new Set(input.relation_types)]
      : RELATION_TYPES;

    // Normalize to the three-letter codes a sector-7 CELEX carries; the schema has
    // already rejected anything that names no member state. An empty list is absent.
    const memberStates = input.member_states?.length
      ? [...new Set(input.member_states.flatMap((value) => toMemberStateCode(value) ?? []))]
      : undefined;
    // The schema has read c and e as C and E; an empty list is absent.
    const relatedSectors = input.related_sectors?.length
      ? [...new Set(input.related_sectors)]
      : undefined;
    // A filter on a type the call does not traverse would read as applied. Every
    // national transposition measure is sector 7, and every interpreting ruling sector 6.
    if (memberStates && !requestedTypes.includes('national_transposition')) {
      throw ctx.fail(
        'member_states_not_applicable',
        `member_states narrows national_transposition, which relation_types (${requestedTypes.join(', ')}) does not include.`,
      );
    }
    if (memberStates && relatedSectors && !relatedSectors.includes('7')) {
      throw ctx.fail(
        'member_states_not_applicable',
        `member_states narrows national_transposition, whose measures are sector 7, which related_sectors (${relatedSectors.join(', ')}) does not include.`,
      );
    }
    // The schema admitted only an article number and letter; a blank value is absent.
    const article = input.article === undefined ? undefined : parseArticle(input.article);
    const traversesCites = requestedTypes.includes('cites');
    // CELLAR annotates citations made by works of several sectors, so article narrows
    // cites whatever related_sectors holds (#257).
    const narrowsCites = traversesCites && input.include_citation_paragraphs;
    const narrowsRulings =
      requestedTypes.includes('interpreted_by') &&
      (!relatedSectors || relatedSectors.includes('6'));
    const narrowsNotices =
      requestedTypes.includes('lodged_case') && (!relatedSectors || relatedSectors.includes('6'));
    if (article && !narrowsRulings && !narrowsCites && !narrowsNotices) {
      const why =
        requestedTypes.includes('interpreted_by') && relatedSectors
          ? `whose rulings are sector 6, which related_sectors (${relatedSectors.join(', ')}) does not include`
          : `which relation_types (${requestedTypes.join(', ')}) does not include`;
      throw ctx.fail(
        'article_not_applicable',
        `article narrows interpreted_by, ${why}. It also narrows lodged_case in sector 6.${traversesCites ? ' It narrows cites, on its incoming rows, only with include_citation_paragraphs true.' : ''}`,
      );
    }
    // national_transposition can return rows only with sector 7 in scope; its source
    // identity and per-member-state count serve nothing otherwise.
    const traversesTransposition =
      requestedTypes.includes('national_transposition') &&
      (!relatedSectors || relatedSectors.includes('7'));
    // Incoming edges of a Lisbon treaty article or text are read across its versions
    // (#199), which only the CELEX identity of the source names.
    const traversesIncoming = requestedTypes.some(readsIncoming);

    // Accept exactly one identifier. Treat empty/whitespace as absent so
    // form-based clients sending "" for an omitted field hit the friendly guard.
    // A `resource/celex/{CELEX}` alias work_uri is `owl:sameAs` its work, not a work
    // with edges of its own, so it is traversed as the CELEX it names (#147).
    const celexInput = input.celex_number?.trim();
    const workUriGiven = input.work_uri?.trim();
    const aliasCelex = workUriGiven && !celexInput ? celexOfAliasUri(workUriGiven) : undefined;
    let celexNumber = celexInput || aliasCelex;
    const workUriInput = aliasCelex ? undefined : workUriGiven;

    // Step 1: Determine the source work URI. A work_uri is the CELLAR work
    // resource directly — use it as-is, skipping the CELEX→work resolution that
    // would otherwise throw not_found before the URI could be used. A
    // celex_number is resolved to its work first.
    // No CELLAR work URI is longer than SOURCE_WORK_URI_MAX_LENGTH, so a longer one has
    // no edge to read and is traversed without a query: an empty page.
    const addressable = !workUriInput || workUriInput.length <= SOURCE_WORK_URI_MAX_LENGTH;
    let workUri: string;
    let sourceCelexNumber = celexNumber;
    /** CELEX read on a bare work_uri even when outgoing-only omits celex_number from output (#277). */
    let bareWorkCelex: string | undefined;
    /** True when traversalSource confirmed the bare work_uri already carries multiple CELEXes in SPARQL. */
    let bareWorkHasMultipleCelex = false;
    /** Works of the versions a treaty source reads (#199), by CELEX. */
    let works = new Map<string, string>();
    let scope: TreatyScope;
    /** A work alias, copy redirect, or incomplete identity check. */
    let aliasNotice: string | undefined;
    let copyCheckFailed = false;
    let identityNotice: string | undefined;
    /** Set when the CELEX resolved via identifiers notice onto a partial SPARQL replica (#296). */
    let partialMetadata = false;
    /**
     * The traversal of a work_uri the owning-work query resolved (#233): the work it
     * names, whose row carries its CELEX identity, so no source identity is read. A
     * `do_not_index` copy (aliased `…_1`) or second work (`…_EXT`) carries a CELEX
     * without that CELEX's own `resource/celex/` alias and holds few or none of its
     * edges, so the work that CELEX resolves to is traversed instead, as celex_number
     * would read it, in the request that resolves a treaty work's other versions.
     */
    const ownerTraversal = async (given: string, owner: WorkOwner, other?: WorkOwner) => {
      const ownerCelex = owner.celexCount === 1 ? owner.celex : undefined;
      const ownerScope = treatyScope(ownerCelex, article, traversesIncoming);
      const versionCelex = ownerCelex ? ownerScope.toResolve : [];
      const redirect = ownerCelex && !owner.holdsCelexAlias ? ownerCelex : undefined;
      const resolution = redirect
        ? await resolveRequestedCelex(svc, [redirect, ...versionCelex], ctx)
        : { works: await resolveCelexWorks(svc, versionCelex, ctx), notice: undefined };
      const resolved = resolution.works;
      identityNotice = resolution.notice;
      const target = redirect ? (resolved.get(redirect) ?? owner.work) : owner.work;
      if (ownerCelex && versionCelex.length > 0) resolved.set(ownerCelex, target);
      const traversed =
        target === owner.work
          ? `that work${ownerCelex ? `, CELEX ${ownerCelex}` : ''}`
          : `the work CELEX ${ownerCelex} resolves to, ${target}`;
      return {
        workUri: target,
        sourceCelexNumber: ownerCelex,
        scope: ownerScope,
        works: resolved,
        // Quoted whole: an alias CELLAR records is within SOURCE_WORK_URI_MAX_LENGTH,
        // and its item-level forms run past the echo bound.
        notice: `work_uri ${given} names ${describeOwner(owner)}; traversed ${traversed}. Pass the work URI or celex_number to address it directly.${other ? ` ${otherOwnerNotice(other)}` : ''}`,
      };
    };
    if (workUriInput && !celexNumber) {
      /**
       * An `owl:sameAs` alias CELLAR records for a work or for one of its
       * expressions, manifestations, or items (`resource/eli/…/oj`,
       * `resource/oj/JOL_…`), and a CELLAR expression, manifestation, or item URI
       * (`….0006`, `….0006.03`, `….0006.03/DOC_1`), holds none of the work's edges,
       * so a work_uri that is not a bare CELLAR work URI is resolved to the work it
       * names first, in one request (#233). A URI no resource records is traversed as
       * given. Bare CELLAR works are checked for copies below.
       */
      const [owner, otherOwner] =
        addressable && !isCellarWorkUri(workUriInput)
          ? await resolveWorkOwners(svc, workUriInput, ctx)
          : [];
      if (owner) {
        ({
          workUri,
          sourceCelexNumber,
          scope,
          works,
          notice: aliasNotice,
        } = await ownerTraversal(workUriInput, owner, otherOwner));
      } else {
        workUri = workUriInput;
        if (addressable) {
          const source = await traversalSource(svc, workUriInput, traversesIncoming, ctx);
          bareWorkCelex = source.celex;
          identityNotice = source.notice;
          bareWorkHasMultipleCelex = source.kind === 'direct' && source.multipleCelex === true;
          // Bare outgoing-only requests check for copies without echoing a CELEX.
          if (traversesIncoming) sourceCelexNumber = source.celex;
          if (source.kind === 'redirect') {
            workUri = source.target;
            aliasNotice = `work_uri ${workUriInput} carries CELEX ${source.celex}. Traversed the work that CELEX resolves to, ${workUri}.`;
          } else if (source.kind === 'unverified') {
            copyCheckFailed = true;
            aliasNotice =
              'CELLAR could not verify whether this work is a copy. Traversed the supplied URI directly. Relations may be incomplete.';
          }
        }
        // A treaty work's other versions take one more round trip on this path.
        scope = treatyScope(sourceCelexNumber, article, traversesIncoming);
        if (scope.toResolve.length > 0 && sourceCelexNumber) {
          works = await resolveCelexWorks(svc, scope.toResolve, ctx);
          works.set(sourceCelexNumber, workUri);
        }
      }
    } else if (celexNumber && !workUriInput) {
      // A CELEX held by several works resolves to its canonical work (#97), so the
      // traversal never runs on a copy that lacks edges. A treaty article's versions
      // resolve in the same request (#199). No CELEX CELLAR holds is longer than
      // SOURCE_CELEX_MAX_LENGTH, so a longer one is a miss without a query.
      scope = treatyScope(celexNumber, article, traversesIncoming);
      if (celexNumber.length <= SOURCE_CELEX_MAX_LENGTH) {
        ({ works, notice: identityNotice } = await resolveRequestedCelex(
          svc,
          [celexNumber, ...scope.toResolve],
          ctx,
        ));
      }
      const resolved = works.get(celexNumber);
      /**
       * A `resource/celex/` alias whose CELEX no work carries — a `do_not_index` copy's
       * (`…_1`), a second work's (`…_EXT`), some summaries' (`…_SUM`, `…_INF`) — names
       * the work CELLAR records it for, looked up as an alias on this miss only (#233).
       * Each of those suffixes also ends CELEX numbers CELLAR holds, as national
       * measures' `…CZE_225030` does, so the resolution, not the suffix, tells them apart.
       */
      const [owner, otherOwner] =
        !resolved && aliasCelex && workUriGiven && workUriGiven.length <= SOURCE_WORK_URI_MAX_LENGTH
          ? await resolveWorkOwners(svc, workUriGiven, ctx)
          : [];
      if (resolved) {
        workUri = resolved;
      } else if (owner && workUriGiven) {
        celexNumber = undefined;
        ({
          workUri,
          sourceCelexNumber,
          scope,
          works,
          notice: aliasNotice,
        } = await ownerTraversal(workUriGiven, owner, otherOwner));
      } else {
        // #296 Step 1–2: before findHeldCelex, check CELLAR's identifiers notice on a
        // CELEX miss so a newly published partial act traverses its loaded edges.
        const fallback =
          celexNumber.length <= SOURCE_CELEX_MAX_LENGTH
            ? await resolveCelexViaNotice(svc, getEurLexContentService(), celexNumber, ctx)
            : ({ kind: 'not_found' } as const);
        if (fallback.kind === 'full' || fallback.kind === 'partial') {
          workUri = fallback.workUri;
          partialMetadata = fallback.kind === 'partial';
        } else {
          const resolverUnchecked = fallback.kind === 'unchecked' ? fallback.sentence : undefined;
          // A celex_number one numbering convention away from a held CELEX names it (#196).
          const held: HeldCelex =
            celexInput && celexNumber.length <= SOURCE_CELEX_MAX_LENGTH
              ? await findHeldCelex(svc, celexNumber, ctx)
              : { kind: 'none' };
          const miss = celexMissError(
            `No CELLAR work found for CELEX: ${echoValue(celexNumber)}`,
            held,
            resolverUnchecked,
          );
          throw ctx.fail('not_found', miss.message, miss.data, miss.options);
        }
      }
    } else {
      throw ctx.fail(
        'invalid_identifier_args',
        celexNumber
          ? 'Provide only one of celex_number or work_uri, not both.'
          : 'Provide either celex_number or work_uri.',
      );
    }

    // Step 2: Traverse the requested relation types. Each type is resolved
    // through its own query (with its own per-direction LIMIT + OFFSET), run
    // concurrently, so a high-volume type (e.g. cites) can't starve the rarer
    // ones under a shared cap. The predicate + direction model lives in
    // relation-traversal.ts. Clamp the per-direction cap to the service ceiling
    // (MAX_SPARQL_RESULTS) up front so both sides of a symmetric query stay
    // capped consistently — the symmetric UNION has no outer LIMIT and the
    // internal query path passes its per-arm subselect LIMITs through unchanged.
    const perDirectionLimit = clampLimit(
      ctx,
      input.limit,
      Math.min(PER_TYPE_LIMIT_CEILING, svc.maxResults),
    );
    // Pass the source CELEX resolved from either identifier path so the
    // national_transposition act-core constraint operates before LIMIT/OFFSET and
    // continuation proof. A first page that traverses national_transposition also
    // tallies its measures per member state (#182), beside the page queries rather
    // than after them; later pages would repeat the same tally.
    /*
     * A Lisbon treaty source reads every version's incoming edges (#199). On a treaty
     * text, article reads that article's versions instead of filtering provisions,
     * which a whole text's edges never record; on a treaty article, naming it needs no
     * filter and naming another reads nothing.
     */
    const versions =
      scope.versionCelex.length > 0 ? resolvedVersions(scope.versionCelex, works) : undefined;
    const { route } = scope;
    const articleVersions =
      route?.kind === 'text' ? resolvedVersions(route.versionCelex, works) : undefined;
    const articleFilter = route ? undefined : article;
    const knownCelex = celexNumber ?? sourceCelexNumber ?? bareWorkCelex;
    const isConsolidated = knownCelex !== undefined && isConsolidatedCelex(knownCelex);
    const [
      {
        relations: workRelations,
        hasMore,
        windowEnds,
        provisionsUnavailable,
        caseLawFactsUnavailable,
        citationsUnavailable,
        graphNotices,
        unreadTypes,
      },
      transposition,
      consolidationBase,
      unannotatedRulings,
      bareWorkPartial,
    ] = await Promise.all([
      traverseRelations(svc, workUri, addressable ? requestedTypes : [], ctx, {
        sourceCelex: sourceCelexNumber,
        perTypeLimit: perDirectionLimit,
        offset: input.offset,
        memberStates,
        article: articleFilter,
        relatedSectors,
        provisions: true,
        caseLaw: true,
        citations: input.include_citation_paragraphs,
        versions,
        articleVersions: route?.kind === 'other' ? [] : articleVersions,
        bestEffort: input.relation_types === undefined,
      }),
      input.offset === 0 && traversesTransposition
        ? summarizeTransposition(svc, workUri, sourceCelexNumber, memberStates, ctx)
        : undefined,
      input.offset === 0 && addressable && isConsolidated
        ? findConsolidationBaseCelex(svc, workUri, ctx)
        : undefined,
      input.offset === 0 && addressable && !isConsolidated && articleFilter && narrowsRulings
        ? countUnannotatedInterpretingRulings(svc, workUri, ctx)
        : undefined,
      // #296 bare work_uri fold-in: when traversalSource saw no CELEX on a bare CELLAR
      // work URI, check the identifiers notice beside traverseRelations so newly published
      // partial acts emit PARTIAL_METADATA_NOTICE (0 requests on full works with CELEXes).
      workUriInput &&
      !celexNumber &&
      addressable &&
      !bareWorkCelex &&
      !bareWorkHasMultipleCelex &&
      !copyCheckFailed &&
      !aliasNotice &&
      !isConsolidated &&
      isCellarWorkUri(workUri)
        ? (async (): Promise<boolean> => {
            const noticeResult = await getEurLexContentService().fetchIdentifiersNoticeByWorkUri(
              workUri,
              ctx,
            );
            if (noticeResult.kind !== 'found') return false;
            const lowestCelex = noticeResult.notice.celexNumbers.toSorted()[0];
            if (!lowestCelex) return false;
            try {
              const verified = await verifyNoticeWork(svc, workUri, lowestCelex, ctx);
              return verified.kind === 'partial';
            } catch (err) {
              if (ctx.signal.aborted) throw err;
              ctx.log.debug('Best-effort partial-replica check on bare work_uri failed', {
                workUri,
                error: err instanceof Error ? err.message : String(err),
              });
              return false;
            }
          })()
        : undefined,
    ]);
    if (bareWorkPartial) partialMetadata = true;
    ctx.log.info('Relation traversal', {
      celexNumber,
      workUri,
      memberStates,
      article,
      relatedSectors,
      resultCount: workRelations.length,
      offset: input.offset,
      hasMore,
    });

    /**
     * Zero edges is an answer, not a failure (#112): an empty first page returns the
     * same shape as a page past the end, with every requested type in
     * empty_relation_types, plus a notice on how to widen the traversal. A work_uri
     * the owning-work query resolved names the work traversed on every page; any
     * other work_uri is used as given and never checked for existence, so on that
     * path the notice also routes a mistyped URI to a lookup.
     *
     * A member_states filter that matched no measure on the first page gets its own
     * notice naming the codes, whatever the other types returned (#149): the generic
     * one would point at relation_types when the filter is what emptied the type.
     * The framework keeps one notice, so it joins the continuation guidance below.
     * An article filter does the same (#168) for each type it narrows, and on any page
     * with interpreted_by or incoming cites rows under it says that works CELLAR
     * records no provision for are left out (#257). A
     * related_sectors filter names the requested types that returned nothing under
     * it (#191), leaving out a type the member_states or article notice already names.
     * With every type traversed, the generic notice has no other type to point at.
     *
     * The limit is the only page boundary (#183): every row the traversal returns is
     * served whole, provisions included, so `has_more` is the traversal's sentinel
     * proof alone and `next_offset` the offset plus the served limit.
     */
    const notices: string[] = [
      ...(unreadTypes.length > 0
        ? [
            unreadTypesNotice(
              unreadTypes,
              `call again with relation_types ${JSON.stringify(unreadTypes)} and offset ${input.offset}`,
            ),
          ]
        : []),
      ...graphNotices,
      ...(identityNotice ? [identityNotice] : []),
      ...(partialMetadata ? [PARTIAL_METADATA_NOTICE] : []),
      ...(aliasNotice ? [aliasNotice] : []),
    ];
    const presentTypes = new Set(workRelations.map((r) => r.relationType));
    /** The types this page shows nothing for that CELLAR did answer. */
    const emptyRelationTypes = requestedTypes.filter(
      (type) => !presentTypes.has(type) && !unreadTypes.includes(type),
    );
    const interpretingRulings = presentTypes.has('interpreted_by');
    if (articleFilter && presentTypes.has('lodged_case'))
      notices.push(
        `lodged_case lists only notices with a recorded provision in Article ${articleLabel(articleFilter)}.`,
      );
    if (articleFilter && interpretingRulings) {
      notices.push(
        interpretedByArticleNotice(articleLabel(articleFilter), unannotatedRulings, narrowsCites),
      );
    }
    // cites runs both ways and article narrows its incoming rows alone (#257).
    const citingWorks = workRelations.some(
      (r) => r.relationType === 'cites' && r.direction === 'incoming',
    );
    if (articleFilter && narrowsCites && citingWorks) {
      notices.push(
        `Incoming cites rows list only the works with a recorded cited provision in Article ${articleLabel(articleFilter)}; works CELLAR records none for are left out.`,
      );
    }
    if (input.offset === 0) {
      const source = echoValue(celexNumber ?? workUri);
      if (isConsolidated && workRelations.length === 0 && !copyCheckFailed) {
        // Consolidated texts carry no exposed relations in CELLAR; point to the base act
        // instead of advising the caller to widen filters or relation_types (#277).
        notices.push(consolidatedBaseNotice(source, consolidationBase));
      } else {
        const filterNotices: string[] = [];
        const transpositionNotice = memberStates && !presentTypes.has('national_transposition');
        if (transpositionNotice) {
          filterNotices.push(
            `No national_transposition measures of ${memberStates.join(', ')} were found for ${source}. Name other member states in member_states, or drop it to list every member state's measures.`,
          );
        }
        /** The types article narrowed to nothing on this page. */
        const unmatchedByArticle: ArticleNarrowedType[] = article
          ? [
              ...(narrowsRulings && !interpretingRulings ? (['interpreted_by'] as const) : []),
              ...(narrowsNotices && emptyRelationTypes.includes('lodged_case')
                ? (['lodged_case'] as const)
                : []),
              ...(narrowsCites && !citingWorks ? (['cites'] as const) : []),
            ]
          : [];
        if (article && unmatchedByArticle.length > 0) {
          const label = articleLabel(article);
          filterNotices.push(
            ...(route
              ? [
                  treatyArticleNotice(
                    celexNumber ?? sourceCelexNumber ?? source,
                    label,
                    route,
                    articleVersions ?? versions ?? [],
                    unmatchedByArticle,
                  ),
                ]
              : unmatchedByArticle.map((type) =>
                  articleNotice(type, label, source, unannotatedRulings, narrowsCites),
                )),
          );
        }
        const unmatchedTypes = relatedSectors
          ? emptyRelationTypes.filter(
              (type) =>
                !(type === 'national_transposition' && transpositionNotice) &&
                !unmatchedByArticle.some((narrowed) => narrowed === type),
            )
          : [];
        if (relatedSectors && unmatchedTypes.length > 0) {
          filterNotices.push(
            `No related works in sector${relatedSectors.length > 1 ? 's' : ''} ${relatedSectors.join(', ')} were found for ${source} in ${unmatchedTypes.join(', ')}; related works with no CELEX are left out. Name other sectors in related_sectors, or drop it to list every related work.`,
          );
        }
        if (filterNotices.length > 0) {
          notices.push(...filterNotices);
        } else if (
          workRelations.length === 0 &&
          !copyCheckFailed &&
          !partialMetadata &&
          !identityNotice &&
          !graphNotices.length &&
          !unreadTypes.length
        ) {
          // A treaty source names the versions its incoming edges were read against (#199).
          const read = versions
            ? `; its incoming edges were read against ${celexList(versions.map((v) => v.celex))}`
            : '';
          notices.push(
            RELATION_TYPES.every((type) => requestedTypes.includes(type))
              ? `Work ${source} has no CDM relations of any type${read}.`
              : `Work ${source} has no CDM relations of the requested types${read}. Try other relation_types or omit the filter to fetch all available relation types.`,
          );
        }
      }
      if (
        workRelations.length === 0 &&
        !celexNumber &&
        !aliasNotice &&
        !isConsolidated &&
        !partialMetadata
      ) {
        notices.push(
          'The work URI is not checked for existence; confirm it with eurlex_get_document (content_mode "metadata_only").',
        );
      }
      if (input.include_citation_paragraphs && !traversesCites) {
        notices.push(
          'include_citation_paragraphs adds citations to cites rows, which relation_types does not include.',
        );
      }
    } else if (workRelations.length === 0) {
      notices.push(emptyOffsetNotice(input.offset));
    }
    // A direction that filled what CELLAR's sort window allows may continue past row
    // 10,000, where no offset reaches (#154); this tool has no date filter, so the
    // route is a raw query per direction, bounded by the last date its page reached.
    if (windowEnds.length > 0) {
      const reached = windowEnds
        .map(
          (end) =>
            `${end.relationType} (${end.direction})${end.lastDate ? `, last related_date ${end.lastDate}` : ', ending among works with no date'}`,
        )
        .join('; ');
      const continuations = windowEnds
        .map((end) => `${end.relationType} (${end.direction}): ${end.continuationQuery}`)
        .join('; ');
      notices.push(
        `This page reaches row 10,000, the last row CELLAR sorts for one relation type and direction, in ${reached}. No later page can be read there, and more related works may exist. To list them, run the query for each with eurlex_query_sparql, paging it with OFFSET; its first rows repeat the end of this page, and a work with several dates or CELEX numbers appears once per value. ${continuations}`,
      );
    }
    if (provisionsUnavailable.length > 0) {
      notices.push(
        `CELLAR did not return the provisions of ${provisionsUnavailable.join(', ')}; those rows are listed without them. Call again to retry.`,
      );
    }
    if (caseLawFactsUnavailable) {
      notices.push(
        'CELLAR did not return the countries and procedure_types of case-law rows; those rows are listed without them. Call again to retry.',
      );
    }
    if (citationsUnavailable) {
      notices.push(
        'CELLAR did not return the citations of cites rows; those rows are listed without them. Call again to retry.',
      );
    }
    if (transposition?.status === 'unavailable') {
      notices.push(
        'CELLAR did not return the per-member-state count of national_transposition measures, so this page carries no transposition_summary. Call again to retry.',
      );
    }

    const relations = workRelations.map((r) => ({
      ...relationFields(r),
      ...(r.procedureTypes ? { procedure_types: r.procedureTypes } : {}),
      ...(r.referringCourt ? { referring_court: r.referringCourt } : {}),
      ...(r.caseReference ? { case_reference: r.caseReference } : {}),
      ...(r.provisions ? { provisions: r.provisions } : {}),
      ...(r.citations
        ? {
            citations: r.citations.map(({ cited, citing }) => ({
              ...(cited ? { cited } : {}),
              ...(citing ? { citing_paragraphs: citing } : {}),
            })),
          }
        : {}),
    }));

    const nextOffset = input.offset + perDirectionLimit;
    if (hasMore) {
      ctx.enrich({
        truncated: true,
        shown: relations.length,
        cap: perDirectionLimit,
        notice: [
          ...notices,
          `At least one relation type or direction has more related works; call again with offset=${nextOffset}.`,
        ].join(' '),
      });
    } else if (notices.length > 0) {
      ctx.enrich({ notice: notices.join(' ') });
    }

    // Bare work URIs echo a unique CELEX only for incoming traversals (#73).
    // An alias or a URI below a work also echoes it on outgoing pages (#233).
    const resolvedCelexNumber = celexNumber ?? sourceCelexNumber;

    return {
      ...(resolvedCelexNumber ? { celex_number: resolvedCelexNumber } : {}),
      work_uri: workUri,
      relations,
      total: relations.length,
      offset: input.offset,
      has_more: hasMore,
      ...(hasMore ? { next_offset: nextOffset } : {}),
      // #47: a type with no edges is silently absent from the flat relations[] array, so
      // the full requested list and the subset that returned nothing are both echoed.
      requested_relation_types: [...requestedTypes],
      ...(memberStates ? { member_states: memberStates } : {}),
      ...(article ? { article: articleLabel(article) } : {}),
      ...(relatedSectors ? { related_sectors: relatedSectors } : {}),
      ...(transposition?.status === 'summarized'
        ? {
            transposition_summary: {
              by_member_state: transposition.byMemberState.map((entry) => ({
                member_state: entry.memberState,
                measures: entry.measures,
                ...(entry.latestDate ? { latest_date: entry.latestDate } : {}),
                ...(entry.firstNotification ? { first_notification: entry.firstNotification } : {}),
                ...(entry.lastNotification ? { last_notification: entry.lastNotification } : {}),
              })),
              member_states_without_measures: transposition.withoutMeasures,
            },
          }
        : {}),
      empty_relation_types: emptyRelationTypes,
    };
  },

  format: formatRelationsPage,
});

/** Notification date range suffix for a transposition summary bullet, or empty when absent. */
function formatNotificationRange(
  first: string | undefined,
  last: string | undefined,
  md: (text: string) => string,
): string {
  if (first && last) {
    return first === last ? `, notified ${md(first)}` : `, notified ${md(first)} to ${md(last)}`;
  }
  if (first) return `, first notified ${md(first)}`;
  if (last) return `, last notified ${md(last)}`;
  return '';
}

/**
 * Render every retained row without shortening titles. Upstream values (CELEX
 * numbers, work URIs, dates, titles, provisions) and the caller's work_uri render
 * through `escapeMarkdownInline`, so a CommonMark parse reads each back as written.
 */
function formatRelationsPage(result: RelationsPage): { type: 'text'; text: string }[] {
  const md = escapeMarkdownInline;
  const lines: string[] = [
    `## Relations for ${md(result.celex_number ?? result.work_uri)} (${result.total} in this page, offset ${result.offset})\n`,
    `**Has more:** ${result.has_more}`,
  ];
  if (result.next_offset !== undefined) lines.push(`**Next offset:** ${result.next_offset}`);
  lines.push('');
  if (result.work_uri) lines.push(`**Work URI:** ${md(result.work_uri)}\n`);

  // #47: surface coverage so a non-structuredContent client sees the same
  // requested-vs-empty signal the structured output carries.
  lines.push(`**Requested types:** ${result.requested_relation_types.join(', ')}`);
  if (result.member_states) lines.push(`**Member states:** ${result.member_states.join(', ')}`);
  if (result.article) lines.push(`**Article:** ${result.article}`);
  if (result.related_sectors) {
    lines.push(`**Related sectors:** ${result.related_sectors.join(', ')}`);
  }
  lines.push(
    `**Empty types (this page):** ${
      result.empty_relation_types.length > 0 ? result.empty_relation_types.join(', ') : 'none'
    }\n`,
  );

  // #182: the per-member-state tally, before the rows of this page.
  if (result.transposition_summary) {
    const summary = result.transposition_summary;
    lines.push('### National transposition by member state');
    for (const entry of summary.by_member_state) {
      const latest = entry.latest_date ? `, latest ${md(entry.latest_date)}` : '';
      const notified = formatNotificationRange(
        entry.first_notification,
        entry.last_notification,
        md,
      );
      lines.push(
        `- ${entry.member_state}: ${entry.measures} ${entry.measures === 1 ? 'measure' : 'measures'}${latest}${notified}`,
      );
    }
    const without = summary.member_states_without_measures;
    // #189: under member_states the scope is the filtered states, not the 27.
    const label = result.member_states
      ? `**Member states without measures** among ${result.member_states.join(', ')} (none recorded in CELLAR, which is not proof of non-transposition)`
      : '**Member states without measures** (none recorded in CELLAR, which is not proof of non-transposition; the default 27 are listed whatever date each joined)';
    lines.push('', `${label}: ${without.length > 0 ? without.join(', ') : 'none'}\n`);
  }

  const grouped = new Map<string, typeof result.relations>();
  for (const r of result.relations) {
    const key = `${r.relation_type} (${r.direction})`;
    let bucket = grouped.get(key);
    if (!bucket) {
      bucket = [];
      grouped.set(key, bucket);
    }
    bucket.push(r);
  }

  for (const [group, items] of grouped) {
    lines.push(`### ${group}`);
    for (const item of items) {
      const label = item.related_celex_number
        ? `${md(item.related_celex_number)} (${md(item.related_work_uri)})`
        : md(item.related_work_uri);
      const memberState = item.related_member_state
        ? ` — member state ${item.related_member_state}`
        : '';
      const date = item.related_date ? ` · ${md(item.related_date)}` : '';
      const publication = item.publication_date ? ` · published ${md(item.publication_date)}` : '';
      const notification = item.notification_date
        ? ` · notified ${md(item.notification_date)}`
        : '';
      const title = item.related_title ? ` · ${md(item.related_title)}` : '';
      lines.push(`- ${label}${memberState}${date}${publication}${notification}${title}`);
      if (item.countries) lines.push(`  - countries: ${item.countries.map(md).join(', ')}`);
      if (item.ecli) lines.push(`  - ECLI: ${md(item.ecli)}`);
      if (item.procedure_types) {
        lines.push(`  - procedure types: ${item.procedure_types.map(md).join('; ')}`);
      }
      if (item.referring_court) lines.push(`  - referring court: ${md(item.referring_court)}`);
      if (item.case_reference) lines.push(`  - case reference: ${md(item.case_reference)}`);
      if (item.provisions) lines.push(`  - provisions: ${item.provisions.map(md).join(', ')}`);
      if (item.case_actions)
        lines.push(`  - case actions: ${item.case_actions.map(md).join(', ')}`);
      if (item.rulings) lines.push(`  - rulings: ${item.rulings.map(md).join(', ')}`);
      if (item.adopted_by) lines.push(`  - adopted by: ${item.adopted_by.map(md).join(', ')}`);
      if (item.procedures)
        lines.push(
          `  - procedures: ${item.procedures.map((p) => (p.status ? `${md(p.reference)} (${md(p.status)})` : md(p.reference))).join(', ')}`,
        );
      if (item.resource_type) lines.push(`  - resource type: ${md(item.resource_type)}`);
      if (item.procedure_references)
        lines.push(`  - procedure references: ${item.procedure_references.map(md).join(', ')}`);
      if (item.citations) {
        const places = item.citations.map(({ cited, citing_paragraphs: citing }) =>
          [...(cited ? [md(cited)] : []), ...(citing ? [`cited at ${md(citing)}`] : [])].join(' '),
        );
        lines.push(`  - citations: ${places.join('; ')}`);
      }
      if (item.recorded_against) {
        lines.push(`  - recorded against: ${item.recorded_against.map(md).join(', ')}`);
      }
    }
    lines.push('');
  }
  return [{ type: 'text', text: lines.join('\n') }];
}
