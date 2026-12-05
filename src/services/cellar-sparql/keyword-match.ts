/**
 * @fileoverview The keyword graph pattern shared by eurlex_search_documents and
 * eurlex_get_cases: an English-title arm on the Virtuoso full-text index, plus a
 * CELEX arm chosen from the keyword's shape.
 * @module services/cellar-sparql/keyword-match
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { ENG_LANGUAGE_URI } from './cdm-labels.js';
import { CellarSparqlService } from './cellar-sparql-service.js';
import { CELEX_PATTERN, celexLiteral, escapeSparqlLiteral } from './eli-resolution.js';
import { SOURCE_CELEX_MAX_LENGTH } from './relation-traversal.js';
import { queryRequestChunks } from './request-chunks.js';
import { sparqlRequestBytes } from './sparql-request-body.js';

/** Every character a CELEX holds — the charset of {@link CELEX_PATTERN}. */
const CELEX_CHARSET = /^[0-9A-Z()/_-]+$/;

/**
 * Highest sibling ordinal a whole-CELEX keyword reaches, for both the numbered
 * `(nn)` form and the corrigendum `R(nn)` form. A live survey of every sector-3 and
 * sector-6 CELEX (2026-09-25) found sector-6 `(nn)` up to `(20)` and `R(nn)` at
 * `R(01)` only; sector 3 runs `R(nn)` to `R(30)` and `(nn)` to `(61)`, with under
 * 1% of its corrigenda and 8% of its numbered siblings past 20.
 */
const MAX_SIBLING_ORDINAL = 20;

/**
 * Case-law suffixes CELLAR files beside a record and beside each numbered sibling:
 * judicial information notice, abstract, summary, and extract. The first three are
 * derivative types eurlex_get_cases admits only under include_derivative; an `_EXT`
 * extract is a primary record.
 */
const RECORD_SUFFIXES = ['_INF', '_RES', '_SUM', '_EXT'] as const;

/**
 * The type codes of each CELEX sector: the letters between the year and the number,
 * from every CELEX in CELLAR shaped `{sector}{year}{letters}…` (live, 2026-09-25).
 * A fragment that opens with letters is completed with the codes ending in them
 * ({@link celexFragmentRoute}), so a code CELLAR adds later is reached only once it
 * is listed here.
 */
export const CELEX_TYPE_CODES = {
  '0': 'A B C D E F G H J L M ME N O P Q R S T W X XC XG Y'.split(' '),
  '1': [
    ...'A AN AR B BN C D DNA DNB E EN F G H HN I IN J JN K KN L LN LR M MA MB MC MD'.split(' '),
    ...'ME MF MG MH MI MJ MK ML MM MN MO MP MQ MR MS N NN P R S SA SAFI SAN SP SPN'.split(' '),
    ...'SPR T TN TR U V VN W X XA XB XC'.split(' '),
  ],
  '2': 'A D P X XC'.split(' '),
  '3': 'A B C D E F G H J K L M O Q R S X Y'.split(' '),
  '4': 'A D X Y Z'.split(' '),
  '5': [
    ...'AA AB AC AE AG AK AP AR AS AT BC BP DC DMA DP DSA EC FC GC HB IE IG IP IR'.split(' '),
    ...'JC KG M PC SA SC TA XA XB XC XE XG XK XP XR XX'.split(' '),
  ],
  '6': 'CA CB CC CD CG CJ CN CO CP CS CT CU CV CX FA FB FJ FN FO TA TB TC TJ TN TO TT'.split(' '),
  '7': 'D F L R'.split(' '),
  '8': [
    ...'AT BE BG CH CY CZ DE DK EE EL ES ET FI FR HR HU IE IS IT LT LU LV MT NL NO'.split(' '),
    ...'PL PT RO SE SI SK SL UK XI XX'.split(' '),
  ],
  '9': 'E H O'.split(' '),
  C: [],
  E: 'A C G J P X'.split(' '),
} as const satisfies Record<string, readonly string[]>;

/** A CELEX sector: the character every CELEX opens with. */
export type CelexSector = keyof typeof CELEX_TYPE_CODES;

/**
 * The twelve sector characters, `0`–`9`, `C`, `E`, in that order: every CELEX in
 * CELLAR opens with one of them, and no other (1,137,777 values, 2026-11-09).
 */
export const CELEX_SECTORS = Object.keys(CELEX_TYPE_CODES) as readonly CelexSector[];

/**
 * Earliest year a CELEX carries after its sector character. A live check of the
 * index hits (2026-09-25) found no sector-and-year prefix in 1900–1950, nor any
 * past the current year.
 */
export const FIRST_CELEX_YEAR = 1951;

/**
 * Fewest characters a full-text prefix term may hold before its `*`. CELLAR rejects a
 * shorter one with Virtuoso error FT370, "Wildcard word needs at least 4 leading
 * characters" (live, 2026-09-25).
 */
const MIN_PREFIX_TERM_LENGTH = 4;

/**
 * Most raw UTF-8 bytes a partial CELEX arm carries into the page query with every
 * prefix term its route gives; a longer one is first narrowed to the terms some CELEX
 * holding the keyword starts ({@link fragmentTerms}). Every page query carries the arm
 * once. Around it under `application/sparql-query` (#214), the largest typed
 * `eurlex_search_documents` (`PROP` with `include_consolidated` and dates) sends 4,124
 * bytes, so this budget stays well within CELLAR's 8,192-byte request limit. It admits
 * the two-letter case-law fragments, one sector of type codes (`CJ0362`), and the
 * year-led ones (`2016R0679`), which keep the page query they had; a fragment completed
 * through type codes of several sectors (`R0679`, `C0001`) is narrowed.
 */
const FRAGMENT_ARM_MAX_BYTES = 2048;

/**
 * The keyword reduced to letters, digits, and single spaces: the phrase the title
 * arm quotes for `bif:contains`, which it cannot break out of. Empty when the
 * keyword holds no letter or digit — then no title matches it, and no CELEX either,
 * since every CELEX holds a four-digit year — so callers reject such a keyword
 * before building a query.
 */
export function keywordTitlePhrase(keyword: string): string {
  return keyword
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The graph pattern binding `?work` to the works a keyword matches. The keyword
 * must hold a letter or digit ({@link keywordTitlePhrase} non-empty).
 *
 * The title arm drives the match off the `bif:contains` full-text index (issue #17).
 * The CELEX arm depends on the uppercased keyword, since CELLAR stores CELEX in
 * upper case (#105):
 *
 * - **None** when the keyword has no digit or a character outside `[0-9A-Z()/_-]`.
 *   Every CELEX opens with a sector character and a four-digit year, so a digit-free
 *   keyword could only hit type letters or suffixes (`R`, `PC`) across the whole
 *   corpus, and a keyword with any other character is in no CELEX at all.
 * - **Exact** when some work carries the keyword as its whole CELEX: the typed
 *   literals of that CELEX and of each sibling in {@link celexFamily} some work
 *   carries, each an index lookup, plus the corrigenda that
 *   `cdm:resource_legal_corrects_resource_legal` links to the CELEX. Whether the
 *   keyword is whole is CELLAR's answer, not the pattern's: `02016R0679` and
 *   `72014L0056` are CELEX-shaped prefixes of real values that no work carries. A
 *   keyword longer than {@link SOURCE_CELEX_MAX_LENGTH}, which no work carries, is
 *   not looked up.
 * - **Partial** otherwise, routed by {@link celexFragmentRoute} (#123): prefix terms
 *   on the full-text index CELLAR keeps on CELEX literals, then a confirming
 *   substring test on the narrowed literals, so a partial CELEX (`2016R0679`,
 *   `R0679`) still reaches its consolidated versions from index hits, and a C-sector
 *   `[C/]{year}/{number}` fragment (`2024/01469`) is reached on its number word (#137).
 *   A route whose terms pass {@link FRAGMENT_ARM_MAX_BYTES} (`R0679`, `J0131`) keeps
 *   only the terms a CELEX holding the keyword starts, or no CELEX arm when none
 *   holds it ({@link fragmentTerms}). A fragment opening with letters no type code
 *   ends in, with letters not followed by a digit (`R(01)`), or with a year and `/`
 *   and fewer than four number characters (`2017/111`), keeps the substring test of
 *   every CELEX literal; one opening mid-year or mid-number (`016R0679`, `0679`), or
 *   a bare year, gets no CELEX arm and matches titles only.
 *
 * The family lookup and a fragment's term lookup are the CELLAR calls made here, each
 * split across requests within CELLAR's request limit ({@link queryRequestChunks}). A
 * failure of any request, cancellation included, fails the call rather than falling
 * back to another arm.
 */
export async function keywordMatchPattern(
  svc: Pick<CellarSparqlService, 'query'>,
  keyword: string,
  ctx: Context,
): Promise<string> {
  const titleArm = `{
    ?kwExpr cdm:expression_title ?kwTitle .
    ?kwTitle bif:contains "'${keywordTitlePhrase(keyword)}'" .
    ?kwExpr cdm:expression_uses_language <${ENG_LANGUAGE_URI}> .
    ?kwExpr cdm:expression_belongs_to_work ?work .
  }`;
  const celexArm = await celexKeywordArm(svc, keyword, ctx);
  return celexArm ? `${titleArm} UNION {\n    ${celexArm}\n  }` : titleArm;
}

/**
 * A CELEX followed by the siblings CELLAR files under longer CELEX that begin with
 * it: numbered `(01)`–`(20)`, corrigenda `R(01)`–`R(20)`, and the `_INF`, `_RES`,
 * `_SUM`, and `_EXT` records of the CELEX and of each numbered sibling. Before #105
 * a whole-CELEX keyword reached these through the substring scan; the bounded list
 * reaches them by index lookups instead — `62023CO0097` its `(01)` and `(02)`
 * orders, `32016R0679` its `R(01)`–`R(03)`. Longer forms (`(21)`, `R(21)`, a
 * corrigendum of a numbered sibling) are left out.
 */
function celexFamily(celex: string): string[] {
  const ordinals = Array.from(
    { length: MAX_SIBLING_ORDINAL },
    (_, i) => `(${String(i + 1).padStart(2, '0')})`,
  );
  return [
    celex,
    ...ordinals.map((ordinal) => `${celex}${ordinal}`),
    ...ordinals.map((ordinal) => `${celex}R${ordinal}`),
    ...['', ...ordinals].flatMap((ordinal) =>
      RECORD_SUFFIXES.map((suffix) => `${celex}${ordinal}${suffix}`),
    ),
  ];
}

async function celexKeywordArm(
  svc: Pick<CellarSparqlService, 'query'>,
  keyword: string,
  ctx: Context,
): Promise<string> {
  const upper = keyword.toUpperCase();
  if (!/\d/.test(upper) || !CELEX_CHARSET.test(upper)) return '';

  if (upper.length <= SOURCE_CELEX_MAX_LENGTH && CELEX_PATTERN.test(upper)) {
    const carried = await queryRequestChunks(
      svc,
      celexFamily(upper),
      (members) => `SELECT DISTINCT ?kwCelex WHERE {
  VALUES ?kwCelex { ${members.map(celexLiteral).join(' ')} }
  ?kwWork cdm:resource_legal_id_celex ?kwCelex .
}`,
      ctx,
    );
    const carriedCelex = carried.flatMap(
      (b) => CellarSparqlService.bindingValue(b, 'kwCelex') ?? [],
    );
    if (carriedCelex.includes(upper)) {
      return `{ VALUES ?kwCelex { ${carriedCelex.map(celexLiteral).join(' ')} }
      ?work cdm:resource_legal_id_celex ?kwCelex . }
    UNION
    { ?kwBase cdm:resource_legal_id_celex ${celexLiteral(upper)} .
      ?work cdm:resource_legal_corrects_resource_legal ?kwBase . }`;
    }
  }

  const route = celexFragmentRoute(upper);
  switch (route.kind) {
    case 'titles':
      return '';
    case 'scan':
      return `?work cdm:resource_legal_id_celex ?kwCelex .
    FILTER(CONTAINS(STR(?kwCelex), "${escapeSparqlLiteral(upper)}"))`;
    case 'index': {
      const terms = await fragmentTerms(svc, upper, route.terms, ctx);
      return terms.length > 0 ? indexArm(upper, terms) : '';
    }
  }
}

/** The CELEX arm of a partial keyword reached through the CELEX full-text index. */
function indexArm(upperKeyword: string, terms: readonly string[]): string {
  return `?work cdm:resource_legal_id_celex ?kwCelex .
    ${celexPrefixMatch('?kwCelex', upperKeyword, terms)}`;
}

/**
 * The prefix terms the page query carries for a partial keyword on the `index` route:
 * all of `terms` when their arm fits {@link FRAGMENT_ARM_MAX_BYTES}; otherwise the
 * ones that start a CELEX holding the keyword, which reach every CELEX all of `terms`
 * reach. A keyword longer than {@link SOURCE_CELEX_MAX_LENGTH} is in no CELEX, so it is
 * not looked up.
 *
 * Every term of a route over that budget is the keyword's leading `[0-9A-Z]` run
 * behind a head: a sector, a year, and the type-code letters before the run's own, or
 * no head for the run of a `C`/`E`-and-year fragment, itself a term. A term only ever
 * starts a CELEX, never a later word of it: no CELEX in CELLAR has a word after a
 * separator opening with a sector digit, a year, and a letter, or with `C` or `E` and a
 * year (live, 2026-11-17). The run first occurs in a CELEX right after the head of the
 * term reaching it, since the run opens with its letters and a digit, which cannot
 * start inside a head. So the lookups, `terms` split across requests within CELLAR's
 * limit, ask for the distinct text before the run in each CELEX they reach: one row per
 * term reaching a CELEX, where a row per CELEX had no bound (one lookup of a
 * two-character fragment, 61,650 CELEX under 133 heads, 2026-11-17). A term is live
 * when its head is among them. The head is read before the run, not the whole keyword,
 * since the page query's confirming test, not its terms, holds the rest of the keyword:
 * `R0679-2016` reaches `02016R0679-20160504` under `02016R0679`.
 */
async function fragmentTerms(
  svc: Pick<CellarSparqlService, 'query'>,
  upperKeyword: string,
  terms: readonly string[],
  ctx: Context,
): Promise<readonly string[]> {
  const armBytes = sparqlRequestBytes(indexArm(upperKeyword, terms)) - sparqlRequestBytes('');
  if (armBytes <= FRAGMENT_ARM_MAX_BYTES) return terms;
  if (upperKeyword.length > SOURCE_CELEX_MAX_LENGTH) return [];

  const run = /^[0-9A-Z]*/.exec(upperKeyword)?.[0] ?? '';
  const head = `(STRBEFORE(STR(?kwCelex), "${escapeSparqlLiteral(run)}") AS ?kwHead)`;
  // Single-digit-tail head lookups (`R0`, `C0`, `J0`, `L0`, `R0-2016`) scan tens of
  // thousands of CELEX and legitimately run 14–50 s, so cutting them at 20 s aborts
  // working queries and double-sends them (#215).
  const singleDigitTail = /^[A-Z]+\d$/.test(run);
  const rows = await queryRequestChunks(
    svc,
    terms,
    (chunk) => `SELECT DISTINCT ${head} WHERE {
  ?kwWork cdm:resource_legal_id_celex ?kwCelex .
  ${celexPrefixMatch('?kwCelex', upperKeyword, chunk)}
}`,
    ctx,
    singleDigitTail ? { resendStalled: false } : undefined,
  );
  const heads = new Set(
    rows.flatMap((row) => CellarSparqlService.bindingValue(row, 'kwHead') ?? []),
  );
  return terms.filter((term) => heads.has(term.slice(0, term.length - run.length)));
}

/**
 * Narrows `variable`, a bound CELEX literal, to the literals holding `upperValue`:
 * the `terms` from {@link celexFragmentRoute} on the CELEX full-text index, then the
 * confirming substring test those index hits need (#123). `upperValue` is matched
 * case-sensitively, since CELLAR stores CELEX in upper case.
 */
export function celexPrefixMatch(
  variable: `?${string}`,
  upperValue: string,
  terms: readonly string[],
): string {
  return `${celexPrefixTerms(variable, terms)}
    FILTER(CONTAINS(STR(${variable}), "${escapeSparqlLiteral(upperValue)}"))`;
}

/**
 * Binds `variable`, a CELEX literal, to the literals with a word starting with one
 * of `terms` on the CELEX full-text index. Each term must be `[0-9A-Z]` built from
 * validated input, at least {@link MIN_PREFIX_TERM_LENGTH} characters, and the hits
 * need a confirming filter, since the index splits words at `/`, `-`, and `_`.
 */
export function celexPrefixTerms(variable: `?${string}`, terms: readonly string[]): string {
  return `${variable} bif:contains "${terms.map((term) => `'${term}*'`).join(' OR ')}" .`;
}

/**
 * How a partial CELEX keyword reaches the CELEX it is part of:
 *
 * - `index`: full-text prefix terms, one of which starts a word of every CELEX
 *   holding it, for {@link celexPrefixMatch};
 * - `scan`: no completion is known, so a substring test of every CELEX literal;
 * - `titles`: it opens mid-year or mid-number, or is a bare year, where no index
 *   route reaches, and matches titles only.
 */
export type CelexFragmentRoute =
  | { kind: 'index'; terms: string[] }
  | { kind: 'scan' }
  | { kind: 'titles' };

/**
 * Routes a partial CELEX keyword by its leading run of `[0-9A-Z]` (#123). The index
 * does not split a word between digits and letters, so `'2016R0679*'` matches
 * nothing: a term must open where a CELEX word opens, as `{sector}{year}{type code}`
 * does. Every term is that run behind a sector character, a year, and a type code
 * from {@link CELEX_TYPE_CODES}, or the `[0-9A-Z]` run after a year's `/`, so no
 * character a caller typed outside such a run reaches the full-text expression, and
 * the run cannot break out of its quotes. A year is {@link FIRST_CELEX_YEAR} through
 * next year.
 *
 * - Five digits (`02016R0679`): the run itself, a sector digit and a year. The index
 *   also splits words at `-`, so `20160504` reaches the consolidations of that date.
 * - `C` or `E` and a year (`C2006`, `E2003C0097`): the run itself, and the run read
 *   as type letters followed by the number, since `51973PC2017` holds `C2017`.
 * - A year and a letter (`2016R0679`): the run behind each sector.
 * - A year and `/`, alone or behind `C/` (`2024/01469`, `C/2024/0146`, #137): the
 *   `[0-9A-Z]` run after the `/`, the number word. Only the C-sector forms
 *   `C/2024/01469` and `C2017/111/07` hold a `/`, and the index splits words at it,
 *   so every CELEX holding the fragment has a word starting with its number word.
 *   `scan` when that word is shorter than {@link MIN_PREFIX_TERM_LENGTH} (`2017/111`,
 *   `2024/`), and `titles` when four digits before a bare `/` are no year.
 * - Letters and a digit (`R0679`, `CJ0362`, `J0131`, `C0097`): the run behind every
 *   sector, year, and type code ending in those letters, so `J0131` reaches
 *   `62013CJ0131`; `scan` when no type code ends in them.
 * - Letters and anything else (`R(01)`, `ROU_202405`, `C/24`): `scan`.
 * - Anything else (`016R0679`, `0679`, `0679R`, `9999R0679`, a bare year `2016`):
 *   `titles`. Four digits that are no year sit mid-number (`31979R0679R(01)`).
 *
 * Four digits that are a year are read as one, so a number followed by letters
 * (`32005R1998R(01)` for `1998R`) is not reached, nor a letter run after the number
 * (`31962D0241P1331` for `P1331`). The index also splits words at `_`, `/`, and `-`,
 * so a term can hit a suffix or a date; the caller's confirming substring test drops
 * those.
 */
export function celexFragmentRoute(upperKeyword: string): CelexFragmentRoute {
  const run = /^[0-9A-Z]*/.exec(upperKeyword)?.[0] ?? '';
  const lastYear = new Date().getUTCFullYear() + 1;
  const isYear = (digits: string) =>
    Number(digits) >= FIRST_CELEX_YEAR && Number(digits) <= lastYear;

  if (/^\d{5}/.test(run)) return { kind: 'index', terms: [run] };
  const sectorYear = /^[CE](\d{4})/.exec(run);
  if (sectorYear && isYear(sectorYear[1] ?? '')) {
    return { kind: 'index', terms: [run, ...typeCodeTerms(run, lastYear)] };
  }
  const yearLetter = /^(\d{4})[A-Z]/.exec(run);
  if (yearLetter) {
    return isYear(yearLetter[1] ?? '')
      ? { kind: 'index', terms: CELEX_SECTORS.map((sector) => `${sector}${run}`) }
      : { kind: 'titles' };
  }
  const slashed = /^(C\/)?(\d{4})\/([0-9A-Z]*)/.exec(upperKeyword);
  if (slashed) {
    const [, sectorPrefix, year = '', numberWord = ''] = slashed;
    if (!sectorPrefix && !isYear(year)) return { kind: 'titles' };
    return numberWord.length >= MIN_PREFIX_TERM_LENGTH
      ? { kind: 'index', terms: [numberWord] }
      : { kind: 'scan' };
  }
  if (/^[A-Z]+\d/.test(run)) {
    const terms = typeCodeTerms(run, lastYear);
    return terms.length > 0 ? { kind: 'index', terms } : { kind: 'scan' };
  }
  return /^[A-Z]/.test(run) ? { kind: 'scan' } : { kind: 'titles' };
}

/**
 * `run`, whose leading letters end a type code, behind every sector, year, and type
 * code ending in those letters.
 */
function typeCodeTerms(run: string, lastYear: number): string[] {
  const letters = /^[A-Z]+/.exec(run)?.[0] ?? '';
  const tail = run.slice(letters.length);
  const years = Array.from(
    { length: lastYear - FIRST_CELEX_YEAR + 1 },
    (_, i) => FIRST_CELEX_YEAR + i,
  );
  return CELEX_SECTORS.flatMap((sector) =>
    CELEX_TYPE_CODES[sector]
      .filter((code) => code.endsWith(letters))
      .flatMap((code) => years.map((year) => `${sector}${year}${code}${tail}`)),
  );
}
