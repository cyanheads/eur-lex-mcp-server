/**
 * @fileoverview eurlex_get_cases — Search CJEU and General Court case law.
 * @module mcp-server/tools/definitions/eurlex-get-cases
 */

import { type Context, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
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
import { CASE_LAW_FACTS, fetchCaseLawFacts } from '@/services/cellar-sparql/case-law-facts.js';
import {
  CASE_LAW_SUBJECT_MATTER_SCHEME,
  COUNTRY_AUTHORITY_URI,
  DERIVATIVE_RESOURCE_TYPES,
  ENG_LANGUAGE_URI,
  isProvisionalData,
  labelHoldsEveryWord,
  PROCEDURE_AUTHORITY_URI,
  PROCEDURE_OUTCOME_CODES,
  PROCEDURE_OUTCOME_SEPARATOR,
  PROCEDURE_OUTCOMES,
  PROCEDURE_TYPE_ROOTS,
  PROCEDURE_TYPES,
  type ProcedureOutcome,
  type ProcedureType,
  parseCaseLawTitle,
  resolveResourceTypeLabels,
  subjectWords,
} from '@/services/cellar-sparql/cdm-labels.js';
import {
  CellarSparqlService,
  getCellarSparqlService,
} from '@/services/cellar-sparql/cellar-sparql-service.js';
import {
  type CaseCourtLetter,
  escapeSparqlLiteral,
  isValidCalendarDate,
  type ParsedCaseNumber,
  parseCaseNumber,
} from '@/services/cellar-sparql/eli-resolution.js';
import {
  celexFragmentRoute,
  celexPrefixMatch,
  celexPrefixTerms,
  isUnaccentedText,
  keywordMatchPattern,
  keywordTitlePhrase,
} from '@/services/cellar-sparql/keyword-match.js';
import {
  MEMBER_STATE_CODES,
  toMemberStateCode,
} from '@/services/cellar-sparql/relation-traversal.js';
import {
  cellarDate,
  dateRangeFilters,
  isPastSortWindow,
  readWindowedPage,
  UNDATED_PLACEHOLDER,
  windowEndRoute,
  windowedLimit,
} from '@/services/cellar-sparql/sort-window.js';
import type { SparqlBinding } from '@/services/cellar-sparql/types.js';
import {
  columnValues,
  type PerWorkColumns,
  resolveCelexWorkRows,
} from '@/services/cellar-sparql/work-resolution.js';

/** Cases served per call; a larger `limit` is clamped to it. */
const MAX_PAGE_SIZE = 100;

/**
 * Case type → exact CDM resource-type authority family. A case_type filter tests the
 * work's resource-type, NOT a CELEX substring: abstract (`_RES` → ABSTRACT_JUR)
 * and summary (`_SUM` → SUM_JUR) sibling works carry the same CELEX type letters
 * as their parent judgment/order (they still CONTAIN "CJ"/"CO"), only under a
 * distinct CELEX, so a substring test admitted them as separate rows. Requiring
 * the resource-type excludes those derivative works (issue #38). CELLAR types
 * CJEU/GC judgments as JUDG, orders as ORDER, and AG opinions (CELEX "CC") as
 * OPIN_AG; AG Views (CELEX "CP") use VIEW_AG and belong to the same filter.
 */
const CASE_TYPES = ['judgment', 'order', 'ag_opinion'] as const;
const CASE_TYPE_RESOURCE_TYPES = {
  judgment: ['JUDG'],
  order: ['ORDER'],
  ag_opinion: ['OPIN_AG', 'VIEW_AG'],
} as const satisfies Record<(typeof CASE_TYPES)[number], readonly string[]>;

/**
 * What a row reads from the work its CELEX resolves to, in the page's resolution
 * follow-up (#146): its resource types, ECLI, and English titles. Titles live on
 * expressions, not works: ?expr cdm:expression_belongs_to_work ?work (inverse of
 * cdm:work_has_expression), in English, carrying cdm:expression_title.
 */
const CASE_WORK_COLUMNS: PerWorkColumns = {
  variables: ['?type', '?ecli', '?title'],
  patterns: [
    'OPTIONAL { ?work cdm:work_has_resource-type ?type . }',
    'OPTIONAL { ?work cdm:case-law_ecli ?ecli . }',
    `OPTIONAL {
    ?expr cdm:expression_belongs_to_work ?work .
    ?expr cdm:expression_uses_language <${ENG_LANGUAGE_URI}> .
    ?expr cdm:expression_title ?title .
  }`,
  ],
};

/**
 * CELEX type letters of sector-6 case law. A case-law CELEX reads
 * `6{year}{court}{document}{number}` — e.g. 62023CO0097(01) is year 2023, court `C`,
 * document `O` (order), number 0097 — so position 6 names the court and position 7
 * the kind of record.
 *
 * The court filter keys on the court letter alone, so every record a court filed is
 * reachable whatever its document letter (issue #91). A case number keys on the court
 * letter plus the document letters that court files under a case number (issue #81),
 * from a survey of every sector-6 CELEX: the primary records, and the notices that
 * only include_derivative admits. Numbered Opinions and Rulings of the Court of
 * Justice (`CV`, `CU`, `CG`, `CX`) are left out: they are cited as "Opinion 2/13",
 * not by case number, and their CELEX collides with the `C-n/yy` case of the same
 * number and year.
 */
const COURT_CELEX_LETTER = { CJEU: 'C', GC: 'T' } as const;
const COURTS = ['CJEU', 'GC'] as const satisfies readonly (keyof typeof COURT_CELEX_LETTER)[];
const CASE_NUMBER_DOCUMENT_LETTERS = {
  C: { primary: 'JOCPSTD', notices: 'ABN' },
  T: { primary: 'JOCT', notices: 'ABN' },
  F: { primary: 'JO', notices: 'ABN' },
} as const satisfies Record<CaseCourtLetter, { primary: string; notices: string }>;

/**
 * A value made only of characters a CELEX can hold. Every sector-6 CELEX is made of
 * these characters alone, so any value a CELEX substring match can reach is one of
 * these strings; a value that parses as no case number and contains anything else
 * can never match and is rejected instead of answered with an empty search.
 */
const CELEX_CHARACTERS = /^[0-9A-Za-z()_]+$/;

/**
 * Openings a CELEX-character case_number can hold at one position of a sector-6
 * CELEX only: the sector and year (`62014CJ…`, position 1), the year and both
 * letters (`2013CJ…`, position 2), or both letters and the number (`CJ0131`,
 * position 6). A live check of every sector-6 CELEX (2026-09-25) found them all
 * shaped `6{year}{court}{document}{number}` with a year from 1951, followed by
 * `(nn)`, `R(nn)`, or an `_` suffix, and none of these openings anywhere else. So
 * the prefix terms that complete such a value to a CELEX start reach every CELEX
 * holding it (#134). Any other opening (`12CJ0131`, `J0131`, `C0097`, which is
 * also the tail of `62023CC0097`) could sit elsewhere in a CELEX, so the index
 * could miss a literal the substring holds.
 */
const INDEXED_CASE_CELEX_OPENING = /^(?:6\d{4}|\d{4}[A-Z]{2}|[A-Z]{2}\d)/;

/**
 * The match for a case_number made of CELEX characters that parses as no case
 * number: every sector-6 CELEX holding it, case-insensitively. An opening in
 * {@link INDEXED_CASE_CELEX_OPENING} is answered from the CELEX full-text index,
 * its sector-6 prefix terms plus the confirming substring test (#134), since
 * CELLAR stores CELEX in upper case; any other value, and one the keyword route
 * gives no sector-6 term (a year past next year, letters no sector-6 type code
 * ends in), keeps the substring test of every CELEX literal.
 */
function celexSubstringMatch(value: string): string {
  const upper = value.toUpperCase();
  const route = INDEXED_CASE_CELEX_OPENING.test(upper) ? celexFragmentRoute(upper) : undefined;
  const terms = route?.kind === 'index' ? route.terms.filter((term) => term.startsWith('6')) : [];
  return terms.length > 0
    ? celexPrefixMatch('?celexNumber', upper, terms)
    : `FILTER(CONTAINS(LCASE(STR(?celexNumber)), LCASE("${escapeSparqlLiteral(value)}")))`;
}

type ParsedCase = Extract<ParsedCaseNumber, { kind: 'case' }>;

function caseNumberDocumentLetters(court: CaseCourtLetter, admitsNotices: boolean): string {
  const { primary, notices } = CASE_NUMBER_DOCUMENT_LETTERS[court];
  return admitsNotices ? primary + notices : primary;
}

/**
 * The match for a parsed case number: `{year}{court}[{document letters}]{number}` as
 * an unanchored `REGEX` behind one CELEX full-text prefix term per
 * document letter (`'62014CJ0443*' OR '62014CO0443*' OR …`), so CELLAR tests the
 * index hits rather than every sector-6 CELEX (#138). The terms reach every CELEX the
 * `REGEX` admits: a four-digit year followed by two letters sits only at position 2
 * of a sector-6 CELEX (the #134 survey), so the match opens its first word. Each
 * term is built from the parsed digits, the court letter, and a document letter
 * from {@link CASE_NUMBER_DOCUMENT_LETTERS}, never from caller text. A year written
 * with fewer than four digits (`C-131/012`, read as 12) keeps the `REGEX` alone,
 * which reaches that year's digits at the end of a four-digit year.
 */
function caseNumberMatch({ court, year, number }: ParsedCase, documentLetters: string): string {
  const regex = `FILTER(REGEX(STR(?celexNumber), "${year}${court}[${documentLetters}]${number}"))`;
  if (year < 1000) return regex;
  const terms = [...documentLetters].map((letter) => `6${year}${court}${letter}${number}`);
  return `${celexPrefixTerms('?celexNumber', terms)}\n    ${regex}`;
}

/** Namespace of CELLAR case-number resource IRIs referenced by `cdm:case-law_joins_case_court`. */
const CASE_RESOURCE_NAMESPACE = 'http://publications.europa.eu/resource/case/';

/** OWL namespace, declared as `owl:` when a parsed case number follows `owl:sameAs` on joined `case_court` nodes. */
const OWL_NAMESPACE = 'http://www.w3.org/2002/07/owl#';

/**
 * Procedural suffixes observed on `/resource/case/{court}-{num}%2F{yy}…` targets of
 * `cdm:case-law_joins_case_court` across CELLAR (live survey, 2026-12-05: 381 suffixed
 * triples out of 9,318, led by `%20P` at 323). Enumerating them in `VALUES ?joinedCase`
 * lets an unsuffixed lookup such as `C-735/23` reach joined appeals filed under `C-735/23 P`.
 */
const JOINED_CASE_SUFFIXES = [
  '',
  '%20P',
  '%20PPU',
  '%20RENV',
  '%20DEP',
  '%20RX-II',
  '%20RENV-REC',
  '%20RENV%20II',
  '%20REC',
  '%20',
] as const;

/**
 * Prefixed `case:` IRIs that `cdm:case-law_joins_case_court` (directly or through
 * `owl:sameAs` on a `cdm:case_court` node) uses to name a secondary joined case (#219):
 * `celex%3A{CELEX}` and bare `{CELEX}` across the court's primary document letters, plus
 * `{court}-{num}%2F{yy}` (and single-digit `{y}` for 2000–2009) with the observed
 * procedural suffixes. Built strictly from parsed digits and static tables — never caller text.
 */
function joinedCaseTerms({ court, year, number }: ParsedCase): string[] {
  const letters = [...CASE_NUMBER_DOCUMENT_LETTERS[court].primary];
  const rawNum = String(Number(number));
  const yearMod = year % 100;
  const yy = String(yearMod).padStart(2, '0');
  return [
    ...letters.map((letter) => `case:celex%3A6${year}${court}${letter}${number}`),
    ...letters.map((letter) => `case:6${year}${court}${letter}${number}`),
    ...JOINED_CASE_SUFFIXES.map((suffix) => `case:${court}-${rawNum}%2F${yy}${suffix}`),
    ...(yearMod < 10 ? [`case:${court}-${rawNum}%2F${yearMod}`] : []),
  ];
}

/**
 * Primary graph pattern for a parsed four-digit-year case number (#219): UNION of the
 * direct CELEX index match ({@link caseNumberMatch}), works that join this case via
 * `cdm:case-law_joins_case_court` (directly or through `owl:sameAs` on a `cdm:case_court`
 * CELLAR entity), and the joined rulings' AG opinions one hop away via
 * `cdm:case-law_has_conclusions_opinion_advocate-general`.
 */
function joinedCaseUnionPattern(parsed: ParsedCase, documentLetters: string): string {
  const values = joinedCaseTerms(parsed).join(' ');
  return `{
    ?work cdm:resource_legal_id_celex ?celexNumber .
    ${caseNumberMatch(parsed, documentLetters)}
  } UNION {
    VALUES ?joinedCase { ${values} }
    {
      ?work cdm:case-law_joins_case_court/owl:sameAs? ?joinedCase .
    } UNION {
      ?joinedRuling cdm:case-law_joins_case_court/owl:sameAs? ?joinedCase .
      ?joinedRuling cdm:case-law_has_conclusions_opinion_advocate-general ?work .
    }
    ?work cdm:resource_legal_id_celex ?celexNumber .
  }`;
}

/**
 * Guarded English-title match for older joined cases lacking `cdm:case-law_joins_case_court`
 * (#219): Virtuoso full-text intersection of `'joined'` with the parsed case designation
 * phrase (via {@link keywordTitlePhrase}), a `"joined case"` substring guard, and a
 * boundary regex using literal UTF-8 hyphen characters (Virtuoso PCRE rejects `\uXXXX`).
 * Pre-1989 Court of Justice titles omit the `C-` prefix (e.g. `Joined cases 2 and 3-60`),
 * so their phrase and regex match `{num}[/-]{yy}`.
 */
function joinedTitleFallbackPattern({ court, year, number }: ParsedCase): string {
  const rawNum = String(Number(number));
  const yy = String(year % 100).padStart(2, '0');
  const pre1989 = court === 'C' && year >= 1953 && year <= 1988;
  const phrase = keywordTitlePhrase(pre1989 ? `${rawNum}/${yy}` : `${court}-${rawNum}/${yy}`);
  const confirmRegex = pre1989
    ? `(^|[^0-9])${rawNum}[-/‐‑‒–—―−]${yy}([^0-9]|$)`
    : `(^|[^0-9A-Za-z])${court}[-‐‑‒–—―−]${rawNum}/${yy}([^0-9]|$)`;
  return `?joinedExpr cdm:expression_belongs_to_work ?work .
  ?joinedExpr cdm:expression_uses_language <${ENG_LANGUAGE_URI}> .
  ?joinedExpr cdm:expression_title ?joinedTitle .
  ?joinedTitle bif:contains "'joined' AND '${phrase}'" .
  FILTER(CONTAINS(LCASE(STR(?joinedTitle)), "joined case"))
  FILTER(REGEX(STR(?joinedTitle), "${confirmRegex}", "i"))`;
}

/**
 * Exclude derivative sector-6 records (notices, abstracts, summaries, corrigenda) on
 * the untyped/default path so distinct primary cases fill the page (issue #44). A
 * single FILTER NOT EXISTS drops any work carrying one of the derivative types;
 * type-less older cases carry none of them and are kept, so recall of pre-typed
 * records is unaffected. Left out when case_type is set — its required resource-type
 * triple already excludes derivatives — or when derivative records are admitted.
 */
const DERIVATIVE_EXCLUSION = `FILTER NOT EXISTS { ?work cdm:work_has_resource-type ?derivativeType . VALUES ?derivativeType { ${DERIVATIVE_RESOURCE_TYPES.map((uri) => `<${uri}>`).join(' ')} } }`;

/** What an optional fallback query (joined-case title check #219 or derivative recheck #200) found. */
type FallbackRecheck = { kind: 'rows'; rows: SparqlBinding[] } | { kind: 'unchecked' };

/** The notice of a first page answered with the derivative records of a case number (#200). */
const DERIVATIVE_PAGE_NOTICE =
  'CELLAR holds no judgment, order, or AG opinion under the case number, so the derivative records filed under it are returned instead: the case may be pending, or closed by an order published only as a notice.';

/**
 * Run an optional fallback page query (`sparql`) after the primary page found no record
 * under a case number (#200, #219). That empty page is already an answer, so a CELLAR
 * that does not answer this one — the call's time budget spent, an outage — leaves the
 * fallback unchecked rather than failing the call. A caller's cancellation and a query
 * CELLAR rejects propagate.
 */
async function runOptionalFallback(
  svc: Pick<CellarSparqlService, 'queryWithContinuation'>,
  sparql: string,
  ctx: Context,
): Promise<FallbackRecheck> {
  try {
    return { kind: 'rows', rows: await svc.queryWithContinuation(sparql, ctx) };
  } catch (error) {
    if (
      ctx.signal.aborted ||
      (error instanceof Error && error.name === 'AbortError') ||
      !(error instanceof McpError) ||
      error.code !== JsonRpcErrorCode.ServiceUnavailable
    ) {
      throw error;
    }
    return { kind: 'unchecked' };
  }
}

/**
 * The procedure match: a procedure code of the work that is one of the type's roots or
 * a root plus an outcome (`ANNU`, `ANNU%3DOB`), never a longer root sharing its start
 * (`REFE` must not take `REFER_PREL_URG`). With an outcome, the code is that root plus
 * that outcome, so both hold on the same procedure: a case recorded as `ANNU%3DRF`
 * and `PVOI%3DOB` is no successful annulment. An outcome alone matches any root
 * carrying it. Built from the enum tables alone; undefined when neither is given.
 */
function procedurePattern(
  type: ProcedureType | undefined,
  outcome: ProcedureOutcome | undefined,
): string | undefined {
  const triple = '?work cdm:case-law_has_type_procedure_concept_type_procedure ?procedure .';
  const suffix = outcome
    ? `${PROCEDURE_OUTCOME_SEPARATOR}${PROCEDURE_OUTCOME_CODES[outcome]}`
    : undefined;
  if (!type) return suffix && `${triple}\n  FILTER(STRENDS(STR(?procedure), "${suffix}"))`;
  const tests = PROCEDURE_TYPE_ROOTS[type].flatMap((root) => {
    const code = `${PROCEDURE_AUTHORITY_URI}${root}`;
    return suffix
      ? [`?procedure = <${code}${suffix}>`]
      : [
          `?procedure = <${code}>`,
          `STRSTARTS(STR(?procedure), "${code}${PROCEDURE_OUTCOME_SEPARATOR}")`,
        ];
  });
  return `${triple}\n  FILTER(${tests.join(' || ')})`;
}

/**
 * The case-law subjects a subject phrase names: every concept of the subject-matter
 * scheme whose English label holds each of `words`, but the "Provisional data"
 * placeholder, with the labels matched. One lookup of the scheme's English labels,
 * matched here, so no caller text reaches the query; it needs no `LIMIT`, since the
 * scheme bounds it (186 concepts). The page then joins the concepts as `VALUES`,
 * about 18× faster than testing the labels inside the page query.
 */
async function resolveSubjects(
  svc: Pick<CellarSparqlService, 'query'>,
  words: readonly string[],
  ctx: Context,
): Promise<{ concepts: string[]; labels: string[] }> {
  const rows = await svc.query(
    `
SELECT ?concept ?label WHERE {
  ?concept skos:inScheme <${CASE_LAW_SUBJECT_MATTER_SCHEME}> .
  ?concept skos:prefLabel ?label .
  FILTER(LANG(?label) = "en")
}`,
    ctx,
  );
  const concepts = new Set<string>();
  const labels = new Set<string>();
  for (const b of rows) {
    const concept = CellarSparqlService.bindingValue(b, 'concept');
    const label = CellarSparqlService.bindingValue(b, 'label');
    if (!concept || !label || isProvisionalData(concept) || !labelHoldsEveryWord(label, words)) {
      continue;
    }
    concepts.add(concept);
    labels.add(label);
  }
  return { concepts: [...concepts].sort(), labels: [...labels].sort() };
}

/** Namespace of the case-law subject concepts, declared as `subject:` in a page query naming them. */
const SUBJECT_NAMESPACE = `${CASE_LAW_SUBJECT_MATTER_SCHEME}/`;

/**
 * A subject concept as the page query's `VALUES` list names it: `subject:{code}`, its
 * code under {@link SUBJECT_NAMESPACE}, else its full IRI. CELLAR refuses a raw UTF-8
 * `application/sparql-query` POST body over 8,192 bytes with HTTP 403; a full concept
 * IRI takes about 82 bytes, so a phrase matching most of the 186 subjects ("e" matches
 * 159) sent ~13 KB, while the prefixed name takes about 14. Every code CELLAR holds is a
 * letter followed by letters, digits, and underscores (2026-11-14), which a prefixed
 * name carries as written.
 */
function subjectTerm(concept: string): string {
  const code = concept.slice(SUBJECT_NAMESPACE.length);
  return concept.startsWith(SUBJECT_NAMESPACE) && /^[A-Za-z]\w*$/.test(code)
    ? `subject:${code}`
    : `<${concept}>`;
}

/**
 * The filters the `sparql_timeout` and `offset_past_window` recoveries offer to
 * narrow a search with (#186). A contract recovery reaches every caller, so it names
 * none of them; each call is offered the ones it left unset, before any query for an
 * offset past the window and at the page query for a timeout. The subject and
 * keyword lookups and the page's follow-ups keep the contract recovery: none of
 * these filters shrinks them.
 */
const NARROWING_FILTERS = [
  'court',
  'case_type',
  'case_number',
  'member_state',
  'procedure_type',
  'outcome',
  'subject',
] as const;

export const eurlex_get_cases = tool('eurlex_get_cases', {
  title: 'Search CJEU/GC Case Law',
  description:
    'Search CJEU and General Court case law — judgments, orders, and Advocate General opinions and views — by case number, court, case type, member state, procedure type and outcome, subject, keyword, and date range. A case number reaches every judgment, order, AG opinion, and AG view filed under it, as well as joined-case rulings and AG opinions that joined it under another lead case number. By default only these primary records are returned; derivative judicial information notices, case abstracts, summaries, and corrigenda are excluded so distinct cases fill the page (set include_derivative to include them). A case number searched alone, or beside its own court, that CELLAR files no primary record under — a case still pending, or one closed by an order published only as a notice — returns the derivative records filed under it instead, with a notice saying so. Keyword matches English case titles (which carry party names) and CELEX strings; there is no full-text body search. member_state, procedure_type, outcome, and subject match the facts CELLAR records on each case, so a case it records none of a filtered fact for never matches. Returns each case with its CELEX number (whose sixth character names the court: C, T, or F), work URI, ECLI, date, and type; where CELLAR records them, its countries, procedure types with outcome, subjects, procedure languages, the appeals brought against it, and the rulings that set it aside or confirmed it; and — parsed from the title where present — the formation, Advocate General, parties, referring court, subject matter, and case reference. The raw CELLAR title is returned only when those fields do not capture all of it.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: z.object({
    case_number: z
      .string()
      .optional()
      .describe(
        'Number of a single case: C-{num}/{year} (Court of Justice), T-{num}/{year} (General Court), or F-{num}/{year} (Civil Service Tribunal), e.g. C-131/12. Also accepts the case_reference form ("Case C-97/23 P."), any procedural suffix after the year (P, R, PPU, …), and a pre-1989 Court of Justice number with no prefix (26/62). A value naming more than one case ("C-131/12 and C-132/12") is rejected; search each separately. Matches the judgments, orders, AG opinions, and other primary records filed under that number, plus joined-case judgments, orders, and AG opinions that joined it under another lead case number (resolved via cdm:case-law_joins_case_court and, on a first page with no other narrowing filters when older joined rulings lack that link, a guarded English-title fallback); derivative records (notices, abstracts, summaries, corrigenda) join only under include_derivative, or take their place when CELLAR files no primary record under the number (a case still pending, or closed by an order published only as a notice): a first page searched by case number alone, or beside a court naming its own court, then returns them with a notice and query_echo.include_derivative true. Numbered Opinions and Rulings of the Court of Justice ("Opinion 2/13", "Ruling 1/78") are not reached by a case number; look one up by its CELEX (e.g. 62013CV0002). A value made only of CELEX characters is matched as a CELEX substring instead, case-insensitively: one opening with the sector and year (62014CJ0362), the year and both letters (2013CJ0131), or both letters and the number (CJ0131) is answered from the CELEX index; any other (12CJ0131, 0131) tests every CELEX and can take tens of seconds.',
      ),
    keyword: z
      .string()
      .optional()
      .describe(
        'Keyword matched against English case titles via the full-text index (multi-word input is treated as a phrase), and against CELEX numbers. Title matching ignores case. A keyword with accented Latin letters also matches the titles spelling it without accents — marks dropped, ß as ss, æ as ae, œ as oe, ø as o or oe, ł as l, đ as d, ħ as h, and ä, ö, ü, å also as ae, oe, ue, aa ("Møller" also finds Moller and Moeller) — unless it is one word of three letters or fewer, or its spellings together pass 2,048 bytes or would take the search past the 8,192 bytes CELLAR accepts in one request; an unaccented keyword matches only unaccented titles, so give a party name its accents ("Österreichische Post", not "Osterreichische Post"). A keyword that is a whole CELEX (e.g. 62023CO0097) matches that record, its numbered siblings (…(01) to …(20)), its _INF, _RES, _SUM, and _EXT records, and its corrigenda, with notices, abstracts, summaries, and corrigenda still joining only under include_derivative; for every record filed under a case, use case_number. A partial CELEX that opens with the sector and year (62013CJ), the year and type letters (2013CJ0131), or type letters followed by the number (CJ0131, J0131) matches every CELEX that holds it at that position; one opening with letters not followed by a digit (R(01)) tests every CELEX and can take tens of seconds; a bare year (2013) or a fragment opening mid-year or mid-number (013CJ0131, 0131) matches titles only. A keyword with no digit, or with a character no CELEX holds (a space, a period), matches titles only. A keyword with no letter or digit is rejected.',
      ),
    court: enumInput(
      COURTS,
      z
        .union([
          z.literal(''),
          z.enum(COURTS).describe('CJEU (C) = Court of Justice of the EU, GC (T) = General Court.'),
        ])
        .optional()
        .describe(
          'Court filter, by the court letter at position 6 of the CELEX: CJEU (C) = Court of Justice of the EU, GC (T) = General Court. It does not narrow by record type: every primary record the court filed matches, and its derivative records (notices, abstracts, summaries, corrigenda) join only under include_derivative. Omit to search every court.',
        ),
    ),
    case_type: enumInput(
      CASE_TYPES,
      z
        .union([
          z.literal(''),
          z
            .enum(CASE_TYPES)
            .describe(
              'judgment, order (procedural decision), or ag_opinion (Advocate General opinion or view).',
            ),
        ])
        .optional()
        .describe(
          'Case type: judgment, order (procedural decision), or ag_opinion (Advocate General opinion or view). Omit to search all.',
        ),
    ),
    member_state: z
      .string()
      .refine((value) => value.trim() === '' || toMemberStateCode(value) !== undefined, {
        message: `member_state takes a member-state code: ISO 3166-1 alpha-3 (${MEMBER_STATE_CODES.join(', ')}; GBR is the United Kingdom) or the two-letter codes (DE, FR; EL or GR for Greece, UK or GB for the United Kingdom), in any case.`,
      })
      .optional()
      .describe(
        "Member state the case originates in, as CELLAR records it: the referring court's state on a preliminary reference, the defendant state on an action for failure to fulfil obligations, the applicant's state (or the member state party) on a direct action. A member state as its ISO 3166-1 alpha-3 code (DEU, GRC, GBR for the United Kingdom) or two-letter code (DE; EL or GR for Greece; UK or GB), in any case: the 27 member states plus the United Kingdom. Cases CELLAR records no country for, Civil Service Tribunal staff cases among them, never match. Leave blank or omit to search every state.",
      ),
    procedure_type: enumInput(
      PROCEDURE_TYPES,
      z
        .union([
          z.literal(''),
          z
            .enum(PROCEDURE_TYPES)
            .describe(
              'preliminary_ruling, annulment, staff_case, appeal, failure_to_fulfil_obligations, damages, interim_measures, appeal_against_penalty, failure_to_act, or arbitration_clause.',
            ),
        ])
        .optional()
        .describe(
          'Procedure type, as CELLAR classifies the case: preliminary_ruling (urgent references included), annulment, staff_case, appeal, failure_to_fulfil_obligations, damages, interim_measures, appeal_against_penalty, failure_to_act, or arbitration_clause. A case can carry several: an appeal also carries the action appealed. Each row lists its own in procedure_types. Omit to search all.',
        ),
    ),
    outcome: enumInput(
      PROCEDURE_OUTCOMES,
      z
        .union([
          z.literal(''),
          z
            .enum(PROCEDURE_OUTCOMES)
            .describe('successful, unfounded, inadmissible, or decision_unnecessary.'),
        ])
        .optional()
        .describe(
          'Outcome CELLAR records with the procedure: successful, unfounded, inadmissible, or decision_unnecessary. With procedure_type, both hold on the same procedure (annulment with successful finds annulment actions that succeeded); alone, any procedure with that outcome. Preliminary references rarely record one. Omit to search all.',
        ),
    ),
    subject: z
      .string()
      .optional()
      .describe(
        'Subject phrase matched against the English labels of CELLAR\'s case-law subject classification: the search covers every subject whose label contains each word of the phrase, in any case and also inside a longer word ("trade mark" matches "Trade marks", "personal data" "Protection of personal data", "tax" also "Taxation"). query_echo.subject_labels names the subjects matched; each row lists its own in subjects. This is not the title\'s subject_matter keywords. A phrase matching no label returns an empty page with a notice. Leave blank or omit to search every subject.',
      ),
    include_derivative: z
      .boolean()
      .default(false)
      .describe(
        'Include derivative sector-6 records — judicial information notices, case abstracts, case summaries, and corrigenda — alongside primary judgments, orders, AG opinions, and AG views. Default false: these are excluded so distinct primary cases fill the page, except on a first page searched by case number alone that finds no primary record, which returns them (see case_number). Ignored when case_type is set (that path already requires the selected primary type family). Has no effect beside member_state, procedure_type, outcome, or subject, since derivative records carry none of those facts.',
      ),
    date_from: z
      .union([
        z.literal(''),
        z
          .string()
          .regex(
            /^\d{4}-\d{2}-\d{2}$/,
            'date_from must be a calendar date in YYYY-MM-DD form, zero-padded (e.g. 2016-05-04).',
          )
          .describe('Start date in ISO 8601 format (YYYY-MM-DD).'),
      ])
      .optional()
      .describe(
        'Start of date range in ISO 8601 format (YYYY-MM-DD). Leave blank or omit for no lower bound.',
      ),
    date_to: z
      .union([
        z.literal(''),
        z
          .string()
          .regex(
            /^\d{4}-\d{2}-\d{2}$/,
            'date_to must be a calendar date in YYYY-MM-DD form, zero-padded (e.g. 2016-05-04).',
          )
          .describe('End date in ISO 8601 format (YYYY-MM-DD).'),
      ])
      .optional()
      .describe(
        'End of date range in ISO 8601 format (YYYY-MM-DD). Leave blank or omit for no upper bound.',
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'Pagination offset — number of results to skip. Defaults to 0. Must be below 10,000: CELLAR sorts at most 10,000 matches for one search, so pages stop at row 10,000; narrow with a date_from/date_to window to reach older cases.',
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
    cases: z
      .array(
        z
          .object({
            work_uri: z.string().describe('CELLAR work URI.'),
            celex_number: z.string().describe('Case CELEX (e.g. 62024CJ0629).'),
            ecli: z
              .string()
              .optional()
              .describe('Case ECLI (e.g. "ECLI:EU:C:2014:317"); absent if unrecorded.'),
            resource_type: z
              .string()
              .optional()
              .describe('Case type label(s), comma-separated; absent if unrecorded.'),
            date: z
              .string()
              .optional()
              .describe(
                `Judgment/opinion date (YYYY-MM-DD); absent if unrecorded or ${UNDATED_PLACEHOLDER} (sorts last).`,
              ),
            title: z
              .string()
              .optional()
              .describe(
                'Raw "#"-delimited English title; present only when unparsed or partially parsed, absent otherwise.',
              ),
            formation: z
              .string()
              .optional()
              .describe(
                'Deciding formation or office from title (e.g. "Grand Chamber", "President"); absent if unnamed.',
              ),
            advocate_general: z
              .string()
              .optional()
              .describe('Advocate General from title; absent on judgments/orders or if unnamed.'),
            display_title: z
              .string()
              .optional()
              .describe(
                'Parsed display title (parties, or court/AG descriptor); absent if unparseable or missing.',
              ),
            parties: z
              .string()
              .optional()
              .describe('Case parties parsed from title; absent if none.'),
            referring_court: z
              .string()
              .optional()
              .describe(
                'Referring national court parsed from title; absent on direct actions and appeals.',
              ),
            subject_matter: z
              .string()
              .optional()
              .describe(
                'Free-text subject-matter summary from title (distinct from subjects); absent if none.',
              ),
            case_reference: z
              .string()
              .optional()
              .describe(
                'Case reference parsed from title (e.g. "Case C-97/23 P."); absent if none.',
              ),
            countries: z
              .array(z.string())
              .optional()
              .describe(
                'Originating ISO 3166-1 alpha-3 country codes, sorted; absent if unrecorded.',
              ),
            procedure_types: z
              .array(z.string())
              .optional()
              .describe(
                'Court procedure type labels with outcome where recorded, sorted (appeals include appealed action); absent if unrecorded.',
              ),
            subjects: z
              .array(z.string())
              .optional()
              .describe('Controlled case-law subject labels, sorted; absent if unrecorded.'),
            procedure_languages: z
              .array(z.string())
              .optional()
              .describe('Case language two-letter codes, sorted; absent if unrecorded.'),
            appeals: z
              .array(z.string())
              .optional()
              .describe(
                'Appeal case numbers against this record, sorted (outcomes in declared_void_by/confirmed_by); absent if none.',
              ),
            declared_void_by: z
              .array(z.string())
              .optional()
              .describe(
                'CELEX (or work URI) of rulings setting aside or annulling this record, sorted; absent if none.',
              ),
            confirmed_by: z
              .array(z.string())
              .optional()
              .describe(
                'CELEX (or work URI) of rulings dismissing an appeal/action against this record, sorted (can coexist with declared_void_by); absent if none.',
              ),
          })
          .describe('CJEU/General Court case record.'),
      )
      .describe('Matching cases, newest date first then CELEX ascending.'),
    total: z.number().describe('Cases returned in this page.'),
    offset: z.number().describe('Applied pagination offset.'),
    has_more: z
      .boolean()
      .describe(
        'True if another row follows. False at the 10,000-row sort cap or on an English-title fallback page for joined cases.',
      ),
    next_offset: z.number().optional().describe('Next page offset; present when has_more is true.'),
    query_echo: z
      .object({
        case_number: z.string().optional().describe('Applied case_number filter.'),
        celex_fragment: z
          .string()
          .optional()
          .describe(
            'Parsed CELEX pattern (e.g. "2023C*0097"); absent on raw CELEX substring match.',
          ),
        keyword: z.string().optional().describe('Applied keyword filter.'),
        court: z.string().optional().describe('Applied court filter.'),
        case_type: z.string().optional().describe('Applied case_type filter.'),
        member_state: z.string().optional().describe('Applied alpha-3 member_state filter.'),
        procedure_type: z.string().optional().describe('Applied procedure_type filter.'),
        outcome: z.string().optional().describe('Applied outcome filter.'),
        subject: z.string().optional().describe('Applied subject phrase.'),
        subject_labels: z
          .array(z.string())
          .optional()
          .describe(
            'Matched controlled subject labels, sorted (empty if none matched; absent if subject omitted).',
          ),
        include_derivative: z
          .boolean()
          .describe(
            'Effective include_derivative flag (also true when case_number falls back to derivative records).',
          ),
        date_from: z.string().optional().describe('Applied date_from filter.'),
        date_to: z.string().optional().describe('Applied date_to filter.'),
      })
      .describe('Echo of effective search filters.'),
  }),

  enrichment: {
    truncated: z.boolean().optional().describe('True when more cases exist beyond this page.'),
    shown: z.number().optional().describe('Cases returned in this page.'),
    cap: z.number().optional().describe('Applied limit.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Optional runtime note on empty results, pagination, derivative/title fallbacks, or unmatched subjects; absent otherwise.',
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
        'Narrow the search below 10,000 matches — search a date_from/date_to window ending at the date of the last case reached (results run newest first), or use a more specific keyword — then page from offset 0.',
    },
    {
      reason: 'invalid_date_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Invalid calendar date or date_from > date_to.',
      recovery:
        'Supply each date as a real calendar day in YYYY-MM-DD form, with date_from on or before date_to.',
    },
    {
      reason: 'invalid_case_number',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Unrecognized case_number, multiple cases, or prefix-less number outside 1953–1988.',
      recovery:
        'Pass one case number per call, written as C-{number}/{year}, T-{number}/{year}, or F-{number}/{year} (e.g. C-131/12); a leading "Case", a trailing procedural suffix, and a pre-1989 Court of Justice number such as 26/62 are also accepted.',
    },
    {
      reason: 'invalid_keyword',
      code: JsonRpcErrorCode.ValidationError,
      when: 'keyword has no letters or digits.',
      recovery:
        'Pass a party name or title phrase (e.g. "Google Spain") or a CELEX number (e.g. 62013CJ0131), or omit keyword.',
    },
    {
      reason: 'invalid_subject',
      code: JsonRpcErrorCode.ValidationError,
      when: 'subject has no letters or digits.',
      recovery:
        'Pass a subject phrase such as "data protection", "trade mark", or "state aid", or omit subject.',
    },
    {
      reason: 'invalid_search_phrase',
      code: JsonRpcErrorCode.ValidationError,
      when: 'CELLAR rejected keyword phrase as too long or unsearchable.',
      recovery: 'Shorten keyword or use searchable words.',
      thrownBy: 'service',
    },
    {
      reason: 'sparql_error',
      code: JsonRpcErrorCode.ValidationError,
      when: 'CELLAR rejected the search query.',
      recovery:
        'Drop one of the combined filters (keyword, case_number, case_type, court, member_state, procedure_type, outcome, subject), then search again.',
      thrownBy: 'service',
    },
    {
      reason: 'sparql_timeout',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Search exceeded time budget (retryable) or CELLAR cost limit (not retryable).',
      recovery:
        'Narrow the search with a closer date_from/date_to range or a more specific keyword, then search again. A partial CELEX keyword that opens with type letters needs more of its number (C0131, not C0): its lookups take as long whatever else the search sets.',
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
      recovery:
        'Shorten keyword or case_number to the party name, title words, or case number itself, or drop a filter the search can do without. Give a partial CELEX keyword that opens with type letters more of its number (C0131, not C0), or pass the whole CELEX. CELLAR refuses a request over 8,192 bytes.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const narrowingHint = unsetFiltersHint(NARROWING_FILTERS, input);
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
    const maxPageLimit = Math.min(MAX_PAGE_SIZE, svc.maxResults);
    const pageLimit = clampLimit(ctx, input.limit, maxPageLimit);

    /**
     * Date-range validity, checked before any clause is built. The schema pins the
     * `YYYY-MM-DD` shape only, so an impossible calendar day or an inverted range
     * still reaches CELLAR as an `xsd:date` comparison that Virtuoso answers with
     * zero bindings — the caller would see an empty page and never learn the input
     * was at fault. Both values are shape- and calendar-valid by the time the range is
     * compared, so a lexicographic comparison of the ISO strings is a chronological
     * one.
     */
    const dateFrom = input.date_from?.trim();
    const dateTo = input.date_to?.trim();
    if (dateFrom && !isValidCalendarDate(dateFrom)) {
      throw ctx.fail('invalid_date_range', `date_from "${dateFrom}" is not a real calendar date.`);
    }
    if (dateTo && !isValidCalendarDate(dateTo)) {
      throw ctx.fail('invalid_date_range', `date_to "${dateTo}" is not a real calendar date.`);
    }
    if (dateFrom && dateTo && dateFrom > dateTo) {
      throw ctx.fail(
        'invalid_date_range',
        `Date range is inverted: date_from "${dateFrom}" falls after date_to "${dateTo}".`,
      );
    }

    /**
     * Case number → CELEX match. CELEX stores the year before the number
     * (C-131/12 → 62012CJ0131), and the court files one case under several
     * document letters (judgment CJ, order CO, AG opinion CC, …), so the match
     * fixes year, court letter, and number and lets the document letter vary over
     * the set that court uses. Notice letters join only when derivative records are
     * admitted. The REGEX is unanchored, as the former CONTAINS was, so every value
     * that parsed before still reaches what it reached then; it confirms the CELEX
     * index hits of one prefix term per letter ({@link caseNumberMatch}). A value
     * that parses as no case number keeps the CELEX-substring match only when it is
     * made of CELEX characters, answered from the CELEX index where its opening
     * allows ({@link celexSubstringMatch}); anything else could never match and is
     * rejected.
     */
    let caseNumber: ParsedCase | undefined;
    let caseNumberFilter: ((admitsNotices: boolean) => string) | undefined;
    let celexFragment: string | undefined;
    const caseNumberInput = input.case_number?.trim();
    if (caseNumberInput) {
      const parsed = parseCaseNumber(caseNumberInput);
      if (parsed.kind === 'case') {
        caseNumber = parsed;
        celexFragment = `${parsed.year}${parsed.court}*${parsed.number}`;
        caseNumberFilter = (admitsNotices) =>
          caseNumberMatch(parsed, caseNumberDocumentLetters(parsed.court, admitsNotices));
      } else if (parsed.kind === 'unparsed' && CELEX_CHARACTERS.test(caseNumberInput)) {
        const match = celexSubstringMatch(caseNumberInput);
        caseNumberFilter = () => match;
      } else {
        const quoted = echoValue(caseNumberInput);
        throw ctx.fail(
          'invalid_case_number',
          parsed.kind === 'unprefixed_out_of_range'
            ? `Case number "${quoted}" has no court prefix, and its year ${parsed.year} falls outside 1953–1988, when unprefixed Court of Justice numbers were issued. Add the C-, T-, or F- prefix.`
            : parsed.kind === 'several'
              ? `Case number "${quoted}" names more than one case.`
              : `Case number "${quoted}" is not a recognizable case number.`,
        );
      }
    }

    /**
     * A keyword with no letter or digit can match no title and no CELEX, so answering
     * it would return an empty page that silently drops every other filter. The input
     * is at fault, so it is rejected before any CELLAR call.
     */
    const keywordInput = input.keyword?.trim();
    if (keywordInput && !keywordTitlePhrase(keywordInput)) {
      throw ctx.fail(
        'invalid_keyword',
        `keyword "${echoValue(keywordInput)}" holds no letters or digits.`,
      );
    }

    // A subject with no letter or digit can match no subject label, so it is rejected
    // the same way, before any CELLAR call.
    const subjectInput = input.subject?.trim();
    const subjectTerms = subjectInput ? subjectWords(subjectInput) : [];
    if (subjectInput && subjectTerms.length === 0) {
      throw ctx.fail(
        'invalid_subject',
        `subject "${echoValue(subjectInput)}" holds no letters or digits.`,
      );
    }
    // The schema admits only a member-state code or a blank value, which names none.
    const memberState = input.member_state ? toMemberStateCode(input.member_state) : undefined;

    const courtLetter = input.court ? COURT_CELEX_LETTER[input.court] : undefined;
    // A court naming the case number's own court narrows nothing the number does not.
    const ownCourt = courtLetter !== undefined && courtLetter === caseNumber?.court;

    /**
     * Case-type filter — a required resource-type triple, not a CELEX substring.
     * The old `FILTER(CONTAINS(STR(?celexNumber), "CJ"))` also matched the abstract
     * (`_RES`) and summary (`_SUM`) sibling works, which share the parent's CELEX
     * type letters under a distinct CELEX and so survived `GROUP BY ?celexNumber`
     * as extra rows. Requiring the resource-type keeps only true judgments/orders/
     * opinions (issue #38). The display label still lists every type the resolved
     * work carries, so a corrigendum-judgment keeps all its labels.
     */
    let typeConstraint = '';
    if (input.case_type) {
      const typeUris = CASE_TYPE_RESOURCE_TYPES[input.case_type].map(
        (code) => `<http://publications.europa.eu/resource/authority/resource-type/${code}>`,
      );
      typeConstraint =
        typeUris.length === 1
          ? `?work cdm:work_has_resource-type ${typeUris[0]} .`
          : `VALUES ?selectedCaseType { ${typeUris.join(' ')} }
  ?work cdm:work_has_resource-type ?selectedCaseType .`;
    }

    /**
     * The case-law facts CELLAR records on a work (#178), each a required pattern, so
     * a case it records none of a filtered fact for never matches, and derivative
     * records, which carry none, drop out whatever include_derivative says. They are
     * appended only when set, so a search without them sends the query it always did.
     */
    const factPatterns: string[] = [];
    if (memberState) {
      factPatterns.push(
        `?work cdm:case-law_originates_in_country <${COUNTRY_AUTHORITY_URI}${memberState}> .`,
      );
    }
    const procedure = procedurePattern(
      input.procedure_type || undefined,
      input.outcome || undefined,
    );
    if (procedure) factPatterns.push(procedure);

    // The subject's one lookup runs before the page, which joins what it resolved to.
    const subjects = subjectInput ? await resolveSubjects(svc, subjectTerms, ctx) : undefined;
    if (subjects?.concepts.length) {
      factPatterns.push(
        `VALUES ?subject { ${subjects.concepts.map(subjectTerm).join(' ')} }
  ?work cdm:case-law_is-about_case-law-subject-matter ?subject .`,
      );
    }

    const queryEcho = {
      ...(caseNumberInput ? { case_number: caseNumberInput } : {}),
      ...(celexFragment ? { celex_fragment: celexFragment } : {}),
      ...(keywordInput ? { keyword: keywordInput } : {}),
      ...(input.court ? { court: input.court } : {}),
      ...(input.case_type ? { case_type: input.case_type } : {}),
      ...(memberState ? { member_state: memberState } : {}),
      ...(input.procedure_type ? { procedure_type: input.procedure_type } : {}),
      ...(input.outcome ? { outcome: input.outcome } : {}),
      ...(subjectInput && subjects
        ? { subject: subjectInput, subject_labels: subjects.labels }
        : {}),
      // Echo the effective flag (Zod applies the false default, so it is always a
      // boolean) — a defaulted false still describes the search semantics (#57).
      include_derivative: input.include_derivative,
      ...(input.date_from ? { date_from: input.date_from } : {}),
      ...(input.date_to ? { date_to: input.date_to } : {}),
    };

    // A subject naming no label leaves no case to search: an empty page, no page query.
    if (subjectInput && subjects?.concepts.length === 0) {
      ctx.enrich.notice(
        `No case-law subject label contains every word of subject "${echoValue(subjectInput)}", so no case was searched. Try fewer or other words — labels read like "Protection of personal data", "Trade marks", or "State aid" — or omit subject.`,
      );
      return { cases: [], total: 0, offset: input.offset, has_more: false, query_echo: queryEcho };
    }

    /**
     * The search pages CELEX keys and dates alone; each row's title, types, and ECLI
     * come from the work its CELEX resolves to, read in the page's follow-up (#146).
     * It also samples one work of each CELEX, the row's work URI should the follow-up
     * miss it.
     *
     * GROUP BY ?celexNumber collapses the several works that can share one CELEX
     * (e.g. a judgment plus its do_not_index copy) into one row, so LIMIT N returns N
     * distinct cases and `total` counts cases rather than rows (issue #21).
     *
     * ?docDate uses SAMPLE, NOT MAX: under ORDER BY DESC(?docDate) a MAX over the
     * ordered column lets Virtuoso pick a date-index TOP-k plan that bypasses the
     * date-range upper-bound FILTER whenever no selective graph pattern is present (a
     * bare date/court/type search), returning the globally-latest cases instead of
     * the in-range ones. Date is single-valued per CELEX, so SAMPLE shows the same
     * value without triggering that plan.
     *
     * The CELEX breaks date ties, so the order is total: identical calls return
     * identical pages, and consecutive offsets neither repeat nor skip a case that
     * shares its date with others (#102). The tiebreak is the GROUP BY key
     * ?celexNumber, not the projected ?celex — Virtuoso does not sort on a SAMPLE
     * alias of a string.
     *
     * With nothing to aggregate beyond the key, the date, and that work, the query is the page
     * subquery the date-bounded page-first form (#98) once wrapped, whatever the
     * filters: the cost #98 avoided was gathering titles, types, and ECLI for every
     * matching case before the page was picked.
     *
     * The page asks for one sentinel row past it, cut to CELLAR's sort window
     * (#154): a sorted query may not read past row 10,000.
     *
     * Built for derivative records admitted or not, so the case-number re-query below
     * is the page an include_derivative call sends, and around a keyword clause, so the
     * keyword's title arm is sized in the page query it is sent in.
     */
    const joinedCaseNumber = caseNumber && caseNumber.year >= 1000 ? caseNumber : undefined;
    const buildPageQuery = (
      prefixes: readonly string[],
      workPattern: string,
      filters: readonly string[],
      keywordClause: string,
    ): string => `${prefixes.join('\n')}
SELECT
  (SAMPLE(?celexNumber) AS ?celex)
  (SAMPLE(?date) AS ?docDate)
  (SAMPLE(?work) AS ?pageWork) WHERE {
  ${workPattern}
  ${typeConstraint}
  OPTIONAL { ?work cdm:work_date_document ?date . }
  ${keywordClause}${factPatterns.map((pattern) => `\n  ${pattern}`).join('')}
  ${filters.join('\n  ')}
} GROUP BY ?celexNumber ORDER BY DESC(?docDate) ?celexNumber LIMIT ${windowedLimit(input.offset, pageLimit)} OFFSET ${input.offset}`;

    const pageSparql = (derivative: boolean, keywordClause: string) => {
      const prefixes = [
        ...(subjects?.concepts.length ? [`PREFIX subject: <${SUBJECT_NAMESPACE}>`] : []),
        ...(joinedCaseNumber
          ? [`PREFIX case: <${CASE_RESOURCE_NAMESPACE}>`, `PREFIX owl: <${OWL_NAMESPACE}>`]
          : []),
      ];
      const admitsNotices = !input.case_type && derivative;
      const workCelexPattern = joinedCaseNumber
        ? joinedCaseUnionPattern(
            joinedCaseNumber,
            caseNumberDocumentLetters(joinedCaseNumber.court, admitsNotices),
          )
        : '?work cdm:resource_legal_id_celex ?celexNumber .';
      const filters = [
        // All case law is in CELEX sector 6
        'FILTER(STRSTARTS(STR(?celexNumber), "6"))',
        ...(!joinedCaseNumber && caseNumberFilter ? [caseNumberFilter(admitsNotices)] : []),
        ...(courtLetter ? [`FILTER(SUBSTR(STR(?celexNumber), 6, 1) = "${courtLetter}")`] : []),
        ...(input.case_type || derivative ? [] : [DERIVATIVE_EXCLUSION]),
        ...dateRangeFilters(dateFrom, dateTo),
      ];
      return buildPageQuery(prefixes, workCelexPattern, filters, keywordClause);
    };

    const joinedTitleFallbackSparql = (parsed: ParsedCase, keywordClause: string): string =>
      buildPageQuery(
        [],
        `?work cdm:resource_legal_id_celex ?celexNumber .\n  ${joinedTitleFallbackPattern(parsed)}`,
        [
          'FILTER(STRSTARTS(STR(?celexNumber), "6"))',
          `FILTER(SUBSTR(STR(?celexNumber), 6, 1) = "${parsed.court}")`,
          DERIVATIVE_EXCLUSION,
        ],
        keywordClause,
      );

    /**
     * Title arm on the full-text index, CELEX arm by the keyword's shape (#17, #105).
     * Its CELLAR lookups run only once the input has passed validation. The title arm
     * drops the unaccented spellings when they would take the page query past CELLAR's
     * request limit (#240).
     */
    const keywordClause = keywordInput
      ? await keywordMatchPattern(svc, keywordInput, ctx, (pattern) =>
          pageSparql(input.include_derivative, pattern),
        )
      : '';

    const bindings = await withTimeoutAlternative(
      ctx,
      narrowingHint,
      svc.queryWithContinuation(pageSparql(input.include_derivative, keywordClause), ctx),
    );

    /**
     * When a first page searched by case number alone (or beside its own court) returns
     * no primary record, run two bounded checks inside the call's shared SPARQL budget:
     * 1. Guarded English-title fallback (#219) for older joined cases lacking
     *    `cdm:case-law_joins_case_court` (e.g. `T-320/01` → `62001TJ0124`).
     * 2. Derivative re-query (#200) for a case CELLAR files only notices under — a case
     *    lodged and not yet decided (CELEX letter N) or closed by an order published
     *    only as a notice (letter B). When only the number can have emptied the page
     *    (no keyword, case_type, fact filter, or date bound, and court unset or own
     *    court), the re-query is the page an include_derivative call sends.
     */
    const fallsBack =
      caseNumber !== undefined &&
      input.offset === 0 &&
      !input.include_derivative &&
      (courtLetter === undefined || ownCourt) &&
      !keywordInput &&
      !input.case_type &&
      !memberState &&
      !input.procedure_type &&
      !input.outcome &&
      !subjectInput &&
      !dateFrom &&
      !dateTo;
    const titleRecheck =
      bindings.length === 0 && fallsBack && joinedCaseNumber
        ? await runOptionalFallback(
            svc,
            joinedTitleFallbackSparql(joinedCaseNumber, keywordClause),
            ctx,
          )
        : undefined;
    const joinedTitleRows =
      titleRecheck?.kind === 'rows' && titleRecheck.rows.length > 0 ? titleRecheck.rows : undefined;
    const recheck =
      bindings.length === 0 && !joinedTitleRows && fallsBack
        ? await runOptionalFallback(svc, pageSparql(true, keywordClause), ctx)
        : undefined;
    const derivativeRows =
      recheck?.kind === 'rows' && recheck.rows.length > 0 ? recheck.rows : undefined;
    const rows = joinedTitleRows ?? derivativeRows ?? bindings;
    const echo = derivativeRows ? { ...queryEcho, include_derivative: true } : queryEcho;
    ctx.log.info('Case law search', {
      caseNumber: input.case_number,
      celexFragment,
      keyword: input.keyword,
      court: input.court,
      caseType: input.case_type,
      memberState,
      procedureType: input.procedure_type,
      outcome: input.outcome,
      subjectConcepts: subjects?.concepts.length,
      resultCount: bindings.length,
      joinedTitleRecheck:
        titleRecheck &&
        (titleRecheck.kind === 'rows' ? titleRecheck.rows.length : titleRecheck.kind),
      derivativeRecheck: recheck && (recheck.kind === 'rows' ? recheck.rows.length : recheck.kind),
    });

    /**
     * Zero hits is an answer, not a failure (#112): an empty first page returns the
     * same shape as a page past the end, plus a notice naming the filters and how to
     * broaden them, each step on a filter the call set (#186), and, after the
     * case-number re-query, whether any derivative record is filed under the number.
     * A court naming the case number's own court is never offered for removal, since
     * it narrows nothing. A page past the end stays silent — the caller already has
     * rows. Each echoed value is bounded; query_echo keeps it whole.
     */
    const joinedTitleCheck =
      titleRecheck?.kind === 'unchecked'
        ? ' CELLAR did not answer the joined-case title check for older joined rulings; retry to check.'
        : '';

    if (rows.length === 0 && input.offset === 0) {
      const filterSummary = Object.entries(queryEcho)
        .map(([k, v]) => `${k}=${echoValue(String(v))}`)
        .join(', ');
      const derivativeCheck = !recheck
        ? ''
        : recheck.kind === 'unchecked'
          ? ' CELLAR did not answer whether derivative records are filed under the case number; call again with include_derivative=true to check.'
          : ' No derivative record (notice, abstract, summary, or corrigendum) is filed under the case number either.';
      const retried = (['keyword', 'case_number'] as const).filter((key) => input[key]?.trim());
      const removable = (['court', 'case_type'] as const).filter(
        (key) => input[key] && !(key === 'court' && ownCourt),
      );
      const steps = [
        ...(retried.length > 0 ? [`trying a different ${OR_LIST.format(retried)}`] : []),
        ...(dateFrom || dateTo ? ['expanding the date range'] : []),
        ...(removable.length > 0 ? [`removing ${OR_LIST.format(removable)}`] : []),
      ];
      const broaden = steps.length > 0 ? ` Broaden the search by ${OR_LIST.format(steps)}.` : '';
      const factFilters = (
        ['member_state', 'procedure_type', 'outcome', 'subject'] as const
      ).filter((key) => key in queryEcho);
      const [onlyFactFilter] = factFilters;
      // With no broadening step before it, the fact sentence opens the guidance.
      const drop = broaden ? ' Or drop' : ' Drop';
      const factHint =
        factFilters.length > 1
          ? `${drop} one of ${factFilters.join(', ')}: each matches only the cases CELLAR records its fact for.`
          : onlyFactFilter
            ? `${drop} ${onlyFactFilter}: it matches only the cases CELLAR records that fact for.`
            : '';
      // An unaccented keyword never folds up to an accented title (#240).
      const accents =
        keywordInput && isUnaccentedText(keywordInput)
          ? ' An unaccented keyword misses names spelled with accents: retry with the accented spelling if there is one (Österreichische Post, not Osterreichische Post).'
          : '';
      ctx.enrich.notice(
        `No case law records matched the search criteria (${filterSummary}).${joinedTitleCheck}${derivativeCheck}${broaden}${factHint}${accents}`,
      );
    }

    const { hasMore: rawHasMore, atWindowEnd } = readWindowedPage(
      rows.length,
      input.offset,
      pageLimit,
    );
    // Guarded English-title fallback (#219) runs at offset 0 only, so never emit a
    // dead-end next_offset when it overflows limit; disclose the cut instead.
    const joinedTitleOverflow = Boolean(joinedTitleRows) && rawHasMore;
    const hasMore = joinedTitleOverflow ? false : rawHasMore;
    const page = rows.slice(0, pageLimit);
    // A CELEX held by several works resolves to its canonical work (#97), in one
    // follow-up query for the page that also reads each work's types, ECLI, and
    // English titles (#146) — the alias match stays unbound inside the grouped
    // query above.
    const resolvedWorks = await resolveCelexWorkRows(
      svc,
      page.map((b) => CellarSparqlService.bindingValue(b, 'celex') ?? ''),
      ctx,
      CASE_WORK_COLUMNS,
    );
    /**
     * The case-law facts sit on the resolved work, never on its `do_not_index` copy
     * (#178), so they are read for the resolved works, in one more query: folded into
     * the resolution query above, each work's rows would multiply across its types,
     * titles, and every fact's values.
     */
    const facts = await fetchCaseLawFacts(
      svc,
      [...resolvedWorks.values()].map(({ work }) => work),
      CASE_LAW_FACTS,
      ctx,
    );
    const cases = page.map((b) => {
      const celexNumber = CellarSparqlService.bindingValue(b, 'celex') ?? '';
      const date = cellarDate(CellarSparqlService.bindingValue(b, 'docDate'));
      const resolved = resolvedWorks.get(celexNumber);
      /**
       * The page's CELEX came from the same triple the follow-up joins on, so a miss
       * means CELLAR changed between the two queries. The row is served as the search
       * found it, under the work it sampled, with no fields the follow-up would read.
       */
      if (!resolved) {
        return {
          work_uri: CellarSparqlService.bindingValue(b, 'pageWork') ?? '',
          celex_number: celexNumber,
          ...(date ? { date } : {}),
        };
      }
      const c: {
        work_uri: string;
        celex_number: string;
        ecli?: string;
        resource_type?: string;
        date?: string;
        title?: string;
        formation?: string;
        advocate_general?: string;
        display_title?: string;
        parties?: string;
        referring_court?: string;
        subject_matter?: string;
        case_reference?: string;
      } = { work_uri: resolved.work, celex_number: celexNumber };
      /**
       * Every field but the date is the resolved work's, so a row matches
       * eurlex_get_document. Its ECLI is its own, else the lowest any work of the
       * CELEX records, since the canonical work can carry none while a copy does
       * (#84, #117); its title the greatest of its English titles, else of any work's,
       * so an untitled canonical work keeps a copy's (#21). The date stays the page's,
       * the value the row was sorted on.
       */
      const ecli =
        columnValues(resolved.workRows, 'ecli')[0] ?? columnValues(resolved.celexRows, 'ecli')[0];
      if (ecli) c.ecli = ecli;
      const types = [...new Set(columnValues(resolved.workRows, 'type'))].join(' ');
      const resourceType = resolveResourceTypeLabels(types);
      if (resourceType) c.resource_type = resourceType;
      if (date) c.date = date;
      /**
       * Surface the parsed case-law segments, and the raw title only when the parse
       * is incomplete (#116). A complete parse places every segment in a field and
       * dates the title as the row is dated, so dropping the raw string loses nothing
       * while it would otherwise repeat the row; an incomplete one keeps it, so
       * nothing the fields miss is dropped (#40).
       */
      const title =
        columnValues(resolved.workRows, 'title').at(-1) ??
        columnValues(resolved.celexRows, 'title').at(-1);
      if (title) {
        const parsed = parseCaseLawTitle(title, date);
        if (!parsed.complete) c.title = title;
        if (parsed.formation) c.formation = parsed.formation;
        if (parsed.advocateGeneral) c.advocate_general = parsed.advocateGeneral;
        if (parsed.displayTitle) c.display_title = parsed.displayTitle;
        if (parsed.parties) c.parties = parsed.parties;
        if (parsed.referringCourt) c.referring_court = parsed.referringCourt;
        if (parsed.subjectMatter) c.subject_matter = parsed.subjectMatter;
        if (parsed.caseReference) c.case_reference = parsed.caseReference;
      }
      return { ...c, ...facts.get(resolved.work) };
    });

    // Derivative records served for a case number say why, and page on under include_derivative.
    const derivativeNotice = `${DERIVATIVE_PAGE_NOTICE}${joinedTitleCheck}`;
    if (joinedTitleOverflow) {
      // A higher limit is named only while one exists, so the recovery never loops.
      const higherLimit =
        pageLimit < maxPageLimit
          ? `Call again with a higher limit (up to ${maxPageLimit}) to see more of them.`
          : `No higher limit reaches more of them: ${maxPageLimit} is the per-call maximum.`;
      ctx.enrich.truncated({
        shown: cases.length,
        cap: pageLimit,
        guidance: `More joined-case records matched the English-title fallback beyond limit=${pageLimit}, and no later page continues this list (the English-title fallback runs at offset 0 only). ${higherLimit}`,
      });
    } else if (hasMore) {
      const next = `offset=${input.offset + pageLimit}`;
      ctx.enrich.truncated({
        shown: cases.length,
        cap: pageLimit,
        guidance: derivativeRows
          ? `${derivativeNotice} More records match beyond this page; call again with include_derivative=true and ${next}.`
          : `More cases match beyond this page; call again with ${next}.`,
      });
    } else if (derivativeRows) {
      ctx.enrich.notice(derivativeNotice);
    } else if (atWindowEnd) {
      // Rows run newest first, so the last row's date continues the search past the
      // window; cases of that date are read again.
      ctx.enrich.notice(
        `This page ends at row 10,000, the last row CELLAR sorts for one search, so no later page can be read and more cases may match. ${windowEndRoute('cases', cases.at(-1)?.date, dateFrom)}`,
      );
    }

    return {
      cases,
      total: cases.length,
      offset: input.offset,
      has_more: hasMore,
      ...(hasMore ? { next_offset: input.offset + pageLimit } : {}),
      query_echo: echo,
    };
  },

  format: (result) => {
    const lines: string[] = [
      `## CJEU/GC Case Law (${result.total} results, offset ${result.offset})\n`,
      `**Has more:** ${result.has_more}`,
    ];
    if (result.next_offset !== undefined) lines.push(`**Next offset:** ${result.next_offset}`);
    lines.push('');
    const echoEntries = Object.entries(result.query_echo);
    if (echoEntries.length > 0) {
      const filters = echoEntries.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(', ');
      lines.push(`*Filters: ${escapeMarkdownInline(filters)}*\n`);
    }
    const field = (label: string, value: string) => `**${label}:** ${escapeMarkdownInline(value)}`;
    for (const c of result.cases) {
      // Prefer the clean parsed display title; fall back to the raw title (already
      // clean for the plain, non-"#"-delimited titles that don't parse).
      const heading = c.display_title ?? c.title;
      lines.push(
        `### ${escapeMarkdownHeading(c.celex_number)}${heading ? ` — ${escapeMarkdownHeading(heading)}` : ''}`,
      );
      // A record CELLAR records as declared void no longer stands as given (#237), so the
      // rulings that did it lead the row.
      if (c.declared_void_by) {
        lines.push(
          field('Declared void (set aside or annulled) by', c.declared_void_by.join(', ')),
        );
      }
      if (c.date) lines.push(field('Date', c.date));
      if (c.ecli) lines.push(field('ECLI', c.ecli));
      if (c.resource_type) lines.push(field('Type', c.resource_type));
      if (c.formation) lines.push(field('Formation', c.formation));
      if (c.advocate_general) lines.push(field('Advocate General', c.advocate_general));
      // The heading already shows the parties when they are the display title.
      if (c.parties && c.parties !== heading) lines.push(field('Parties', c.parties));
      if (c.referring_court) lines.push(field('Referring court', c.referring_court));
      if (c.subject_matter) lines.push(field('Subject matter', c.subject_matter));
      if (c.case_reference) lines.push(field('Case reference', c.case_reference));
      if (c.countries) lines.push(field('Countries', c.countries.join(', ')));
      if (c.procedure_types) lines.push(field('Procedure types', c.procedure_types.join('; ')));
      if (c.subjects) lines.push(field('Subjects', c.subjects.join('; ')));
      if (c.procedure_languages) {
        lines.push(field('Procedure languages', c.procedure_languages.join(', ')));
      }
      if (c.appeals) lines.push(field('Appeals', c.appeals.join(', ')));
      if (c.confirmed_by) lines.push(field('Confirmed by', c.confirmed_by.join(', ')));
      // Raw CELLAR title, present only when the parsed fields miss part of it.
      if (c.title) lines.push(field('Full title', c.title));
      lines.push(field('Work URI', c.work_uri));
      lines.push('');
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
