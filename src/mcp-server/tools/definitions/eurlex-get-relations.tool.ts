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
import {
  MEMBER_STATE_CODES,
  PER_TYPE_LIMIT_CEILING,
  RELATION_TYPES,
  type RelationType,
  readsIncoming,
  resolvedVersions,
  SOURCE_CELEX_MAX_LENGTH,
  SOURCE_WORK_URI_MAX_LENGTH,
  summarizeTransposition,
  type TreatyArticleRoute,
  type TreatyVersion,
  toMemberStateCode,
  traverseRelations,
  treatyArticleRoute,
  treatyVersionCelex,
} from '@/services/cellar-sparql/relation-traversal.js';
import {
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
import { resolveCelexWorks } from '@/services/cellar-sparql/work-resolution.js';

/** The tool's domain output, before framework enrichment. */
const RelationsOutputSchema = z.object({
  celex_number: z
    .string()
    .optional()
    .describe(
      'CELEX number of the source work whose relations were traversed — the celex_number input, or the CELEX resolved from work_uri when the addressed work carries exactly one. Absent when the addressed work carries none, carries several, or, for a CELLAR work URI, every requested relation type is outgoing (amends, repeals, implicitly_repeals, legal_basis, interprets, adopts, declares_void, declares_invalid, confirms, corrects).',
    ),
  work_uri: z
    .string()
    .describe(
      'CELLAR URI of the work actually traversed. A bare copy or its alias resolves to the work its CELEX identifies. If CELLAR cannot check a bare URI for copies, traversal uses the supplied URI and a notice reports the gap.',
    ),
  relations: z
    .array(
      z
        .object({
          relation_type: z
            .string()
            .describe(
              'Type of relation: cites, amends, amended_by, repeals, repealed_by, implicitly_repeals, implicitly_repealed_by, legal_basis, basis_for, interprets, interpreted_by, consolidated_version, national_transposition, adopts, adopted_by, declares_void, declared_void_by, declares_invalid, declared_invalid_by, confirms, confirmed_by, corrects, corrected_by.',
            ),
          direction: z
            .string()
            .describe(
              'Direction: "outgoing" (this work → related) or "incoming" (related → this work).',
            ),
          related_work_uri: z
            .string()
            .describe(
              'CELLAR URI of the related work; for a CELEX CELLAR holds under several works, the work it resolves to.',
            ),
          related_celex_number: z
            .string()
            .optional()
            .describe('CELEX number of the related work, if available.'),
          related_member_state: z
            .string()
            .optional()
            .describe(
              'ISO 3166-1 alpha-3 code of the member state whose national measure this is (e.g. "CZE"), read from the three letters after the directive number in related_celex_number. Present on national_transposition rows only. The codes are the 27 member states plus "GBR" (the United Kingdom).',
            ),
          related_date: z
            .string()
            .optional()
            .describe(
              `Document date of the related work (YYYY-MM-DD), the date rows are ordered by within each relation type and direction. On national_transposition rows this is the national measure's own document date (which can precede the directive for pre-existing national laws): usually its publication_date, but where CELLAR records no journal date it can be the notification_date. Absent when CELLAR records no real document date — none, or the ${UNDATED_PLACEHOLDER} it records for an undated work; such rows sort last.`,
            ),
          publication_date: z
            .string()
            .optional()
            .describe(
              `Date a national implementing measure was published in its national official journal (YYYY-MM-DD), matching eurlex_get_document's national_measure.publication_date. Present on national_transposition rows only, and absent when CELLAR records no real journal date (${UNDATED_PLACEHOLDERS.join(', ')} placeholders omitted).`,
            ),
          notification_date: z
            .string()
            .optional()
            .describe(
              `Lowest recorded notification date of a national implementing measure (YYYY-MM-DD), matching eurlex_get_document's national_measure.notification_date. Work-level rather than directive-scoped, and not proof of complete transposition. Present on national_transposition rows only, and absent when CELLAR records no real notification date (${UNDATED_PLACEHOLDERS.join(', ')} placeholders omitted).`,
            ),
          related_title: z
            .string()
            .optional()
            .describe(
              "The related work's English title, whole. Absent when the work has no English title — most national_transposition measures are titled only in their member state's language — with no other language substituted.",
            ),
          countries: z
            .array(z.string().describe('ISO 3166-1 alpha-3 country code, e.g. "POL".'))
            .optional()
            .describe(
              "Countries CELLAR records a sector-6 case-law related work as originating in, as ISO 3166-1 alpha-3 codes, sorted (matching eurlex_get_cases): the referring court's state on a preliminary reference, the defendant state on an action for failure to fulfil obligations, the applicant's state on a direct action. Present on sector-6 rows only; absent on other sectors, when CELLAR records none (provisional placeholder OP_DATPRO omitted), and when CELLAR did not return them, which the notice then says.",
            ),
          procedure_types: z
            .array(
              z
                .string()
                .describe('English procedure label, e.g. "Reference for a preliminary ruling".'),
            )
            .optional()
            .describe(
              'Procedure types CELLAR classifies a sector-6 case-law related work under, as English labels with the outcome where recorded ("Reference for a preliminary ruling", "Appeal - unfounded"), sorted (matching eurlex_get_cases, whose procedure_type and outcome filters match them). An appeal also lists the action appealed. Present on sector-6 rows only; absent on other sectors, when CELLAR records none, and when CELLAR did not return them, which the notice then says.',
            ),
          referring_court: z
            .string()
            .optional()
            .describe(
              'National court that referred a preliminary ruling, parsed from related_title (matching eurlex_get_cases, e.g. "Sąd Rejonowy Poznań - Stare Miasto w Poznaniu"). Present on sector-6 rows only; absent on direct actions, appeals, non-sector-6 rows, and rows without a referral segment in related_title.',
            ),
          case_reference: z
            .string()
            .optional()
            .describe(
              'Case reference parsed from related_title (matching eurlex_get_cases, e.g. "Case C-521/21."). Present on sector-6 rows only; absent on non-sector-6 rows and rows without a case-reference segment in related_title.',
            ),
          provisions: z
            .array(z.string())
            .optional()
            .describe(
              "The provisions CELLAR records this edge as targeting, distinct and sorted. They belong to the edge's object: this act on an incoming row (the articles a ruling interprets or annuls, the provisions an amending act changes) — on a treaty article, relative to that article, in the versions recorded_against names — the related work on an outgoing one. Read for amends, amended_by, repeals, repealed_by, implicitly_repeals, implicitly_repealed_by, interprets, interpreted_by, adopts, adopted_by, declares_void, declared_void_by, declares_invalid, declared_invalid_by, confirms, and confirmed_by; absent on other types and on an edge CELLAR records no provision for, which does not mean the edge reaches the whole act. Compact codes read A article, P paragraph, L point letter or subparagraph number, PT numbered point, T indent, and BIS/TER/QUATER… the Latin ordinal of a lettered article (A17P1LC is Article 17(1)(c), A28QUATER Article 28c). Authority codes precede numbers, each {CODE|URI} token written as its CODE: AR article, PA paragraph, PO or PTA point, AN annex, ALN unnumbered paragraph, TIRE indent, CHA chapter, TXT text (AR 43 PA 4 is Article 43(4)).",
            ),
          citations: z
            .array(
              z
                .object({
                  cited: z
                    .string()
                    .optional()
                    .describe(
                      'The provision or paragraph cited, in the compact codes of provisions plus C recital, N a paragraph of a ruling or an annex of an act, SNT sentence, CH chapter, and TIT title: A82P1 is Article 82(1), C146 recital 146, N57 paragraph 57 of a ruling. On a treaty article, relative to that article. Absent when CELLAR records only where the citation is made.',
                    ),
                  citing_paragraphs: z
                    .string()
                    .optional()
                    .describe(
                      'Where the citing work makes the citation, as CELLAR writes it: N and its paragraph numbers and ranges (N 14 - 16 18 is paragraphs 14 to 16 and 18), or P and the report pages of an older ruling (P 314). Absent when CELLAR records only what is cited.',
                    ),
                })
                .describe('One place the citing work cites the other.'),
            )
            .optional()
            .describe(
              'With include_citation_paragraphs true, every distinct place CELLAR records for this citation, sorted by cited. The cited work is this one on an incoming row and the related work on an outgoing one. Present on cites rows only; absent when CELLAR ties none to this citation, and when it did not return them, which the notice then says.',
            ),
          recorded_against: z
            .array(z.string())
            .optional()
            .describe(
              'On an incoming row of a TFEU, TEU, or Charter article or whole text: the CELEX of the versions this edge is recorded against, sorted (12008E102, 12016E102). CELLAR files each edge against one of the four versions — TFEU and TEU of 2008, 2010, 2012, and 2016; the Charter of 2007, 2010, 2012, and 2016 — and every incoming type but national_transposition reads all four as one, so a related work recorded against two versions is one row naming both. Absent on outgoing rows and on every other work.',
            ),
        })
        .describe('A single CDM relation between the source work and a related work.'),
    )
    .describe('Direct CDM relations for the requested work.'),
  total: z
    .number()
    .describe('Number of relations returned in this page (not a corpus-wide count).'),
  offset: z
    .number()
    .describe('Pagination offset applied to this response (per relation type and direction).'),
  has_more: z
    .boolean()
    .describe(
      'True when an additional valid row proves at least one requested relation type/direction has more rows. False on a retained page that ends at row 10,000, the last one CELLAR sorts; its notice names the types and directions that reached it.',
    ),
  next_offset: z
    .number()
    .optional()
    .describe(
      'Offset plus the limit served per relation type and direction (the applied value when limit_clamp is present). Present only when has_more is true; pass it as offset to continue.',
    ),
  requested_relation_types: z
    .array(z.string())
    .describe(
      'The relation types this request traversed — the explicit relation_types list, or all types when it was omitted. Diff against the types present in relations[], or read empty_relation_types, to confirm which requested types returned edges.',
    ),
  member_states: z
    .array(z.string())
    .optional()
    .describe(
      'The member states national_transposition rows were narrowed to, as ISO 3166-1 alpha-3 codes, normalized from member_states and de-duplicated. Absent when no member_states filter was given.',
    ),
  article: z
    .string()
    .optional()
    .describe(
      'The article interpreted_by rows, and incoming cites rows with include_citation_paragraphs true, were narrowed to, normalized from the article input: the number without a prefix or leading zeros, any letter in lower case (17, 28c). Absent when no article filter was given.',
    ),
  related_sectors: z
    .array(z.string())
    .optional()
    .describe(
      'The CELEX sectors related works were narrowed to, from related_sectors: upper case (C, E), de-duplicated, in the order given. Absent when no related_sectors filter was given.',
    ),
  transposition_summary: z
    .object({
      by_member_state: z
        .array(
          z
            .object({
              member_state: z
                .string()
                .describe(
                  'ISO 3166-1 alpha-3 code of the member state (GBR for the United Kingdom), as related_member_state reads it.',
                ),
              measures: z
                .number()
                .int()
                .describe(
                  'Distinct national_transposition measures of this member state — the rows member_states: [this code] pages through.',
                ),
              latest_date: z
                .string()
                .optional()
                .describe(
                  "Newest document date (YYYY-MM-DD) among this member state's measures: the related_date of its first row under member_states: [this code], so for a measure with no journal date it can be the notification date. Absent when none of them has a related_date.",
                ),
              first_notification: z
                .string()
                .optional()
                .describe(
                  `Earliest recorded notification date (YYYY-MM-DD) among this member state's measures (work-level, not directive-scoped). Absent when none of them has a real notification date (${UNDATED_PLACEHOLDERS.join(', ')} placeholders omitted).`,
                ),
              last_notification: z
                .string()
                .optional()
                .describe(
                  `Latest recorded notification date (YYYY-MM-DD) among this member state's measures (work-level, not directive-scoped). Absent when none of them has a real notification date (${UNDATED_PLACEHOLDERS.join(', ')} placeholders omitted).`,
                ),
            })
            .describe("One member state's national transposition measures."),
        )
        .describe(
          'Every member state in scope with at least one measure, sorted by code, the United Kingdom (GBR) included where CELLAR records its measures.',
        ),
      member_states_without_measures: z
        .array(z.string())
        .describe(
          'Member states in scope with no measure CELLAR records for this act, sorted: the member_states filter when given, else the 27 current member states. Empty when none is missing. A missing record is not proof that a state has not transposed the act — CELLAR lacks some notified measures — and the states in scope are listed whatever date each joined the EU.',
        ),
    })
    .optional()
    .describe(
      "Every national_transposition measure in scope tallied per member state, from one count over all of them rather than this page's rows, so limit does not bound it and total does not count it. Present on a first page (offset 0) that traverses national_transposition, with 7 among related_sectors when that filter is given, when at least one member state in scope has a measure; the scope is the member_states filter when given, else every member state. Absent on later pages, for a work_uri whose work carries several CELEX numbers (address it by celex_number), and when CELLAR did not return it, which the notice then says.",
    ),
  empty_relation_types: z
    .array(z.string())
    .describe(
      'Requested relation types that returned zero relations in THIS page. Page-scoped: a type can appear here because all its edges sit beyond the current offset/limit window, or because a filter matched none of them (member_states on national_transposition, article on interpreted_by or cites, related_sectors on any type), not only because the act genuinely has none of that relation — so absent-from-here does not prove absent-in-CELLAR. An empty page — a first page with no edges, or an exhausted later page — returns all requested types here.',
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
  truncated: z
    .boolean()
    .optional()
    .describe(
      'True when an additional valid row proves at least one relation type/direction has more related works — page with offset.',
    ),
  shown: z
    .number()
    .optional()
    .describe(
      'Number of relations returned in this page, summed across every relation type and direction — not the count for any single type or direction.',
    ),
  cap: z
    .number()
    .optional()
    .describe(
      'The per-direction cap. It bounds each relation type and each direction independently, so it is not an upper bound on shown: a page spanning several types and both directions can return more relations than this number.',
    ),
  notice: z
    .string()
    .optional()
    .describe(
      'Guidance for the next call: when CELLAR cannot check a work for copies, or when work_uri names a copy, an expression, manifestation, or item, or is an alias of a work or of one of those, the work traversed in its place — for a copy, the work its CELEX resolves to — (and any other work CELLAR records the alias for); on an empty first page, how to widen the traversal and, for a treaty article or text, the versions its incoming edges were read against; on a first page where member_states matched no national_transposition measures, the codes it named; on a first page with related_sectors, the sectors and the requested types that returned no related work in them; with article, that interpreted_by (and incoming cites, when it narrows them) leaves out works CELLAR records no provision for, or on a first page with none, the article it named — on a treaty text, the versions of the article it read, and on a treaty article naming another article, that the CELEX already names its own; on a page with more rows, the offset to continue from; on a page ending at row 10,000, the relation types and directions that reached it, each with a ready-to-run eurlex_query_sparql query listing its older works; the relation types whose provisions CELLAR did not return; that CELLAR did not return the countries and procedure_types of case-law rows, or the citations of cites rows; that include_citation_paragraphs was given without cites; and on a first page with national_transposition, that CELLAR did not return transposition_summary.',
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

/** The notice of a first page where `type` returned nothing under `article` on any other work. */
function articleNotice(type: ArticleNarrowedType, article: string, source: string): string {
  return type === 'interpreted_by'
    ? `No interpreted_by rulings with a recorded provision in Article ${article} were found for ${source}; rulings CELLAR records no provision for are left out. Name another article, or drop article to list every interpreting ruling.`
    : `No incoming cites rows with a recorded cited provision in Article ${article} were found for ${source}; works CELLAR records none for are left out. Name another article, or drop article to list every citing work.`;
}

export const eurlex_get_relations = tool('eurlex_get_relations', {
  title: 'Get CELLAR Relationship Graph',
  description:
    'Traverse the one-hop CDM relationship graph of an EU act: what it amends or is amended by, what it repeals or is repealed by (explicit and implicit), its consolidated versions, national transposition measures (on a first page also counted per member state, naming the member states with none), its legal basis and the works adopted under it, the proposal it adopts (or, for a proposal, the act that adopted it), the CJEU rulings interpreting it (or, for a ruling, the acts it interprets), the rulings that annulled it, declared it invalid, or dismissed an action against it (for a ruling, also those that set it aside or dismissed an appeal against it, and the works it annulled, set aside, declared invalid, or left standing), the corrigenda correcting it (or, for a corrigendum, the act it corrects), and works that cite it. Amendment, repeal, interpretation, adoption, annulment, invalidity, and confirmation rows carry the provisions CELLAR records each edge as targeting, sector-6 case-law rows carry their originating countries, procedure types, referring court, and case reference where recorded, include_citation_paragraphs adds to cites rows the provision or paragraph cited and the paragraphs citing it, article narrows interpreted_by (and, with that input, the works citing this act) to one article, and related_sectors keeps only the related works of the named CELEX sectors (3 legal acts, 5 preparatory acts, 6 case law, …). Returns direct relations only, paginated per relation type and direction. Requires a CELEX number or CELLAR work URI.',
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
        'Subset of relation types to return; omit for all twenty-three, equivalent to listing them explicitly. Types: cites, amends, amended_by, repeals, repealed_by, implicitly_repeals, implicitly_repealed_by, legal_basis (treaty/article this act rests on), basis_for (works naming this act among their legal bases — implementing and delegated acts, decisions, Parliament resolutions, drafts; the incoming side of legal_basis), interprets (for a ruling: the acts it interprets), interpreted_by (CJEU and General Court rulings interpreting this act; the incoming side of interprets), consolidated_version (consolidated texts of this act), national_transposition (member-state implementing measures), adopts (the works this act adopts — usually its Commission proposal, also an international agreement its concluding decision adopts or a joint-committee decision; tell them apart by CELEX), adopted_by (the act that adopted this work; the incoming side of adopts), declares_void (for a ruling: the acts it annuls and the rulings it sets aside), declared_void_by (the rulings annulling this act or setting this ruling aside; the incoming side of declares_void), declares_invalid (for a preliminary ruling: the acts it declares invalid), declared_invalid_by (the preliminary rulings declaring this act invalid; the incoming side of declares_invalid), confirms (for a ruling: the works it leaves standing by dismissing an action or appeal against them, as unfounded or inadmissible), confirmed_by (the rulings dismissing an action or appeal against this work; the incoming side of confirms), corrects (for a corrigendum: the act it corrects), corrected_by (the corrigenda correcting this act, for a judgment the orders rectifying it; the incoming side of corrects; eurlex_get_document lists the corrigenda of an act with their languages). Name only the types you need to reduce the response.',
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
        'Narrow interpreted_by to the rulings with a recorded provision in this article of the act and, with include_citation_paragraphs true, incoming cites rows to the works recorded as citing it: an article number with at most one letter (17, 6a), optionally prefixed "Article", "Art." or "Art", in any case. The article matches at any depth (17 matches provisions recorded in Article 17(1)(c)), leading zeros are ignored, and a letter also matches its Latin ordinal (28c matches Article 28 quater). Works CELLAR records no provision for are left out, most legislation citing the act among them. Paging, has_more, and next_offset then count matching works only; outgoing cites rows and other relation types are unaffected. On a TFEU, TEU, or Charter whole text (12016E/TXT), both instead list the works on that article in all four versions (12008E102 … 12016E102), every one of them, since CELLAR records no provision on a whole text; on a treaty article (12016E102), naming that article lists its works unfiltered and any other article lists none. With an explicit relation_types, include interpreted_by, or cites with include_citation_paragraphs true. A blank value is the same as omitting it.',
      ),
    include_citation_paragraphs: z
      .boolean()
      .default(false)
      .describe(
        'Add citations to cites rows: which provision or paragraph each citation names and which paragraphs of the citing work make it (default false). One ruling can cite an act in dozens of places, so rows grow. Lets article narrow incoming cites rows. With an explicit relation_types, include cites.',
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
        'Maximum related works per relation type and direction, served up to 100 per call (default 10); a larger value (up to 10,000) is served at 100 and reported in limit_clamp. It bounds each type and direction independently, so one call over every type can return up to twenty-four times this many rows. Incoming edges are newest-first. Continue at next_offset for older works; narrow relation_types or lower limit for a smaller response.',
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
      when: 'offset is 10,000 or more, past the last row CELLAR sorts for one relation type and direction.',
      recovery:
        'Page from an offset below 10,000; the page that reaches row 10,000 gives, for each relation type and direction it ends, a ready-to-run eurlex_query_sparql query listing the older related works.',
    },
    {
      reason: 'invalid_identifier_args',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Neither celex_number nor work_uri was provided, or both were.',
      recovery: 'Provide exactly one of celex_number or work_uri.',
    },
    {
      reason: 'member_states_not_applicable',
      code: JsonRpcErrorCode.ValidationError,
      when: 'member_states was given with a relation_types list that does not include national_transposition, the only type it filters, or with a related_sectors list that does not include 7, the sector of every national transposition measure.',
      recovery:
        'Add national_transposition to relation_types or omit relation_types to traverse every type, include 7 in related_sectors when you give it, or drop member_states.',
    },
    {
      reason: 'article_not_applicable',
      code: JsonRpcErrorCode.ValidationError,
      when: 'article was given where it narrows nothing: relation_types leaves out interpreted_by, or related_sectors leaves out 6, the sector of every interpreting ruling, and cites is not traversed with include_citation_paragraphs true.',
      recovery:
        'Add interpreted_by to relation_types or omit relation_types to traverse every type, and include 6 in related_sectors when you give it; or traverse cites with include_citation_paragraphs true to narrow the works citing the act; or drop article.',
    },
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The CELEX number, given directly or as a resource/celex/ work URI, is not found in CELLAR — resolve the identifier with eurlex_lookup_celex first. A celex_number one numbering convention away from a CELEX CELLAR holds — a consolidated CELEX with no date or a date no version carries, a (nn) suffix missing or extra, a number not zero-padded to four digits, or to three for a Lisbon treaty article — fails with each held CELEX named in the message and in data.held_celex.',
      recovery: 'Use eurlex_lookup_celex to confirm the CELEX number exists, then retry.',
    },
    {
      reason: 'sparql_error',
      code: JsonRpcErrorCode.ValidationError,
      when: 'CELLAR rejected a query this traversal sent. The same call fails the same way again.',
      recovery:
        'Name fewer types in relation_types to isolate the one CELLAR rejects, or list that relation with eurlex_query_sparql.',
      thrownBy: 'service',
    },
    {
      reason: 'sparql_timeout',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: "A query this traversal sent ran past the time budget its queries share (retryable: CELLAR's response time varies, so a later call can finish), or CELLAR refused it as too costly to run (not retryable: the same query is refused again). Neither is retried within the call, apart from one re-send, inside the same budget, of a lookup CELLAR leaves unanswered for 20 s.",
      recovery:
        'Name only the relation types you need in relation_types, or lower limit, then call again; every type on a heavily linked act is the heaviest call.',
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
    if (article && !narrowsRulings && !narrowsCites) {
      const why =
        requestedTypes.includes('interpreted_by') && relatedSectors
          ? `whose rulings are sector 6, which related_sectors (${relatedSectors.join(', ')}) does not include`
          : `which relation_types (${requestedTypes.join(', ')}) does not include`;
      throw ctx.fail(
        'article_not_applicable',
        `article narrows interpreted_by, ${why}.${traversesCites ? ' It narrows cites, on its incoming rows, only with include_citation_paragraphs true.' : ''}`,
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
    /** Works of the versions a treaty source reads (#199), by CELEX. */
    let works = new Map<string, string>();
    let scope: TreatyScope;
    /** A work alias, copy redirect, or incomplete identity check. */
    let aliasNotice: string | undefined;
    let copyCheckFailed = false;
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
      const toResolve = redirect ? [redirect, ...versionCelex] : versionCelex;
      const resolved =
        toResolve.length > 0
          ? await resolveCelexWorks(svc, toResolve, ctx)
          : new Map<string, string>();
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
        works = await resolveCelexWorks(svc, [celexNumber, ...scope.toResolve], ctx);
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
        // A celex_number one numbering convention away from a held CELEX names it (#196).
        const held: HeldCelex =
          celexInput && celexNumber.length <= SOURCE_CELEX_MAX_LENGTH
            ? await findHeldCelex(svc, celexNumber, ctx)
            : { kind: 'none' };
        const miss = celexMissError(
          `No CELLAR work found for CELEX: ${echoValue(celexNumber)}`,
          held,
        );
        throw ctx.fail('not_found', miss.message, miss.data, miss.options);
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
    const [
      {
        relations: workRelations,
        hasMore,
        windowEnds,
        provisionsUnavailable,
        caseLawFactsUnavailable,
        citationsUnavailable,
      },
      transposition,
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
      }),
      input.offset === 0 && traversesTransposition
        ? summarizeTransposition(svc, workUri, sourceCelexNumber, memberStates, ctx)
        : undefined,
    ]);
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
     * path the notice also routes a mistyped URI to a lookup. A page past the end
     * stays silent apart from the alias notice.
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
    const notices: string[] = aliasNotice ? [aliasNotice] : [];
    const presentTypes = new Set(workRelations.map((r) => r.relationType));
    const interpretingRulings = presentTypes.has('interpreted_by');
    if (articleFilter && interpretingRulings) {
      notices.push(
        `interpreted_by lists only the rulings with a recorded provision in Article ${articleLabel(articleFilter)}; rulings CELLAR records no provision for are left out.`,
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
            : unmatchedByArticle.map((type) => articleNotice(type, label, source))),
        );
      }
      const unmatchedTypes = relatedSectors
        ? requestedTypes.filter(
            (type) =>
              !presentTypes.has(type) &&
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
      } else if (workRelations.length === 0 && !copyCheckFailed) {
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
      if (workRelations.length === 0 && !celexNumber && !aliasNotice) {
        notices.push(
          'The work URI is not checked for existence; confirm it with eurlex_get_document (content_mode "metadata_only").',
        );
      }
      if (input.include_citation_paragraphs && !traversesCites) {
        notices.push(
          'include_citation_paragraphs adds citations to cites rows, which relation_types does not include.',
        );
      }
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
      ...(r.recordedAgainst ? { recorded_against: r.recordedAgainst } : {}),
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

    // #47: make requested-but-empty types explicit. A requested type with zero
    // edges is silently absent from the flat relations[] array, so a caller can't
    // tell "no such edges" from "dropped/paged out". Echo the full requested list
    // and the subset that returned nothing in this page (computed from the
    // post-filter relations — no extra queries).
    const emptyRelationTypes = requestedTypes.filter((t) => !presentTypes.has(t));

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
      if (item.procedure_types) {
        lines.push(`  - procedure types: ${item.procedure_types.map(md).join('; ')}`);
      }
      if (item.referring_court) lines.push(`  - referring court: ${md(item.referring_court)}`);
      if (item.case_reference) lines.push(`  - case reference: ${md(item.case_reference)}`);
      if (item.provisions) lines.push(`  - provisions: ${item.provisions.map(md).join(', ')}`);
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
