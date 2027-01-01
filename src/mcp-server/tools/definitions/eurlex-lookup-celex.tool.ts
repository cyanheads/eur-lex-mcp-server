/**
 * @fileoverview eurlex_lookup_celex — Resolve an EU legal citation (CELEX number, ELI URI, ECLI, OJ citation, Official Journal reference, Commission document number, procedure reference, or treaty-article citation) to a canonical CELLAR work.
 * @module mcp-server/tools/definitions/eurlex-lookup-celex
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { echoValue } from '@/mcp-server/tools/echo-value.js';
import { enumInput } from '@/mcp-server/tools/enum-input.js';
import { renderNoticeBlockquote } from '@/mcp-server/tools/markdown-render.js';
import { nonBlankText } from '@/mcp-server/tools/non-blank-text.js';
import { OR_LIST, withTimeoutAlternative } from '@/mcp-server/tools/timeout-alternative.js';
import {
  DERIVATIVE_RESOURCE_TYPES,
  ENG_LANGUAGE_URI,
  resolveResourceTypeLabels,
} from '@/services/cellar-sparql/cdm-labels.js';
import { SOURCE_CELEX_MAX_LENGTH } from '@/services/cellar-sparql/cellar-read.js';
import {
  CellarSparqlService,
  getCellarSparqlService,
} from '@/services/cellar-sparql/cellar-sparql-service.js';
import {
  CELEX_PATTERN,
  CONS_TEXT_RESOURCE_TYPE_URI,
  celexAliasUri,
  celexLiteral,
  deriveCelexFromEli,
  eliMatchesNotice,
  escapeSparqlLiteral,
  extractCelex,
  isEliUri,
  isPrefixedCaseNumber,
  isSafeSparqlIri,
  normalizeCelex,
  normalizeEli,
  resolveEliToWork,
} from '@/services/cellar-sparql/eli-resolution.js';
import { findHeldCelex, type HeldCelex } from '@/services/cellar-sparql/held-celex.js';
import {
  IN_FORCE_PATTERNS,
  IN_FORCE_VARIABLES,
  readFutureEnd,
  readInForce,
} from '@/services/cellar-sparql/in-force.js';
import {
  FIRST_CELEX_YEAR,
  isCelexYear,
  lastCelexYear,
} from '@/services/cellar-sparql/keyword-match.js';
import { fetchNationalDecisions } from '@/services/cellar-sparql/national-decisions.js';
import {
  type OjReference,
  type OjResolution,
  parseOjReference,
  resolveOjReference,
} from '@/services/cellar-sparql/oj-reference.js';
import {
  type PreparatoryReference,
  type PreparatoryResolution,
  parsePreparatoryReference,
  preparatoryLabel,
  resolvePreparatoryReference,
} from '@/services/cellar-sparql/preparatory-reference.js';
import {
  currentTreatyArticleCelex,
  isConsolidatedCelex,
  type LisbonTreaty,
} from '@/services/cellar-sparql/relation-traversal.js';
import { cellarDate, UNDATED_PLACEHOLDER } from '@/services/cellar-sparql/sort-window.js';
import type { SparqlBinding } from '@/services/cellar-sparql/types.js';
import {
  COPY_COLUMNS,
  canonicalAliasPattern,
  checkCopy,
  columnValues,
  combineUncheckedDisclosures,
  isCanonicalRow,
  PARTIAL_METADATA_NOTICE,
  type PerWorkColumns,
  resolveCelexViaNotice,
  resolvedWorkRows,
  selectedCopy,
  verifyNoticeWork,
} from '@/services/cellar-sparql/work-resolution.js';
import { getEurLexContentService } from '@/services/eurlex-content/eurlex-content-service.js';

/**
 * Detect CELEX number format, using the same structural floor the CELEX-typed
 * inputs elsewhere validate against. The former local pattern opened on `[1-9]`,
 * so it excluded sector 0 and a consolidated CELEX such as
 * `02016R0679-20160504` was detected as neither CELEX nor ELI under
 * identifier_type "auto".
 */
function isCelex(identifier: string): boolean {
  return CELEX_PATTERN.test(identifier.trim());
}

/** The identifier_type members: a forced lookup branch, or auto-detection. */
const IDENTIFIER_TYPES = ['celex', 'eli', 'ecli', 'national_file_number', 'auto'] as const;

/** The lookup branch an identifier takes. */
type LookupType = Exclude<(typeof IDENTIFIER_TYPES)[number], 'auto'>;

/** Detect an ECLI by its scheme prefix, in any letter case. */
function isEcli(identifier: string): boolean {
  return /^ecli:/i.test(identifier.trim());
}

function detectIdentifierType(identifier: string): LookupType | null {
  if (isEcli(identifier)) return 'ecli';
  if (isCelex(identifier)) return 'celex';
  if (isEliUri(identifier)) return 'eli';
  return null;
}

/**
 * The canonical form of a pasted citation (#147), for the lookup branch it will
 * take: a forced type normalizes as that type; under auto, a wrapped CELEX
 * (`CELEX:` prefix, EUR-Lex URL, `resource/celex` alias) and an ELI in any accepted
 * form are recognized first, and a bare value is uppercased only when it then reads
 * as a CELEX and holds a digit — `CELEX_PATTERN` admits an all-letter word, so
 * `privacy` must stay as given and keep raising ambiguous_identifier.
 */
function normalizeIdentifier(identifier: string, identifierType: LookupType | 'auto'): string {
  switch (identifierType) {
    case 'celex':
      return normalizeCelex(identifier);
    case 'eli':
      return normalizeEli(identifier);
    case 'ecli':
    case 'national_file_number':
      return identifier;
  }
  const celex = extractCelex(identifier);
  if (celex) return celex;
  const eli = normalizeEli(identifier);
  if (isEliUri(eli)) return eli;
  if (isEcli(identifier)) return identifier;
  const upper = identifier.toUpperCase();
  return /\d/.test(identifier) && isCelex(upper) ? upper : identifier;
}

/**
 * The act-type word of an OJ citation, first occurrence. The two-word forms come
 * first, so "Framework Decision" is never read as a plain Decision.
 */
const CITATION_ACT_TYPE =
  /\b(framework\s+decision|joint\s+action|common\s+position|definitive\s+adoption|final\s+adoption|regulation|directive|decision|recommendation)\b/i;

/** Only after the EU readers decline. Bare numbers and shorthand cases are
 * ambiguous, and a malformed EU citation stays a local validation error. */
function resemblesFileNumber(value: string): boolean {
  return (
    /\p{L}/u.test(value) &&
    /\d/.test(value) &&
    /[ .:/]/.test(value) &&
    !CITATION_ACT_TYPE.test(value) &&
    !/\b(?:art|articles?|oj|o\.j|recommendations|budget|eurovoc|celex|https?)\b|^(?:(?:com|swd|sec|join)\b|C\(|AT\.|\d+\/\d+\/[A-Z]{2})/i.test(
      value,
    ) &&
    !/^[0-9A-Z]{6,}\.$/i.test(value)
  );
}

/** One domain an OJ citation names, any case; each name precedes the names it starts with. */
const CITATION_DOMAIN = '(?:Euratom|ECSC|CFSP|EEC|JHA|EC|EU)';

/**
 * The domains of an act adopted under one Treaty or several (#224): one to four,
 * joined by commas with or without a space on either side, in any order —
 * `EU, Euratom`, `EC,ECSC,Euratom`, `EEC, Euratom , ECSC`, as CELLAR's titles write
 * them. A comma is required, so a space between two names never splits one run of
 * whitespace two ways.
 */
const CITATION_DOMAIN_LIST = String.raw`${CITATION_DOMAIN}(?:\s*,\s*${CITATION_DOMAIN}){0,3}`;

/** Older budgets put their OJ number before the act type (#246). */
const HISTORICAL_BUDGET = new RegExp(
  String.raw`^(\d{2}|\d{4})/(\d{1,4})/${CITATION_DOMAIN_LIST}\s*[:#-]\s*(?:definitive|final)\s+adoption(?:\s+of\s.*|\s*\(OJ\s[^()]*\))?$`,
  'i',
);

/**
 * What follows the act type: an optional `(domains)`, its closing parenthesis
 * optionally after a space (`(EU, Euratom )`, as consolidated texts' titles write
 * it), an optional `No` marker, the two numbers, an optional `/domains` suffix, and
 * optionally either the ` of …` that opens the act's full title or the act's
 * parenthesized OJ reference (`Directive 95/46/EC (OJ L 281, 23.11.1995, p. 31)`,
 * #171), whose content is not read: the citation already names one act. Anything
 * else after the numbers — a second citation, a word in the domain list that names
 * no domain, a stray character — leaves the citation unparsed. The reference's
 * `[^()]*` stops at the first parenthesis, the domain lists are bounded, and the
 * pattern is anchored, so an input it rejects fails in a linear pass.
 */
const CITATION_NUMBERS = new RegExp(
  String.raw`^\s*(?:\((${CITATION_DOMAIN_LIST})\s*\)\s*)?(No\.?\s*)?(\d{1,4})/(\d{1,4})(?:/(${CITATION_DOMAIN_LIST}))?(?:\s+of\s.*|\s*\(OJ\s[^()]*\))?$`,
  'i',
);

/**
 * CELEX type letter per act type; a Decision can be `S` or `B` and a sole-ECSC
 * Recommendation is `K` (with `H` as alternative when read year first — see
 * {@link citationCelex}).
 */
const CITATION_TYPE_LETTER: Record<string, string> = {
  regulation: 'R',
  directive: 'L',
  decision: 'D',
  recommendation: 'H',
  'framework decision': 'F',
  'joint action': 'E',
  'common position': 'E',
  'definitive adoption': 'B',
  'final adoption': 'B',
};

/** The CELEX an OJ citation names. */
interface CitedCelex {
  /**
   * Other filings in priority order. For Decisions, English self-citations distinguish
   * the same numbers used for different acts (#244, #245); for year-first sole-ECSC
   * Recommendations, CELLAR files four 1990–1994 acts under H instead of K (#279).
   */
  alternatives?: readonly string[];
  celex: string;
  /**
   * When true, falling back from `celex` to `alternatives[0]` requires the English
   * title to confirm a number-first ECSC Decision (#245).
   */
  confirmDecisionFallback?: boolean;
  /**
   * The sentence naming the number read as the year, when the two numbers were read
   * in the order opposite to the one the `No` marker sets (#234); both the found and
   * the miss notice carry it.
   */
  swap?: string;
  /**
   * The last of `alternatives` for a Decision read year first: the CELEX under type B,
   * CELLAR's type for budget acts (#232). Served, it carries a notice.
   */
  typeB?: string;
}

/**
 * Whether an OJ citation's number names a year a CELEX carries: two digits read as
 * 19YY and four as written, from {@link FIRST_CELEX_YEAR} through next year; one or
 * three digits never.
 */
function namesCelexYear(digits: string): boolean {
  const year =
    digits.length === 2 ? 1900 + Number(digits) : digits.length === 4 ? Number(digits) : Number.NaN;
  return isCelexYear(year);
}

/**
 * The CELEX an OJ citation names, or undefined when the identifier is no citation
 * this tool parses (#114). A citation carrying its act type and year maps one-to-one
 * to `3{year}{letter}{number}`, the number zero-padded to four digits:
 *
 * - `No` before the numbers means number/year (`Regulation (EC) No 1049/2001`, the
 *   form used before 2015); without it the order is year/number (`Directive
 *   95/46/EC`, `Regulation (EU) 2016/679`). The marker sets the order unless its year
 *   slot names no year a CELEX carries ({@link namesCelexYear}) while the other number
 *   names one: then the two swap and `swap` says so (#234). ECSC Decisions are cited
 *   number first without `No` (`2030/82/ECSC`, as CELLAR's own title writes it),
 *   acts after 2015 with it (`Regulation (EU) No 2019/2088`), and older acts without
 *   it (`Regulation 17/62`). No CELEX year falls outside that range, so the swap
 *   replaces only readings that name no act. Where both numbers can be years, or
 *   neither can, the marker decides: `No 596/2014` and `2015/596` are two different
 *   acts, and `No 2019/2020` reads 32020R2019 even though CELLAR holds 32019R2020.
 * - A two-digit year is 19YY.
 * - The act type sets the letter, whatever its domains (`Regulation (EU, Euratom)
 *   2024/2509` → 32024R2509, `Decision 94/1/EC, ECSC` → 31994D0001), except a
 *   Decision naming ECSC read number first, or naming ECSC alone read year first
 *   (#224) — the order the numbers are read in, after any swap. Read number first, a
 *   Decision naming ECSC is `S`, alone or beside another domain (`Decision No
 *   3632/93/ECSC` → 31993S3632, `Commission Decision (EEC) No 1981/78/ECSC` →
 *   31978S1981, as CELLAR's own title writes it, `Commission Decision 2514/76/ECSC`
 *   → 31976S2514). Read year first, CELLAR files a sole-ECSC Decision `D` but for a
 *   few `S` with no `D` twin (`73/287/ECSC` → 31973S0287), and an `S` of the same
 *   numbers can be another act (31980S0257 is Decision 257/80/ECSC, not 80/257/ECSC,
 *   which is 31980D0257), so it names `D` with `S` as the alternative (`Commission
 *   Decision No 2002/938/ECSC` → 32002D0938).
 * - A Decision read year first names, last, its CELEX under type `B` (#232), where
 *   CELLAR files European Parliament budget decisions (discharge, closure of
 *   accounts) cited as ordinary Decisions: `Decision (EU, Euratom) 2017/1615` →
 *   32017B1615, and `Decision 2002/448/ECSC` → 32002B0448 after `D` and `S`. A held
 *   `D` or `S` wins unless the titles identify a number-first D and year-first B.
 *   Read number first, a Decision names no `B`: CELLAR's titles
 *   cite type-B Decisions year first.
 * - A number-first ECSC Decision falls back to D only on its own title's evidence.
 *   Final and Definitive adoption name a budget directly, without a Decision fallback.
 * - A Recommendation names `H` (`Commission Recommendation 2003/361/EC` →
 *   32003H0361, `Council Recommendation 75/436/Euratom, ECSC, EEC` → 31975H0436),
 *   except one whose sole domain is ECSC (#279): CELLAR files ECSC Recommendations
 *   under `K` (`Commission Recommendation No 3018/79/ECSC` → 31979K3018,
 *   `Commission Recommendation 77/329/ECSC` → 31977K0329), apart from four
 *   year-first 1990–1994 acts filed under `H` with no `K` twin (`91/141/ECSC` →
 *   31991H0141), so a year-first sole-ECSC Recommendation names `K` with `H` as its
 *   alternative.
 * - An institution or an Implementing/Delegated qualifier before the act type
 *   changes nothing, so only letters and spaces may precede it.
 *
 * A citation without its act type is not parsed: `95/46/EC` is both Directive
 * 31995L0046 and Commission Decision 31995D0046. Nor is one without a year
 * (`Regulation No 17`).
 *
 * One trailing period, the end of the sentence a citation was copied from
 * (`Directive 95/46/EC.`), is dropped here and nowhere earlier (#172): a CELEX, ELI,
 * or ECLI is detected before this runs and keeps its period, since a national ECLI's
 * ordinal may contain dots.
 */
function citationCelex(identifier: string): CitedCelex | undefined {
  const citation = identifier.endsWith('.') ? identifier.slice(0, -1) : identifier;
  const budget = HISTORICAL_BUDGET.exec(citation);
  if (budget) {
    const [, year = '', number = ''] = budget;
    return { celex: `3${year.length === 2 ? '19' : ''}${year}B${number.padStart(4, '0')}` };
  }
  const actType = CITATION_ACT_TYPE.exec(citation);
  if (!actType || !/^[\p{L}\s]*$/u.test(citation.slice(0, actType.index))) return undefined;
  const numbers = CITATION_NUMBERS.exec(citation.slice(actType.index + actType[0].length));
  if (!numbers) return undefined;
  const [, domainsBefore, numberMarker, first = '', second = '', domainsAfter] = numbers;
  const [markedYear, markedNumber] = numberMarker ? [second, first] : [first, second];
  const swapped = !namesCelexYear(markedYear) && namesCelexYear(markedNumber);
  const [yearText, number] = swapped ? [markedNumber, markedYear] : [markedYear, markedNumber];
  if (yearText.length !== 2 && yearText.length !== 4) return undefined;
  const year = yearText.length === 2 ? `19${yearText}` : yearText;
  const type = actType[1]?.toLowerCase().replace(/\s+/g, ' ') ?? '';
  const letter = CITATION_TYPE_LETTER[type];
  if (!letter) return undefined;
  const celex = (typeLetter: string) => `3${year}${typeLetter}${number.padStart(4, '0')}`;
  const domains = new Set(
    [domainsBefore, domainsAfter].flatMap(
      (list) => list?.split(',').map((domain) => domain.trim().toUpperCase()) ?? [],
    ),
  );
  // The numbers are read year first when the marker and the swap agree: no `No` and no swap, or both.
  const yearFirst = swapped === Boolean(numberMarker);
  const asYear = (digits: string) => (digits.length === 2 ? `${digits} (19${digits})` : digits);
  const reading: Pick<CitedCelex, 'swap'> = swapped
    ? {
        swap: `Read ${asYear(yearText)} as the year and ${number} as the number: ${asYear(number)} names no year from ${FIRST_CELEX_YEAR} to ${lastCelexYear()}.`,
      }
    : {};
  const soleEcsc = domains.size === 1 && domains.has('ECSC');
  if (type === 'recommendation') {
    if (!soleEcsc) return { celex: celex(letter), ...reading };
    return yearFirst
      ? { celex: celex('K'), alternatives: [celex('H')], ...reading }
      : { celex: celex('K'), ...reading };
  }
  if (type !== 'decision') return { celex: celex(letter), ...reading };
  if (!yearFirst)
    return domains.has('ECSC')
      ? {
          celex: celex('S'),
          alternatives: [celex('D')],
          confirmDecisionFallback: true,
          ...reading,
        }
      : { celex: celex(letter), ...reading };
  const typeB = celex('B');
  return {
    celex: celex(letter),
    alternatives: soleEcsc ? [celex('S'), typeB] : [typeB],
    typeB,
    ...reading,
  };
}

/** Match only the opening citation of a Decision, never another act named in its subject. */
const NUMBER_FIRST_DECISION = new RegExp(
  String.raw`^(?:(?:Commission|Council|European\s+Parliament)\s+)?Decision\s+(?:\((${CITATION_DOMAIN_LIST})\)\s+)?No\.?\s*(\d{1,4})/(\d{2}|\d{4})(?:/(${CITATION_DOMAIN_LIST}))?(?=\s+of\b|$)`,
  'i',
);
const YEAR_FIRST_DECISION = new RegExp(
  String.raw`^(\d{2}|\d{4})/(\d{1,4})/${CITATION_DOMAIN_LIST}\s*:\s*Decision\b`,
  'i',
);

function sameNumbers(celex: string, year: string, number: string): boolean {
  return (
    (year.length === 2 ? `19${year}` : year) === celex.slice(1, 5) &&
    number.padStart(4, '0') === celex.slice(6)
  );
}

/** Only a number-first ECSC citation may use a D in place of its missing S. */
function numberFirstTitle(celex: string, title: string, requireEcsc: boolean): boolean {
  const match = NUMBER_FIRST_DECISION.exec(title);
  if (!match) return false;
  const [, before = '', number = '', year = '', after = ''] = match;
  return (
    sameNumbers(celex, year, number) &&
    (!requireEcsc || /\bECSC\b/i.test(before) || /\bECSC\b/i.test(after))
  );
}

function yearFirstTitle(celex: string, title: string): boolean {
  const match = YEAR_FIRST_DECISION.exec(title);
  return !!match && sameNumbers(celex, match[1] ?? '', match[2] ?? '');
}

/**
 * A treaty-article citation, its whitespace collapsed and one closing period dropped:
 * `Article`, `Art.`, or `Art`, a number from 1 to 999, up to three parenthesized
 * paragraph or point designators, then the treaty, optionally after `of` or `of the`;
 * or a treaty abbreviation first (`TFEU Article 102`). Groups: the number and treaty
 * of the article-first form, then the abbreviation and number of the
 * abbreviation-first form. Anchored, with every quantifier bounded, so a value fails
 * within its first characters however long it is.
 */
const TREATY_ARTICLE_CITATION =
  /^(?:(?:article|art\.?) ?([1-9]\d{0,2})(?: ?\([0-9a-z]{1,4}\)){0,3} (?:of (?:the )?)?(tfeu|teu|cfreu|cfr|treaty on the functioning of the european union|treaty on european union|charter(?: of fundamental rights(?: of the european union)?)?)|(tfeu|teu|cfreu|cfr) (?:article|art\.?) ?([1-9]\d{0,2})(?: ?\([0-9a-z]{1,4}\)){0,3})$/i;

/** The treaty each name or abbreviation {@link TREATY_ARTICLE_CITATION} reads names, keyed in lower case. */
const TREATY_BY_NAME = new Map<string, LisbonTreaty>([
  ['tfeu', 'E'],
  ['treaty on the functioning of the european union', 'E'],
  ['teu', 'M'],
  ['treaty on european union', 'M'],
  ['cfr', 'P'],
  ['cfreu', 'P'],
  ['charter', 'P'],
  ['charter of fundamental rights', 'P'],
  ['charter of fundamental rights of the european union', 'P'],
]);

/** Each treaty's name, for the notice of an article CELLAR does not hold. */
const TREATY_TITLE: Record<LisbonTreaty, string> = {
  E: 'Treaty on the Functioning of the European Union (TFEU)',
  M: 'Treaty on European Union (TEU)',
  P: 'Charter of Fundamental Rights of the European Union',
};

/** The article a treaty-article citation names, and that article's CELEX. */
interface TreatyArticle {
  article: number;
  celex: string;
  treaty: LisbonTreaty;
}

/**
 * The article a treaty-article citation names (#207), or undefined when the identifier
 * is none. The CELEX is that article in the current consolidated version of the TFEU,
 * the TEU, or the Charter of Fundamental Rights; a paragraph or point designator is
 * dropped, since CELLAR files no work below the article. Pre-Lisbon numbering
 * (`Article 82 EC`) is not read: Amsterdam and Lisbon each renumbered the articles
 * (Article 86 EEC became 82 EC, then 102 TFEU).
 */
function citedTreatyArticle(identifier: string): TreatyArticle | undefined {
  const value = identifier.trim().replace(/\s+/g, ' ');
  const match = TREATY_ARTICLE_CITATION.exec(value.endsWith('.') ? value.slice(0, -1) : value);
  if (!match) return;
  const [, number = '', name = '', abbreviation = '', abbreviatedNumber = ''] = match;
  const treaty = TREATY_BY_NAME.get((name || abbreviation).toLowerCase());
  if (!treaty) return;
  const article = Number(number || abbreviatedNumber);
  return { article, treaty, celex: currentTreatyArticleCelex(treaty, article) };
}

/** The identifier a miss notice names: the CELEX, ELI, or ECLI looked up. */
const IDENTIFIER_LABEL = { celex: 'CELEX', eli: 'ELI', ecli: 'ECLI' } as const;

/** Why an OJ reference matched nothing, for its miss notice. */
function ojMissReason(
  reference: OjReference,
  resolution: Exclude<OjResolution, { kind: 'one' | 'several' }>,
): string {
  const subject = reference.kind === 'act' ? 'act' : 'issue';
  switch (resolution.kind) {
    case 'not_held':
      return reference.kind === 'act'
        ? 'CELLAR holds no act under that number'
        : 'CELLAR holds no such issue';
    case 'other_date':
      return resolution.publishedOn
        ? `that ${subject} was published on ${resolution.publishedOn}, not on the date cited`
        : `no ${subject} it can name was published on the date cited`;
    case 'no_act_on_page':
      return 'no act with a CELEX starts on that page of the issue';
  }
}

/**
 * The notice of an OJ reference that names no single act (#170): the CELEX of each
 * act starting on the cited page, or why nothing matched — no such issue or act, a
 * cited date that is not its publication date, or no act starting on that page.
 */
function ojReferenceNotice(
  citation: string,
  reference: OjReference,
  resolution: Exclude<OjResolution, { kind: 'one' }>,
): string {
  const quoted = `"${echoValue(citation)}"`;
  if (resolution.kind === 'several') {
    return `OJ reference ${quoted} names the first page of ${resolution.celex.length} acts: ${resolution.celex.join(', ')}. Pass the CELEX of the one you want here or to eurlex_get_document.`;
  }
  return `No CELLAR work matches OJ reference ${quoted}: ${ojMissReason(reference, resolution)}. An OJ reference resolves when it names the issue, its publication date, and the first page of an act (e.g. "OJ L 119, 4.5.2016, p. 1"), or an act-by-act number (e.g. "OJ L, 2024/1689, 12.7.2024"). To find the act by title words, use eurlex_search_documents with keyword.`;
}

/**
 * The notice of a Commission document number or procedure reference that names no
 * single act (#179): the CELEX of each work or initiating act, the acts a procedure
 * with no initiating act produced (#190), or why nothing matched. The canonical
 * reading is named when it differs from the citation.
 */
function preparatoryNotice(
  citation: string,
  reference: PreparatoryReference,
  resolution: Exclude<PreparatoryResolution, { kind: 'one' }>,
): string {
  const label = preparatoryLabel(reference);
  const quoted = `"${echoValue(citation)}"${label === citation ? '' : ` (read as ${label})`}`;
  const document = reference.kind === 'document';
  if (resolution.kind === 'several') {
    return `${document ? 'Commission document' : 'Procedure'} ${quoted} names ${resolution.celex.length} ${document ? 'works' : 'initiating acts'}: ${resolution.celex.join(', ')}. Pass the CELEX of the one you want here or to eurlex_get_document.`;
  }
  if (resolution.kind === 'no_initiating_act' && resolution.produced.length > 0) {
    const { produced } = resolution;
    return produced.length === 1
      ? `No initiating act with a CELEX is recorded for procedure ${quoted}; it produced ${produced[0]}. Pass that CELEX here or to eurlex_get_document.`
      : `No initiating act with a CELEX is recorded for procedure ${quoted}; it produced ${produced.length} acts: ${produced.join(', ')}. Pass the CELEX of the one you want here or to eurlex_get_document.`;
  }
  const reason =
    resolution.kind === 'no_initiating_act'
      ? 'CELLAR records no initiating act with a CELEX for that procedure'
      : document
        ? 'CELLAR holds no work under that number'
        : 'this CELLAR response contains no matching dossier. Procedure metadata may be incomplete, so retry later';
  return `No CELLAR work matches ${document ? 'Commission document' : 'procedure'} ${quoted}: ${reason}. A Commission document resolves when it names its series (COM, SEC, SWD, or JOIN), year, and number (e.g. "COM(2021) 206 final"), and a procedure reference when it names its year, number, and type (e.g. "2021/0106(COD)"). To find the act by title words, use eurlex_search_documents with keyword.`;
}

/**
 * The English expression title of `?work` (#202), read as the `eurlex://document`
 * resource and search rows read it. Titles live on expressions, not works.
 */
const ENGLISH_TITLE_PATTERN = `OPTIONAL {
    ?expr cdm:expression_belongs_to_work ?work .
    ?expr cdm:expression_uses_language <${ENG_LANGUAGE_URI}> .
    ?expr cdm:expression_title ?title .
  }`;

/**
 * ECLI lookup query. CELLAR stores `cdm:case-law_ecli` as an `xsd:string`-typed
 * literal, so the match is a typed exact join — an untyped literal matches nothing,
 * and a `STR()` comparison scans. `literals` must be pre-escaped; each becomes one
 * typed candidate, and `?ecli` reports which one a row matched. `?canonicalAlias`
 * marks each row's work that carries its CELEX alias (#97).
 */
function buildEcliQuery(literals: readonly string[]): string {
  const values = literals.map((literal) => `"${literal}"^^xsd:string`).join(' ');
  return `
SELECT ?work ?celexNumber ?type ?date ?ecli ?canonicalAlias ?title ${IN_FORCE_VARIABLES.join(' ')} WHERE {
  VALUES ?ecli { ${values} }
  ?work cdm:case-law_ecli ?ecli .
  ?work cdm:resource_legal_id_celex ?celexNumber .
  ${canonicalAliasPattern('?celexNumber')}
  OPTIONAL { ?work cdm:work_has_resource-type ?type . }
  OPTIONAL { ?work cdm:work_date_document ?date . }
  ${ENGLISH_TITLE_PATTERN}
  ${IN_FORCE_PATTERNS.join('\n  ')}
}`;
}

/**
 * CELEX lookup query: every work holding the CELEX, bound back to ?celexNumber so
 * every branch projects the same row shape, with `?canonicalAlias` on the work the
 * CELEX resolves to (#97). A work answers one row per combination of its types,
 * ECLIs, English titles and qualifying end dates. The identifiers bound the
 * query. A row limit could drop the latest end or the canonical work.
 *
 * With `alternatives` (#224, #232), `VALUES` binds ?celexNumber to each CELEX in
 * order, so every row names the CELEX its work holds and one request answers for all.
 */
function buildCelexQuery(celex: string, alternatives: readonly string[] = []): string {
  const literal = celexLiteral(celex);
  const several = alternatives.length > 0;
  if (!several && isConsolidatedCelex(celex)) {
    const aliasUri = celexAliasUri(celex);
    const safeAlias = isSafeSparqlIri(aliasUri) ? aliasUri : undefined;
    const match = safeAlias
      ? `{
    SELECT DISTINCT ?work ?canonicalAlias WHERE {
      {
        ?work cdm:resource_legal_id_celex ${literal} .
        ${canonicalAliasPattern(literal)}
      }
      UNION
      {
        ?work <http://www.w3.org/2002/07/owl#sameAs> <${safeAlias}> ;
          cdm:act_consolidated_date ?_consDateCheck .
        BIND(<${safeAlias}> AS ?canonicalAlias)
      }
    }
  }
  BIND(${literal} AS ?celexNumber)`
      : `?work cdm:resource_legal_id_celex ${literal} .
  BIND(${literal} AS ?celexNumber)
  ${canonicalAliasPattern(literal)}`;
    return `
SELECT DISTINCT ?work ?celexNumber ?type ?date ?consDate ?ecli ?canonicalAlias ?title ${IN_FORCE_VARIABLES.join(' ')} WHERE {
  ${match}
  OPTIONAL { ?work cdm:act_consolidated_date ?consDate . }
  OPTIONAL { ?work cdm:work_has_resource-type ?type . }
  OPTIONAL { ?work cdm:work_date_document ?date . }
  OPTIONAL { ?work cdm:case-law_ecli ?ecli . }
  ${ENGLISH_TITLE_PATTERN}
  ${IN_FORCE_PATTERNS.join('\n  ')}
}`;
  }
  const match = several
    ? `VALUES ?celexNumber { ${[celex, ...alternatives].map((c) => celexLiteral(c)).join(' ')} }
  ?work cdm:resource_legal_id_celex ?celexNumber .`
    : `?work cdm:resource_legal_id_celex ${literal} .
  BIND(${literal} AS ?celexNumber)`;
  const checkCopy = celex.length <= SOURCE_CELEX_MAX_LENGTH;
  return `
SELECT ?work ?celexNumber ?type ?date ?ecli ?canonicalAlias ?title ${IN_FORCE_VARIABLES.join(' ')}${checkCopy ? ' ?doNotIndex' : ''} WHERE {
  ${match}
  ${canonicalAliasPattern(several ? '?celexNumber' : literal)}${checkCopy ? COPY_COLUMNS.patterns[0] : ''}
  OPTIONAL { ?work cdm:work_has_resource-type ?type . }
  OPTIONAL { ?work cdm:work_date_document ?date . }
  OPTIONAL { ?work cdm:case-law_ecli ?ecli . }
  ${ENGLISH_TITLE_PATTERN}
  ${IN_FORCE_PATTERNS.join('\n  ')}
}`;
}

const DERIVATIVE_TYPES: ReadonlySet<string> = new Set(DERIVATIVE_RESOURCE_TYPES);

/**
 * Pick the CELEX an ECLI resolves to, returning that CELEX's rows. One ECLI can reach
 * several works: works sharing one CELEX, `_RES`/`_SUM` siblings that repeat their
 * parent's ECLI, an `_EXT` extract, or the separate CELEX of a joined AG opinion. Rows
 * matching the caller's exact spelling win over rows reached only through the
 * uppercase form; CELEX numbers carrying a derivative type are then set aside, and the
 * lowest CELEX left wins (#84). A derivative record is chosen only when the ECLI
 * reaches nothing else, so an ECLI CELLAR holds never reads as absent.
 */
function selectEcliCelexRows(bindings: SparqlBinding[], exactEcli: string): SparqlBinding[] {
  const value = (b: SparqlBinding, field: string) => CellarSparqlService.bindingValue(b, field);
  const exact = bindings.filter((b) => value(b, 'ecli') === exactEcli);
  const pool = exact.length > 0 ? exact : bindings;
  const derivativeCelex = new Set(
    pool
      .filter((b) => DERIVATIVE_TYPES.has(value(b, 'type') ?? ''))
      .map((b) => value(b, 'celexNumber')),
  );
  const primary = pool.filter((b) => !derivativeCelex.has(value(b, 'celexNumber')));
  const candidates = primary.length > 0 ? primary : pool;
  const celex = (b: SparqlBinding) => value(b, 'celexNumber') ?? '';
  const [lowest] = candidates.map(celex).sort();
  return candidates.filter((b) => celex(b) === lowest);
}

/**
 * Metadata columns read in the same Step 2 `<workUri>` SPARQL verification query on
 * a CELEX or ELI miss so fallback costs zero extra SPARQL round trips (#296).
 */
const LOOKUP_PER_WORK_COLUMNS: PerWorkColumns = {
  variables: ['?type', '?date', '?consDate', '?ecli', '?title', ...IN_FORCE_VARIABLES],
  patterns: [
    'OPTIONAL { ?work cdm:work_has_resource-type ?type . }',
    'OPTIONAL { ?work cdm:work_date_document ?date . }',
    'OPTIONAL { ?work cdm:act_consolidated_date ?consDate . }',
    'OPTIONAL { ?work cdm:case-law_ecli ?ecli . }',
    ENGLISH_TITLE_PATTERN,
    ...IN_FORCE_PATTERNS,
  ],
};

/**
 * The `sparql_timeout` recovery's next move at a step only a form other than a
 * CELEX takes — resolving an ELI, an ECLI, an OJ reference, a document number, or
 * a procedure. The CELEX query itself, which a CELEX and an OJ citation run alone,
 * keeps the contract recovery, so no caller is offered the form it sent (#177).
 */
const CELEX_LOOKUP_ALTERNATIVE =
  'When you know its CELEX, pass it with identifier_type "celex" for a single exact-match query.';

export const eurlex_lookup_celex = tool('eurlex_lookup_celex', {
  title: 'Resolve EU Legal Citation',
  description:
    'Resolve an exact national court file number (I ZR 186/17) or an EU legal citation — a CELEX number, ELI URI, ECLI, an OJ citation naming its act type and year (e.g. "Regulation (EU) 2016/679", "Directive 95/46/EC"), an Official Journal reference naming its issue, date, and first page (e.g. "OJ L 119, 4.5.2016, p. 1"), a Commission document number (e.g. "COM(2021) 206 final", also SEC, SWD, JOIN), an interinstitutional procedure reference (e.g. "2021/0106(COD)", resolved to the act that initiated it), or a treaty-article citation naming one article of the TFEU, the TEU, or the Charter of Fundamental Rights (e.g. "Article 102 TFEU", "Article 47 of the Charter", resolved to that article in the current consolidated version) — to its canonical CELLAR work, confirming it exists before you fetch or traverse it. Returns the work URI, confirmed CELEX number, document type, date, English title, whether the act is in force where CELLAR flags it, and the ECLI of a case that carries one. A CELEX that CELLAR holds under several works resolves to the one the EUR-Lex content resolver serves. An ECLI shared by several records (a judgment and its abstract or extract, or a joined AG opinion) resolves to the primary record with the lowest CELEX. An OJ reference whose first page starts several acts, a document number CELLAR holds in several parts, and a procedure with several initiating acts return found false, the notice naming each CELEX; a procedure with no initiating act returns found false, the notice naming the CELEX of each act it produced.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    identifier: nonBlankText(
      'identifier must be the citation to resolve, not empty or whitespace only.',
    ).describe(
      'The exact national court file number (I ZR 186/17, case and punctuation preserved) or EU legal citation to resolve. Use identifier_type "national_file_number" for a bare number or a spelling that could be a CELEX or case number. EU forms: a CELEX number (e.g. 32016R0679), a work-level ELI URI (e.g. http://data.europa.eu/eli/reg/2016/679, with or without the /oj suffix), an ECLI (e.g. ECLI:EU:C:2014:317), or an OJ citation that names its act type and year, resolved to the CELEX it names under identifier_type "auto": Regulation (EU) 2016/679, Regulation (EC) No 1049/2001, Directive 95/46/EC, Decision No 1313/2013/EU, Council Framework Decision 2002/584/JHA, Council Joint Action 2008/124/CFSP, Common Position 2003/444/CFSP, Commission Recommendation 2003/361/EC, Recommendation (EU) 2021/1086, Commission Recommendation No 3018/79/ECSC (a sole-ECSC Recommendation resolves under type K, with year-first forms falling back to H; multi-domain and other Recommendations resolve under type H). Final adoption and Definitive adoption name budgets directly (Definitive adoption (EU, Euratom) 2018/251 or 82/49/ECSC, EEC, Euratom: Final Adoption). An act adopted under several Treaties names up to four domains joined by commas, before or after the numbers: Regulation (EU, Euratom) 2024/2509, Decision 2014/335/EU, Euratom. "No" before the numbers means number/year, otherwise year/number; a two-digit year is 19YY. When that order would read as the year a number that names no year from 1951 through next year (one or three digits never do) and the other number names one, the two swap and the notice names the number read as the year: Regulation (EU) No 2019/2088, Commission Decision 2514/76/ECSC, and Regulation (EC) 1/2003 resolve to 32019R2088, 31976S2514, and 32003R0001. A Decision read year first that CELLAR holds under neither type D nor, for one naming ECSC alone, S resolves to the work it files under type B, its type for budget acts, with a notice saying so: Decision (EU, Euratom) 2017/1615 resolves to 32017B1615. A year-first Decision also takes B when its English title gives the cited year first and the D title gives the number first. A number-first ECSC Decision takes S, falling back to D only if its title confirms the number-first ECSC citation. A citation without its act type (95/46/EC) or year (Regulation No 17) is not parsed; one followed by its parenthesized OJ reference (Directive 95/46/EC (OJ L 281, 23.11.1995, p. 31)) or by the period closing a sentence resolves as the citation. An Official Journal reference resolves, also under "auto", to the act starting on the page it cites: OJ L 281, 23.11.1995, p. 31 (also "of 23.11.1995", a page range, a class letter as in OJ L 42I, OJ C, and before 1968 the series-less OJ 13, 21.2.1962, p. 204/62), the year-first OJ 1995 L 281, p. 31 or [1995] OJ L281/31, and the act-by-act OJ L, 2024/1689, 12.7.2024 or OJ C, C/2024/2664, 29.4.2024; the spellings OJ No L 281, O.J. L 281, a spaced date (23. 11. 1995), pp. 1-88, and OJ L 2024/1689 without its comma are read too, and the cited date must be the publication date. A reference without its year or first page (OJ L 281, OJ L 119/1) is not parsed. A Commission document number resolves, also under "auto", to the work carrying it: COM(2021) 206 final, also COM(2021)206, COM/2021/206, or COM (2021) 0206, final/2 for its second version, a two-digit year read as 19YY (COM(90) 314 final), and SEC, SWD, and JOIN numbers; a Commission decision number (C(2021) 4500 final) is not read. An interinstitutional procedure reference resolves to the act that initiated the procedure: 2021/0106(COD), also 2021/106 (COD) or 2021/0106/COD; one without its type (2021/0106) is not read. A treaty-article citation resolves, also under "auto", to that article in the current consolidated TFEU, TEU, or Charter of Fundamental Rights: Article 102 TFEU, also Art. 102 TFEU, Art 102 TFEU, or TFEU Article 102; Article 4(3) TEU, its paragraph and point designators dropped; Article 102 of the Treaty on the Functioning of the European Union; Article 6 of the Treaty on European Union; and Article 47 of the Charter, also Article 47 CFR, CFREU, or of the Charter of Fundamental Rights. Several articles (Articles 101 and 102 TFEU), text after the treaty (Article 267 TFEU, third paragraph), and pre-Lisbon numbering (Art 82 EC, Article 6 EU) are not read. A CELEX is also read in lowercase, after a CELEX: prefix, from a EUR-Lex page URL carrying uri=CELEX:… (e.g. https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:32016R0679), or from a publications.europa.eu/resource/celex/ URI; an ELI over https, on the eur-lex.europa.eu host, without a scheme, with a trailing slash, or with a language segment after /oj or a date (…/oj/eng). A case number (C-131/12) names several records rather than one work and returns found false with a pointer to eurlex_get_cases.',
    ),
    identifier_type: enumInput(
      IDENTIFIER_TYPES,
      z
        .enum(IDENTIFIER_TYPES)
        .default('auto')
        .describe(
          'Format of the identifier. "national_file_number" forces an exact national court file number lookup (including digits alone or CELEX-shaped values). Under "auto", a file number containing letters and digits with spaces or punctuation is tried after EU citations. "auto" detects a CELEX, an ELI URI, an ECLI (by its ECLI: prefix, in any letter case), an OJ citation, an Official Journal reference, a Commission document number, a procedure reference, or a treaty-article citation; "celex", "eli", or "ecli" forces that lookup. An OJ citation or reference, a Commission document number, a procedure reference, and a treaty-article citation are recognized only under "auto".',
        ),
    ),
  }),
  /*
   * The names callers guess for identifier, including the sibling tools' celex_number
   * (#194); tools/list still advertises identifier alone. The framework case-folds a
   * key onto a declared input, never onto an alias, so celexNumber is declared too.
   */
  inputAliases: {
    celex: 'identifier',
    celex_number: 'identifier',
    celexNumber: 'identifier',
    citation: 'identifier',
    reference: 'identifier',
    query: 'identifier',
  },
  output: z.object({
    found: z
      .boolean()
      .describe(
        'True if resolved to one CELLAR work; false if a valid CELEX, ELI, ECLI, OJ citation/reference, Commission doc, procedure, case number, treaty-article citation or national file number matched none or multiple works (details in notice).',
      ),
    work_uri: z
      .string()
      .optional()
      .describe('Canonical CELLAR work URI; absent when found is false.'),
    celex_number: z
      .string()
      .optional()
      .describe('Confirmed CELEX number; absent when found is false.'),
    countries: z
      .array(z.string())
      .optional()
      .describe('Originating country codes (alpha-3) of a national decision, where recorded.'),
    ecli: z
      .string()
      .optional()
      .describe(
        'Case ECLI (e.g. "ECLI:EU:C:2014:317"); absent for non-case works or if unrecorded.',
      ),
    resource_type: z
      .string()
      .optional()
      .describe(
        'Document type label(s), comma-separated (code fallback if unlabelled); absent if unrecorded.',
      ),
    date: z
      .string()
      .optional()
      .describe(`Document date (YYYY-MM-DD); absent if unrecorded or ${UNDATED_PLACEHOLDER}.`),
    in_force: z
      .boolean()
      .optional()
      .describe(
        'Whether the act (or consolidated base act) is in force; false includes repealed, expired, or not yet in force. Absent when unrecorded; absent does not mean false.',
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
        'English title ("#"-separated for case law), falling back to the recorded work title for national decisions. Absent if unrecorded.',
      ),
  }),

  // A miss is a result, not an error: found false plus a notice on both surfaces.
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Optional runtime note explaining misses, disambiguation candidates, or citation resolution caveats; absent on plain matches.',
      ),
  },
  enrichmentTrailer: { notice: { render: (notice) => renderNoticeBlockquote(String(notice)) } },

  errors: [
    {
      reason: 'ambiguous_identifier',
      code: JsonRpcErrorCode.ValidationError,
      when: 'identifier_type is "auto" and identifier matches no CELEX, ELI, ECLI, case number, OJ citation/reference, Commission doc, procedure, treaty-article citation or recognized national file number.',
      recovery:
        'Pass a CELEX (32016R0679), an ELI URI (http://data.europa.eu/eli/reg/2016/679), an ECLI (ECLI:EU:C:2014:317), an OJ citation with its act type and year ("Regulation (EU) 2016/679", "Directive 95/46/EC", "Recommendation 2003/361/EC"), an OJ reference with its issue, date, and first page ("OJ L 119, 4.5.2016, p. 1"), a Commission document number ("COM(2021) 206 final"), a procedure reference ("2021/0106(COD)"), or one treaty article ("Article 102 TFEU", "Article 47 of the Charter"), or an exact national court file number ("I ZR 186/17"); to find an act by title words, use eurlex_search_documents with keyword.',
    },
    {
      reason: 'sparql_error',
      code: JsonRpcErrorCode.ValidationError,
      when: 'CELLAR rejected the lookup query.',
      recovery:
        'Pass the identifier in another of its forms (its bare CELEX in place of an ELI, ECLI, or OJ citation), or set identifier_type to the form it is.',
      thrownBy: 'service',
    },
    {
      reason: 'sparql_timeout',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Lookup exceeded time budget (retryable) or CELLAR cost limit (not retryable).',
      recovery:
        "When the error is retryable, look the identifier up again shortly: whether the lookup finishes inside its time budget turns on CELLAR's response time, not on the identifier.",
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
      when: "Lookup query exceeds CELLAR's 8,192 bytes limit (overlong identifier).",
      recovery:
        "Pass the identifier as its citation writes it: no CELEX, ECLI, or ELI is long enough to reach CELLAR's 8,192-byte request limit, so a value this long names no work.",
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const svc = getCellarSparqlService();
    const citation = input.identifier;

    // A prefixed case number is never a CELEX and names several records (the
    // judgment, the AG opinion, orders), so no single work answers it (#147).
    if (input.identifier_type !== 'national_file_number' && isPrefixedCaseNumber(citation)) {
      ctx.enrich.notice(
        `"${echoValue(citation)}" is a case number, which names every record filed under the case (the judgment, the Advocate General's opinion, orders) rather than one work. List them with eurlex_get_cases case_number, then pass the CELEX of the record you want here or to eurlex_get_document.`,
      );
      return { found: false };
    }

    let identifier = normalizeIdentifier(citation, input.identifier_type);
    let effectiveType: LookupType;
    let treatyArticle: TreatyArticle | undefined;
    // Alternative filings checked together, with title evidence on Decision collisions (#244, #245, #279).
    let alternativeCelex: readonly string[] = [];
    let confirmDecisionFallback = false;
    let unconfirmedDecision: string | undefined;
    // The type-B one among them, served with a notice (#232).
    let typeBCelex: string | undefined;
    // The sentence an OJ citation read in the order opposite to its marker's carries into either notice (#234).
    let citationSwap: string | undefined;

    if (input.identifier_type === 'auto') {
      /**
       * A Commission document number or procedure reference is read first, on the
       * citation as given (#179): `COM(2021)206` and `2021/0106(COD)` also fit the
       * CELEX charset, but no CELEX opens with COM, SEC, SWD, or JOIN, or with four
       * digits and a slash. A `CELEX:`-prefixed value is never read here, so it
       * stays a CELEX lookup.
       */
      const preparatory = parsePreparatoryReference(citation);
      const detected = preparatory ? null : detectIdentifierType(identifier);
      // An OJ citation resolves through the CELEX branch, under the CELEX it names.
      const citedCelex = preparatory || detected ? undefined : citationCelex(identifier);
      // An OJ reference is tried last: every pattern opens on `OJ` (or `O.J.`, `[1995] OJ`), which no other form starts with.
      const ojReference =
        preparatory || detected || citedCelex ? undefined : parseOjReference(identifier);
      // A treaty-article citation opens on Article, Art, or a treaty abbreviation, which no form above reads (#207).
      treatyArticle =
        preparatory || detected || citedCelex || ojReference
          ? undefined
          : citedTreatyArticle(citation);
      if (preparatory) {
        // One CELEX resolves through the CELEX branch; several, or none, is a result.
        const resolution = await withTimeoutAlternative(
          ctx,
          CELEX_LOOKUP_ALTERNATIVE,
          resolvePreparatoryReference(svc, preparatory, ctx),
        );
        if (resolution.kind !== 'one') {
          ctx.log.info('Preparatory reference lookup', {
            citation,
            resolution: resolution.kind,
          });
          ctx.enrich.notice(preparatoryNotice(citation, preparatory, resolution));
          return { found: false };
        }
        effectiveType = 'celex';
        identifier = resolution.celex;
      } else if (detected) {
        effectiveType = detected;
      } else if (citedCelex) {
        effectiveType = 'celex';
        identifier = citedCelex.celex;
        alternativeCelex = citedCelex.alternatives ?? [];
        confirmDecisionFallback = citedCelex.confirmDecisionFallback ?? false;
        typeBCelex = citedCelex.typeB;
        citationSwap = citedCelex.swap;
      } else if (ojReference) {
        /**
         * One act on the cited page resolves through the CELEX branch, so the output
         * is that CELEX lookup's; several, or none, is a result naming what CELLAR
         * holds (#170).
         */
        const resolution = await withTimeoutAlternative(
          ctx,
          CELEX_LOOKUP_ALTERNATIVE,
          resolveOjReference(svc, ojReference, ctx),
        );
        if (resolution.kind !== 'one') {
          ctx.log.info('OJ reference lookup', { citation, resolution: resolution.kind });
          ctx.enrich.notice(ojReferenceNotice(citation, ojReference, resolution));
          return { found: false };
        }
        effectiveType = 'celex';
        identifier = resolution.celex;
      } else if (treatyArticle) {
        // The article's CELEX resolves through the CELEX branch, as an OJ citation's does.
        effectiveType = 'celex';
        identifier = treatyArticle.celex;
      } else if (resemblesFileNumber(citation)) {
        effectiveType = 'national_file_number';
      } else {
        throw ctx.fail(
          'ambiguous_identifier',
          `Cannot determine format of identifier: ${echoValue(identifier)}`,
        );
      }
    } else {
      effectiveType = input.identifier_type;
    }

    if (effectiveType === 'national_file_number') {
      const matches = await withTimeoutAlternative(
        ctx,
        CELEX_LOOKUP_ALTERNATIVE,
        svc.query(
          `
SELECT DISTINCT ?celexNumber WHERE {
  ?decision a cdm:case-law_national ;
    cdm:resource_legal_id_local "${escapeSparqlLiteral(citation)}"^^xsd:string ;
    cdm:resource_legal_id_celex ?celexNumber .
  FILTER(STRSTARTS(STR(?celexNumber), "8"))
}`,
          ctx,
        ),
      );
      const numbers = [
        ...new Set(columnValues(matches, 'celexNumber').filter((value) => value.startsWith('8'))),
      ];
      const [only] = numbers;
      if (!only && input.identifier_type === 'auto') {
        throw ctx.fail(
          'ambiguous_identifier',
          `Cannot determine format of identifier: ${echoValue(citation)}`,
        );
      }
      if (!only || numbers.length > 1) {
        ctx.enrich.notice(
          only
            ? `National file number "${echoValue(citation)}" names several decisions: ${numbers.join(', ')}. Pass the CELEX of the decision you want.`
            : `No national decision matched file number "${echoValue(citation)}". Check the exact spelling, case and punctuation.`,
        );
        return { found: false };
      }
      effectiveType = 'celex';
      identifier = only;
    }

    // ELI resolution (exact-match on cdm:resource_legal_eli, with the bare
    // work-level /oj retry) is shared with eurlex_get_document — see
    // services/cellar-sparql/eli-resolution.ts. The CELEX branch stays here: a
    // typed exact triple on the CELEX literal (#92), resolved to one work by the
    // shared canonical-work rule (#97). No work carrying an ELI carries an ECLI
    // (legislation is cited by ELI, case law by ECLI), so only the CELEX and ECLI
    // branches bind one.
    //
    // Each branch ends with every row of the work it resolved to, one per type and
    // English title, so the result reads the whole work (#197, #202) rather than
    // whichever row CELLAR sent first.
    let rows: SparqlBinding[];
    let ecli: string | undefined;
    // Explain a Decision filed under B, including a different act with the same numbers (#244).
    let filedUnderB: string | undefined;
    // #296: fallback work/CELEX recovered via identifiers notice + Step 2 SPARQL check.
    let fallbackWorkUri: string | undefined;
    let fallbackCelex: string | undefined;
    let partialMetadata = false;
    let resolverUnchecked: string | undefined;
    if (effectiveType === 'celex') {
      /**
       * An ECLI names the case, not one copy of it: the canonical work can carry none
       * while its `do_not_index` copies do. The query already returns a row per work,
       * each with its own ECLI, so the resolved work's ECLI is kept when it has one
       * and otherwise the lowest ECLI any work of the CELEX records is reported.
       *
       * Compare only canonical titles, then keep every row of the winning CELEX.
       */
      let celexRows = await svc.query(buildCelexQuery(identifier, alternativeCelex), ctx);
      if (alternativeCelex.length > 0) {
        const byCelex = Map.groupBy(celexRows, (b) =>
          CellarSparqlService.bindingValue(b, 'celexNumber'),
        );
        const candidates = [identifier, ...alternativeCelex];
        const rowsFor = (c: string) => byCelex.get(c) ?? [];
        const titleFor = (c: string) =>
          columnValues(resolvedWorkRows(rowsFor(c)), 'title').at(-1) ?? '';
        let held = candidates.find((c) => byCelex.has(c));
        if (
          held &&
          confirmDecisionFallback &&
          held !== identifier &&
          !numberFirstTitle(held, titleFor(held), true)
        ) {
          unconfirmedDecision = held;
          held = undefined;
        }
        if (held) {
          if (
            held === identifier &&
            typeBCelex &&
            yearFirstTitle(typeBCelex, titleFor(typeBCelex)) &&
            numberFirstTitle(held, titleFor(held), false)
          ) {
            filedUnderB = `The year-first Decision is filed under type B as ${typeBCelex}. The title of ${held} cites its number first.`;
            held = typeBCelex;
          } else if (held === typeBCelex) {
            filedUnderB = `CELLAR holds no ${OR_LIST.format(candidates.slice(0, candidates.indexOf(held)))}; it files this Decision under type B, its type for budget acts, as ${held}.`;
          }
          identifier = held;
        }
        celexRows = held ? rowsFor(held) : [];
      }
      rows = resolvedWorkRows(celexRows);
      const [caseEcli] = columnValues(celexRows, 'ecli');
      ecli = CellarSparqlService.bindingValue(rows[0], 'ecli') ?? caseEcli;

      if (rows.length === 0) {
        // #296 Step 1–2: before findHeldCelex, check CELLAR's identifiers notice for
        // each CELEX candidate not already rejected on title confirmation.
        const allCandidates = [identifier, ...alternativeCelex];
        const toCheck = allCandidates.filter(
          (c) => c !== unconfirmedDecision && c.length <= SOURCE_CELEX_MAX_LENGTH,
        );
        const contentSvc = getEurLexContentService();
        for (const candidate of toCheck) {
          const fallback = await resolveCelexViaNotice(
            svc,
            contentSvc,
            candidate,
            ctx,
            LOOKUP_PER_WORK_COLUMNS,
          );
          if (fallback.kind === 'unchecked') {
            resolverUnchecked = fallback.sentence;
            break;
          }
          if (fallback.kind === 'not_found') continue;
          if (confirmDecisionFallback && candidate !== identifier) {
            // Preserve the verified-match rule: never accept a number-first ECSC
            // Decision S → D fallback without English title confirmation.
            const candidateTitle = columnValues(fallback.rows, 'title').at(-1) ?? '';
            if (!numberFirstTitle(candidate, candidateTitle, true)) {
              unconfirmedDecision = candidate;
              continue;
            }
          }
          if (candidate === typeBCelex) {
            filedUnderB = `CELLAR holds no ${OR_LIST.format(allCandidates.slice(0, allCandidates.indexOf(candidate)))}; it files this Decision under type B, its type for budget acts, as ${candidate}.`;
          }
          fallbackWorkUri = fallback.workUri;
          fallbackCelex = candidate;
          identifier = candidate;
          rows = fallback.rows;
          partialMetadata = fallback.kind === 'partial';
          const [verifiedEcli] = columnValues(fallback.rows, 'ecli');
          ecli = verifiedEcli;
          break;
        }
      }
    } else if (effectiveType === 'ecli') {
      /**
       * Every EU ECLI in CELLAR is uppercase, so a lowercase EU ECLI resolves
       * through its uppercase form. National ECLIs keep mixed case
       * (`ECLI:FI:HelHO:2015:1766`), so the caller's exact spelling is also sent and
       * preferred — both candidates go in one query.
       *
       * #84 picks the CELEX; the canonical-work rule then picks the work within it
       * (#97). When none of that CELEX's ECLI rows is its canonical work — the
       * canonical work can carry no ECLI while its copies do — the CELEX is resolved
       * on its own works, keeping the ECLI the lookup matched.
       */
      const candidates = [...new Set([identifier, identifier.toUpperCase()])];
      const bindings = await withTimeoutAlternative(
        ctx,
        CELEX_LOOKUP_ALTERNATIVE,
        svc.query(buildEcliQuery(candidates.map(escapeSparqlLiteral)), ctx),
      );
      const celexRows = selectEcliCelexRows(bindings, identifier);
      const [first] = celexRows;
      if (!first || celexRows.some(isCanonicalRow)) {
        rows = resolvedWorkRows(celexRows);
        ecli = CellarSparqlService.bindingValue(rows[0], 'ecli');
      } else {
        const celex = CellarSparqlService.bindingValue(first, 'celexNumber') ?? '';
        rows = resolvedWorkRows(await svc.query(buildCelexQuery(celex), ctx));
        ecli = CellarSparqlService.bindingValue(first, 'ecli');
      }
    } else {
      rows = await withTimeoutAlternative(
        ctx,
        CELEX_LOOKUP_ALTERNATIVE,
        resolveEliToWork(svc, identifier, ctx),
      );
      if (rows.length === 0) {
        // #296 Step 4: secondary-legislation ELI fallback via identifiers notice.
        const candidateCelex = deriveCelexFromEli(identifier);
        if (candidateCelex) {
          const noticeResult = await getEurLexContentService().fetchIdentifiersNotice(
            candidateCelex,
            ctx,
          );
          if (noticeResult.kind === 'unchecked') {
            resolverUnchecked = noticeResult.sentence;
          } else if (
            noticeResult.kind === 'found' &&
            eliMatchesNotice(identifier, noticeResult.notice.elis)
          ) {
            const verified = await withTimeoutAlternative(
              ctx,
              CELEX_LOOKUP_ALTERNATIVE,
              verifyNoticeWork(
                svc,
                noticeResult.notice.workUri,
                candidateCelex,
                ctx,
                LOOKUP_PER_WORK_COLUMNS,
              ),
            );
            if (verified.kind === 'full' || verified.kind === 'partial') {
              fallbackWorkUri = verified.workUri;
              fallbackCelex = candidateCelex;
              rows = verified.rows;
              partialMetadata = verified.kind === 'partial';
            }
          }
        }
      }
    }
    let copyNotice: string | undefined;
    const copyCelex = CellarSparqlService.bindingValue(rows[0], 'celexNumber');
    if (copyCelex && selectedCopy(rows)) {
      const checked = await checkCopy(svc, copyCelex, ctx, LOOKUP_PER_WORK_COLUMNS);
      if (checked.kind === 'copy') {
        copyNotice = checked.notice;
      } else {
        rows = checked.rows;
        fallbackCelex = copyCelex;
        fallbackWorkUri = checked.workUri;
        partialMetadata = checked.kind === 'partial';
        [ecli] = columnValues(rows, 'ecli');
      }
    }
    const [resolved] = rows;
    const hasMatch = resolved !== undefined || fallbackWorkUri !== undefined;

    ctx.log.info('Citation lookup', {
      identifier,
      ...(identifier === citation ? {} : { citation }),
      type: effectiveType,
      found: hasMatch,
    });

    if (!hasMatch) {
      /**
       * A well-formed identifier that resolves to no work is a clean negative, not an
       * error — the documented "validate before fetch" role depends on a boolean here.
       * Malformed/undetectable input already errored above with ambiguous_identifier.
       * The notice names what was tried and where to go next (#114), or, for a CELEX
       * one numbering convention away from one CELLAR holds, each held CELEX (#196).
       * A citation with alternatives names each CELEX tried (#224, #232); the held-CELEX
       * check reads the first. A citation whose numbers were read swapped says so (#234).
       */
      const tried = `${IDENTIFIER_LABEL[effectiveType]} ${OR_LIST.format([echoValue(identifier), ...alternativeCelex])}`;
      const parsedFrom = identifier === citation ? '' : ` (parsed from "${echoValue(citation)}")`;
      const miss = unconfirmedDecision
        ? `CELLAR holds no ${identifier}${parsedFrom}. The English title of ${unconfirmedDecision} is missing or does not confirm this number-first ECSC Decision.`
        : `No CELLAR work matches ${tried}${parsedFrom}.`;
      const missed = `${miss}${citationSwap ? ` ${citationSwap}` : ''}`;
      if (treatyArticle) {
        /**
         * An article the treaty lacks (#207). The held-CELEX check is not sent: the CELEX
         * computed from the citation already has the three-digit article number CELLAR
         * writes, so none of that check's forms could name a held one.
         */
        ctx.enrich.notice(
          `${missed} CELLAR holds no Article ${treatyArticle.article} of the current consolidated ${TREATY_TITLE[treatyArticle.treaty]}. A treaty-article citation reads post-Lisbon article numbers only: a pre-Lisbon number (Article 82 EC) is not converted.${resolverUnchecked ? ` ${resolverUnchecked}` : ''}`,
        );
        return { found: false };
      }
      const held: HeldCelex =
        effectiveType === 'celex' ? await findHeldCelex(svc, identifier, ctx) : { kind: 'none' };
      const unchecked = combineUncheckedDisclosures(
        resolverUnchecked,
        held.kind === 'unchecked' ? held.sentence : undefined,
      );
      ctx.enrich.notice(
        held.kind === 'held'
          ? `${missed} ${held.sentence} ${held.celex.length === 1 ? 'Pass that CELEX here or to eurlex_get_document.' : 'Pass the CELEX of the one you want here or to eurlex_get_document.'}${unchecked ? ` ${unchecked}` : ''}`
          : `${missed} A CELEX reads {sector}{year}{type}{number} (e.g. 32016R0679); an OJ citation resolves when it names its act type and year (e.g. "Regulation (EU) 2016/679"). To find the act by title words or a partial CELEX, use eurlex_search_documents with keyword.${unchecked ? ` ${unchecked}` : ''}`,
      );
      return { found: false };
    }

    /**
     * Every type of the work, labelled as an eurlex_get_cases row labels it, and its
     * greatest non-empty English title: CELLAR records an empty title literal beside
     * the real one on some works (12020W/PRO/01). Neither is read from another work.
     */
    const consDate = cellarDate(columnValues(rows, 'consDate').at(-1));
    const resourceType =
      resolveResourceTypeLabels(columnValues(rows, 'type').join(' ')) ??
      (consDate ? resolveResourceTypeLabels(CONS_TEXT_RESOURCE_TYPE_URI) : undefined);
    const date = cellarDate(CellarSparqlService.bindingValue(resolved, 'date')) ?? consDate;
    const workUri = fallbackWorkUri ?? CellarSparqlService.bindingValue(resolved, 'work');
    const celexNumber = fallbackCelex ?? CellarSparqlService.bindingValue(resolved, 'celexNumber');
    const national = await fetchNationalDecisions(
      svc,
      [{ celex_number: celexNumber, work_uri: workUri }],
      ctx,
    );
    const decision = workUri ? national.byWork.get(workUri) : undefined;
    const english = columnValues(rows, 'title').at(-1);
    const title = english?.trim() ? english : (decision?.title ?? english);
    ecli ??= decision?.ecli;
    const inForce = readInForce(rows);
    const end = readFutureEnd(rows, inForce, new Date().toISOString().slice(0, 10));
    /**
     * A found citation names the swap of its numbers (#234), its type-B filing (#232),
     * and any partial-replica notice (#296) in one notice: enrichment keeps only the
     * last value it is given.
     */
    const notice = [
      citationSwap,
      filedUnderB,
      copyNotice,
      national.notice,
      partialMetadata ? PARTIAL_METADATA_NOTICE : undefined,
    ]
      .filter(Boolean)
      .join(' ');
    if (notice) ctx.enrich.notice(notice);
    return {
      found: true,
      work_uri: workUri,
      celex_number: celexNumber,
      ...(decision?.countries ? { countries: decision.countries } : {}),
      ...(ecli ? { ecli } : {}),
      ...(resourceType ? { resource_type: resourceType } : {}),
      date,
      ...(inForce === undefined ? {} : { in_force: inForce }),
      ...(end ? { end_of_validity: end } : {}),
      ...(title ? { title } : {}),
    };
  },

  // Every value is CELLAR's, escaped so a CommonMark parse reads it back as written.
  format: (result) => {
    const lines: string[] = [`## CELLAR Work Resolved\n**Found:** ${result.found}`];
    const field = (label: string, value: string | undefined) => {
      if (value) lines.push(`**${label}:** ${escapeMarkdownInline(value)}`);
    };
    field('CELEX', result.celex_number);
    field('ECLI', result.ecli);
    field('Countries', result.countries?.join(', '));
    field('Work URI', result.work_uri);
    field('Type', result.resource_type);
    field('Date', result.date);
    field('In Force', result.in_force?.toString());
    field('End of validity', result.end_of_validity);
    field('Title', result.title);
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
