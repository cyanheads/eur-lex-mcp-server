/**
 * @fileoverview Bespoke structural parser for EU act bodies — detects
 * chapter / section / article / annex / recital headings and addresses them by
 * character offset into the same content string the paging floor windows. Powers
 * `eurlex_get_document`'s outline mode and structural selectors (issue #12).
 *
 * Two code paths, keyed off the requested content format:
 *  - **html / markdown** — text-pattern matching on the RENDERED TEXT, line by
 *    line. CELLAR's CONVEX HTML carries semantic markers (`<p class="oj-ti-art">`),
 *    but {@link ./html-to-markdown} renders through the default `NodeHtmlMarkdown`
 *    translator, which discards the class — only the visible text ("Article 1")
 *    survives. So detection keys off the visible-text patterns (`Article N`,
 *    `CHAPTER <roman>`, `ANNEX …`, recital `(N)` or `N)`) that appear in BOTH strings, so
 *    the emitted offsets stay valid against whichever string is being paged. In
 *    HTML a block tag also ends a line, since a legacy `text/html` body writes its
 *    whole text on one line (#126).
 *  - **xml (Formex 4)** — element matching (`<TI.ART>` numbered by its
 *    `<ARTICLE IDENTIFIER>`, `<TITLE><TI><P>CHAPTER …` / `Section …`, the keyword
 *    optionally wrapped in `<HT>` formatting, `<NO.P>(N)</NO.P>`, and outermost
 *    `<ANNEX>` / `<CONS.ANNEX>` parts matched on `<TITLE><TI>`), a separate path
 *    since Formex is dense single-line XML with no rendered-text line anchors.
 *    Provisions inside `<?CLG.MDFO … ACTION="DELETED" …?>…<?CLG.MDFC …?>` spans
 *    are omitted from the outline and selection while still acting as rank-scoped
 *    stops for preceding live sections (#269).
 *
 * Heading words are read in the language the body is served in (#107): each of
 * the 24 has its own keywords and number order ({@link HEADING_FORMS}), and every
 * heading is reported with the English label and a language-neutral number in
 * every format, so a selector — which may use the served language's kind words —
 * means the same thing in every language and format.
 *
 * An amending act's quoted text — the articles it inserts into another act — is
 * not its own structure (#106): Formex marks it `<QUOT.S>`, CONVEX HTML puts it in
 * a numbering table's cells, and a Markdown body takes the verdict of its source
 * HTML heading by heading, the two heading sequences aligned in order. Likewise an
 * annex's own subdivisions are not the act's chapters, sections, or articles
 * (#157): Formex marks the annex part `<ANNEX>` or `<CONS.ANNEX>`, and CONVEX HTML
 * opens the annexes with a `<div id="anx_…">` container.
 *
 * A section ends at the next heading of its rank or broader, and no later than
 * where the markup ends the act's enacting terms or begins a consolidated text's
 * trailing notes (#153): the final part, notes, and Formex annex parts past that
 * point belong to no article, section, or chapter.
 *
 * Case law has none of an act's headings, so a sector-6 body takes its own parser
 * (#117, {@link parseDocumentStructure}): the top-level section headings its markup
 * marks, and a judgment's or order's operative part.
 *
 * Detection is best-effort by design: a body with no parseable structure
 * (malformed conversions, case law with no heading markup) yields an empty
 * result, never an error. The paging floor (`offset`/`limit`, `full`) remains the
 * always-available escape hatch.
 * @module services/eurlex-content/act-structure
 */

import { hasRecitalStyle } from './dom-elements.js';
import type { ContentFormat, EurLexLanguage } from './eurlex-content-service.js';
import { withoutImageMarkers } from './image-markers.js';
import { flattenScriptMarks } from './script-runs.js';

/**
 * The structural unit kinds detected in a body: an act's chapters, sections,
 * articles, annexes, and recitals, and a case-law record's section headings,
 * operative part (#117), and numbered paragraphs (#280).
 */
export type SectionKind =
  | 'chapter'
  | 'section'
  | 'article'
  | 'annex'
  | 'recital'
  | 'heading'
  | 'operative_part'
  | 'paragraph';

/** One detected heading, addressable by character offset into the content string. */
export interface ActHeading {
  /** Structural unit kind. */
  kind: SectionKind;
  /**
   * Human label — "Article 17", "CHAPTER IV", "Section 1", "ANNEX I", "Recital 5" —
   * in English whatever the body's language or format. Only a Formex article with
   * no number to read keeps its own heading text ("Final provision"). A case-law
   * heading keeps its text as served ("Legal context", "Sur les dépens"); the
   * operative part is "Operative part".
   */
  label: string;
  /** Internal nesting rank of a numbered or Word-style heading (#309). */
  level?: number;
  /**
   * Numbering token — "17", "6A", "IV", "I", or "" for a lone unnumbered ANNEX.
   * The same in every language: Roman numerals in Latin letters, and French
   * "premier" as "1". A case-law heading is numbered by its 1-based position, and
   * the operative part carries "".
   */
  number: string;
  /** Character offset of the heading within the content string of the requested format. */
  offset: number;
  /** Descriptive title where the act supplies one (article subtitle, chapter/annex title). */
  title?: string;
}

/**
 * Comma-separated selector strings, one optional field per addressable kind; a
 * case-law heading is addressed by its position, numbered paragraphs by number
 * or ascending range (#280), and the operative part by a flag.
 */
export interface SectionSelectors {
  annexes?: string;
  articles?: string;
  chapters?: string;
  headings?: string;
  operative_part?: boolean;
  paragraphs?: string;
  recitals?: string;
}

/**
 * One selected section's own address in the source body. A selection is a set of
 * slices rather than a contiguous window, so each section carries its own span —
 * which is also what keeps it individually reachable through the paging floor
 * after a capped response drops its text (#12, #80). A section nested inside
 * another selected section keeps its own address too, though its text rides in
 * the enclosing slice (#88).
 */
export interface SelectedSection {
  /** Source characters the section spans — `offset + chars` is its end. */
  chars: number;
  /** Section descriptor, e.g. "Article 17". */
  label: string;
  /** Character offset of the section's heading in the content string. */
  offset: number;
}

/** One non-returned heading that matched the same selector number (#276). */
export interface DuplicateMatchAlternative {
  /** Human label of the other heading, e.g. "CHAPTER I". */
  label: string;
  /** Character offset of the other heading in the served format's body. */
  offset: number;
  /** Descriptive title of the other heading, when present. */
  title?: string;
}

/**
 * Ambiguity record when a requested selector matched multiple headings of its
 * kind (#276): `select` returns the first match and reports up to the first 5
 * other matches here.
 */
export interface DuplicateSelectionMatch {
  /** Human label of the first (returned) match, e.g. "CHAPTER 1". */
  label: string;
  /** Up to the first 5 other matching headings in document order. */
  others: DuplicateMatchAlternative[];
  /** Total number of matching headings in the body, including the returned one. */
  total: number;
}

/** Outcome of a structural selection — the sliced text plus hit/miss bookkeeping. */
export interface SelectionResult {
  /**
   * Present only when at least one requested selector matched multiple headings
   * of its kind (#276), in document order of the returned matches.
   */
  duplicateMatches?: DuplicateSelectionMatch[];
  /** Recovery for citations placed in the wrong selector field, once per pair of kinds. */
  fieldHints?: string[];
  /** Ranges that could not be expanded safely or in ascending order. */
  invalidRanges?: string[];
  /** Descriptors of the sections that were found and sliced. */
  matched: string[];
  /** Descriptors of the sections that could not be located. */
  missed: string[];
  /** Pinpoint and enclosing section, only when the latter was matched. */
  pinpoints?: string[];
  /** Human descriptors of every requested section, e.g. ["Article 17", "CHAPTER IV"]. */
  requested: string[];
  /**
   * Source address of each distinct located section, in document order — nested
   * ones included. {@link outermostSections} picks the slices that fed `text`.
   */
  sections: SelectedSection[];
  /**
   * The outermost matched sections joined in document order, so every source
   * character appears at most once. Empty when nothing matched.
   */
  text: string;
}

/** A Formex `<?CLG.MDFO … ACTION="DELETED" …?>…<?CLG.MDFC …?>` span (#269). */
export interface FormexDeletedSpan {
  /** CELEX of the deleting act (`ACTIVE.DOC`), or `""` when the PI omits it. */
  activeDoc: string;
  /** Character offset immediately after the closing `<?CLG.MDFC …?>`. */
  end: number;
  /** Character offset of the opening `<?CLG.MDFO …?>`. */
  start: number;
}

/**
 * A section stop that applies only to headings of the same or narrower rank
 * (numerically ≥ `rank`): a deleted Formex heading stops a preceding live
 * sibling at the `DELETED` opener without cutting a broader enclosing chapter
 * (#269), and a Formex `<ANNEX>` / `<CONS.ANNEX>` closing tag ends that annex
 * at its own element boundary (#273).
 */
export interface RankedBoundary {
  offset: number;
  rank: number;
}

/**
 * A body's structure: its headings in document order, and where its sections stop
 * short of the next heading (#153, #269, #273).
 */
export interface DocumentStructure {
  /**
   * Ascending offsets past which no section runs: where an act's enacting terms
   * end, leaving its final part (binding formula, "Done at …", signatories) and the
   * notes after it outside its last article, section, and chapter — and, in Formex,
   * every annex part — and where a consolidated text's trailing notes begin, which
   * belong to no section. Empty for case law and for a body whose markup marks
   * neither, a legacy `text/html` act among them.
   */
  boundaries: number[];
  /** Formex `DELETED` modification spans in ascending start order (#269); absent when none. */
  deletedSpans?: FormexDeletedSpan[];
  headings: ActHeading[];
  /** Numbered paragraphs of a case-law body (#280); absent when none. Never listed in `outline`. */
  paragraphs?: ActHeading[];
  /** Rank-scoped stops in ascending offset order (#269, #273, #280); absent when none. */
  rankedBoundaries?: RankedBoundary[];
}

/**
 * Shared expansion budget for ranges across all selector fields (#280, #305).
 */
export const MAX_SELECTION_RANGE = 500;

/**
 * Nesting rank — a section ends at the next heading whose rank is the same or
 * broader (numerically ≤), or at the next of the body's boundaries (#153),
 * whichever comes first. Chapters and annexes are top-level siblings; sections
 * nest in chapters; articles nest in sections; recitals are the finest preamble
 * unit. A case-law heading and the operative part are siblings, so a headed
 * section ends at the next heading or at the operative part, which runs to the
 * end of the body (#117); numbered paragraphs nest inside headings and stop at
 * the next paragraph, heading, operative part, or footnote separator (#280).
 */
export const RANK: Readonly<Record<SectionKind, number>> = {
  chapter: 1,
  annex: 1,
  heading: 1,
  operative_part: 1,
  section: 2,
  article: 3,
  recital: 4,
  paragraph: 5,
};

/** Human label for a kind + number. A case-law heading is labeled with its own text instead. */
function labelFor(kind: Exclude<SectionKind, 'heading'>, number: string): string {
  switch (kind) {
    case 'operative_part':
      return 'Operative part';
    case 'article':
      return `Article ${number}`;
    case 'chapter':
      return `CHAPTER ${number}`;
    case 'section':
      return `Section ${number}`;
    case 'annex':
      return number ? `ANNEX ${number}` : 'ANNEX';
    case 'recital':
      return `Recital ${number}`;
    case 'paragraph':
      return `Paragraph ${number}`;
  }
}

/**
 * Parse the structural outline of an act body. Returns headings ordered by their
 * character offset into `content`. An empty array means no structure was detected
 * (the caller degrades to the paging floor). `language` is the language the body
 * was served in — after any English fallback — since heading words are read in
 * that language only.
 *
 * Headings of quoted amending text — the articles an amending act inserts into
 * another act — are not the act's own and are skipped (#106). A Markdown body
 * carries no cue for them, so `sourceHtml`, the HTML it was rendered from, decides
 * which of its headings are quoted; without it every Markdown heading is kept.
 */
export function parseActStructure(
  content: string,
  format: ContentFormat,
  language: EurLexLanguage,
  sourceHtml?: string,
): ActHeading[] {
  return readActStructure(content, format, language, sourceHtml).headings;
}

/**
 * An act body's headings, as {@link parseActStructure} reads them, and its
 * boundaries (#153): in html the final part's `<div id="fnp_1">` and a
 * consolidated text's `<hr class="separator-short"/>`, in Formex each
 * `</ENACTING.TERMS>`, and in Markdown the line the source HTML puts at each html
 * boundary. A Markdown body without `sourceHtml` has none.
 */
export function readActStructure(
  content: string,
  format: ContentFormat,
  language: EurLexLanguage,
  sourceHtml?: string,
): DocumentStructure {
  const vocabulary = vocabularyFor(language);
  if (format === 'xml') {
    const { headings, deletedSpans, rankedBoundaries } = parseFormexStructure(content, vocabulary);
    return {
      headings,
      boundaries: formexBoundaries(content),
      ...(deletedSpans.length > 0 ? { deletedSpans } : {}),
      ...(rankedBoundaries.length > 0 ? { rankedBoundaries } : {}),
    };
  }
  return format === 'markdown'
    ? parseTextStructure(content, vocabulary, false, sourceHtml)
    : parseTextStructure(content, vocabulary, true, undefined);
}

/**
 * Collapse each run of consecutive recitals into one entry spanning the run —
 * `Recitals 1–173` at the first recital's offset — for an outline that leads
 * with the enacting terms rather than the preamble (#118). A lone recital keeps
 * its own entry. Selection still resolves against the uncollapsed headings.
 */
export function collapseRecitals(headings: readonly ActHeading[]): ActHeading[] {
  const out: ActHeading[] = [];
  for (let i = 0; i < headings.length; i++) {
    const first = headings[i] as ActHeading;
    let last = first;
    while (first.kind === 'recital' && headings[i + 1]?.kind === 'recital') {
      last = headings[++i] as ActHeading;
    }
    if (last === first) {
      out.push(first);
      continue;
    }
    const number = `${first.number}–${last.number}`;
    out.push({ kind: 'recital', number, label: `Recitals ${number}`, offset: first.offset });
  }
  return out;
}

/** One open/close nesting event at its offset in the source string. */
interface NestingEvent {
  at: number;
  delta: number;
}

/** Collect every open/close event of `tags` (closing slash in group 1) in one pass. */
function nestingEvents(content: string, tags: RegExp): NestingEvent[] {
  return Array.from(content.matchAll(tags), (m) => ({
    at: m.index,
    delta: m[1] ? -1 : m[0].endsWith('/>') ? 0 : 1,
  }));
}

/**
 * A reader of how many open elements from `events` enclose a position, for
 * positions asked in ascending order. A stray closer never takes the depth below
 * zero, and each question only reads forward.
 */
function nestingDepthFrom(events: readonly NestingEvent[]): (at: number) => number {
  let next = 0;
  let depth = 0;
  return (at) => {
    for (let event = events[next]; event && event.at < at; event = events[++next]) {
      depth = Math.max(0, depth + event.delta);
    }
    return depth;
  };
}

// --- Heading vocabulary ---

/** An act's numbered heading kinds, each written with a keyword and a number. */
type NumberedKind = 'article' | 'chapter' | 'section' | 'annex';

/**
 * How one language writes its numbered headings in the Official Journal. `#` marks
 * where the number sits: most languages put the keyword first ("Artikel 1"), and
 * Estonian, Finnish, Hungarian, Lithuanian, and Latvian put the number first in
 * some or all ("1. cikk", "I LUKU").
 */
type HeadingForms = Record<NumberedKind, string> & {
  /** A word the language writes in place of the first article's number. */
  articleOne?: string;
};

/**
 * Heading forms per language, as `32024R1689` writes them in each (#107). The
 * number accepts the forms every language shares on top: a trailing period
 * ("Članak 1.", "I. FEJEZET", and Markdown's escaped `1\.`), the Portuguese
 * ordinal ("Artigo 1.º", `1. o` once its superscript is stripped), and Greek
 * capital Ι/Χ standing in for the Roman I/X ("ΚΕΦΑΛΑΙΟ ΙV").
 */
const HEADING_FORMS: Record<EurLexLanguage, HeadingForms> = {
  EN: { article: 'Article #', chapter: 'CHAPTER #', section: 'SECTION #', annex: 'ANNEX #' },
  FR: {
    article: 'Article #',
    chapter: 'CHAPITRE #',
    section: 'SECTION #',
    annex: 'ANNEXE #',
    articleOne: 'premier',
  },
  DE: { article: 'Artikel #', chapter: 'KAPITEL #', section: 'ABSCHNITT #', annex: 'ANHANG #' },
  ES: { article: 'Artículo #', chapter: 'CAPÍTULO #', section: 'SECCIÓN #', annex: 'ANEXO #' },
  IT: { article: 'Articolo #', chapter: 'CAPO #', section: 'SEZIONE #', annex: 'ALLEGATO #' },
  PL: { article: 'Artykuł #', chapter: 'ROZDZIAŁ #', section: 'SEKCJA #', annex: 'ZAŁĄCZNIK #' },
  PT: { article: 'Artigo #', chapter: 'CAPÍTULO #', section: 'SECÇÃO #', annex: 'ANEXO #' },
  NL: { article: 'Artikel #', chapter: 'HOOFDSTUK #', section: 'AFDELING #', annex: 'BIJLAGE #' },
  CS: { article: 'Článek #', chapter: 'KAPITOLA #', section: 'ODDÍL #', annex: 'PŘÍLOHA #' },
  DA: { article: 'Artikel #', chapter: 'KAPITEL #', section: 'AFDELING #', annex: 'BILAG #' },
  EL: { article: 'Άρθρο #', chapter: 'ΚΕΦΑΛΑΙΟ #', section: 'ΤΜΗΜΑ #', annex: 'ΠΑΡΑΡΤΗΜΑ #' },
  ET: { article: 'Artikkel #', chapter: '# PEATÜKK', section: '# JAGU', annex: '# LISA' },
  FI: { article: '# artikla', chapter: '# LUKU', section: '# JAKSO', annex: 'LIITE #' },
  HU: { article: '# cikk', chapter: '# FEJEZET', section: '# SZAKASZ', annex: '# MELLÉKLET' },
  LT: {
    article: '# straipsnis',
    chapter: '# SKYRIUS',
    section: '# SKIRSNIS',
    annex: '# PRIEDAS',
  },
  LV: { article: '# pants', chapter: '# NODAĻA', section: '# IEDAĻA', annex: '# PIELIKUMS' },
  MT: { article: 'Artikolu #', chapter: 'KAPITOLU #', section: 'TAQSIMA #', annex: 'ANNESS #' },
  RO: {
    article: 'Articolul #',
    chapter: 'CAPITOLUL #',
    section: 'SECȚIUNEA #',
    annex: 'ANEXA #',
  },
  SK: { article: 'Článok #', chapter: 'KAPITOLA #', section: 'ODDIEL #', annex: 'PRÍLOHA #' },
  SL: { article: 'Člen #', chapter: 'POGLAVJE #', section: 'ODDELEK #', annex: 'PRILOGA #' },
  SV: { article: 'Artikel #', chapter: 'KAPITEL #', section: 'AVSNITT #', annex: 'BILAGA #' },
  BG: { article: 'Член #', chapter: 'ГЛАВА #', section: 'РАЗДЕЛ #', annex: 'ПРИЛОЖЕНИЕ #' },
  HR: {
    article: 'Članak #',
    chapter: 'POGLAVLJE #',
    section: 'ODJELJAK #',
    annex: 'PRILOG #',
  },
  GA: {
    article: 'Airteagal #',
    chapter: 'CAIBIDIL #',
    section: 'ROINN #',
    annex: 'IARSCRÍBHINN #',
  },
};

/** One language's heading patterns, compiled from its {@link HEADING_FORMS}. */
interface Vocabulary {
  /** English "annex" or the language's annex keyword alone, naming a lone unnumbered annex. */
  annexWord: RegExp;
  /** The word for one (French "premier"), read as article number 1. */
  articleOne: string | undefined;
  /** Article number before a proposal title in the same paragraph. */
  articlePrefix: RegExp;
  /** True when the language writes chapter numbers before the keyword (HU, FI, ET, LV, LT). */
  chapterNumberFirst: boolean;
  /** The language's chapter keyword alone ("FEJEZET", "LUKU") for two-line headings (#272). */
  chapterWord: RegExp;
  /** Case-insensitive Formex `<ANNEX><TITLE><TI>` matcher (#273); number case is checked afterwards. */
  formexAnnex: RegExp;
  /** Flattened Formex `<TI>` chapter/section matcher; see {@link formexHeadingPattern}. */
  formexHeading: RegExp;
  /** Whole-line matchers for the rendered-text path. */
  lines: {
    annex: RegExp;
    article: RegExp;
    chapter: RegExp;
    section: RegExp;
  };
  /** True when the language writes section numbers before the keyword (HU, FI, ET, LV, LT). */
  sectionNumberFirst: boolean;
  /** The language's section keyword alone ("szakasz", "jakso") for two-line headings (#272). */
  sectionWord: RegExp;
  /** One of the language's heading keywords, as a whole word ("Artikel", "cikk"). */
  selectorWord: RegExp;
}

/** Roman numerals, with the Greek capitals Ι (iota) and Χ (chi) the Greek text writes for I and X. */
const ROMAN = '[IVXLCDMΙΧ]+';

/** A trailing period after a number, escaped as `\.` where Markdown renders it line-initial. */
const PERIOD = '(?:\\\\?\\.)?';

/**
 * Latin multiplicative/adverbial insertion suffixes (`bis`, `ter`, `quater`, `quinquies`…
 * `duodecies`…`tricies`) attached after a space in FR/ES/IT/NL/RO chapter, section, and
 * annex headings (e.g. `CHAPITRE 1 BIS`, #271). Flat literal alternation — linear time.
 */
const LATIN_SUFFIX =
  '(?:bis|ter|quater|(?:un|duo|ter|quater|quin|sex|sept|octo|novo)?(?:quinqu|sex|sept|oct|no[nv]|dec|vic|tric)ies)';

const LATIN_SUFFIX_EXACT_RE = new RegExp(`^${LATIN_SUFFIX}$`, 'i');

/** Case-sensitive stem for a division number (digits or uppercase Roman, optional leading `-`). */
const DIVISION_STEM_RE = /^-?(?:\d+|[IVXLCDMΙΧ]+)$/u;

/** One letter allowed as a division insertion suffix (Latin, Greek incl. stigma, Cyrillic). */
const DIVISION_LETTER = '[A-Za-zΑ-Ωα-ωϚϛА-Яа-я]';

const SINGLE_DIVISION_LETTER_RE = new RegExp(`^${DIVISION_LETTER}$`, 'u');

/** Single uppercase letter annex number (`ANNEX A`, `ΠΑΡΑΡΤΗΜΑ Α`, `ΠΑΡΑΡΤΗΜΑ ΣΤ`, `ПРИЛОЖЕНИЕ А`, #288). */
const SINGLE_UPPER_LETTER_RE = /^(?:[A-ZΑ-ΩϚА-Щ]|ΣΤ)$/u;

/** Standard canonical Roman numeral (1–3999) for guarding hyphenated Roman ranges like `I-V`. */
const CANONICAL_ROMAN_RE = /^M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})$/;

/**
 * Case-sensitive division number without whitespace: digits or uppercase Roman with
 * optional leading `-`, followed by either 0–2 attached letters or a tight `-`/`.`
 * separator (or Markdown-escaped `\.`) and one letter (`IIIA`, `1-A`, `1.a`, `III.A`, `-I`).
 */
const DIVISION_COMPACT_RE = new RegExp(
  `^-?(?:\\d+|[IVXLCDMΙΧ]+)(?:${DIVISION_LETTER}{0,2}|(?:\\\\?\\.|-)${DIVISION_LETTER})$`,
  'u',
);

/**
 * A standalone chapter/section number on its own line in a two-line heading (#272, #290):
 * `I.`, `1.`, `1a.`, `1-a.`, `1.a.`, `1 a.`, `IIIA`, or Markdown-escaped `1\.`.
 * Case-sensitive so lowercase words never match as Roman numerals.
 */
const STANDALONE_DIVISION_NUMBER_RE = new RegExp(
  `^(-?(?:\\d+|[IVXLCDMΙΧ]+)(?:${DIVISION_LETTER}{0,2}|(?:\\\\?\\.|-|\\s+)${DIVISION_LETTER}))(?:\\\\?\\.)?$`,
  'u',
);

/**
 * Case-sensitive check on a chapter/section/annex number captured under `/i`: keeps Arabic
 * digits and UPPERCASE Roman numerals with optional 1–2 attached letters, tight `-`/`.`
 * plus one letter, or space plus one letter or Latin adverbial suffix (`5a`, `1A`, `1-A`,
 * `1.a`, `III A`, `1 BIS`, `1Α`, `1А`, `IIIA`, `-I`), while rejecting lowercase words like
 * `"in"`, `"de"`, `"la"`, `"is"` that `/i` would otherwise match against Roman letters.
 */
function isValidDivisionNumber(raw: string): boolean {
  const ws = raw.search(/\s/);
  if (ws !== -1) {
    const stem = raw.slice(0, ws);
    const tail = raw.slice(ws).trim();
    return (
      DIVISION_STEM_RE.test(stem) &&
      (SINGLE_DIVISION_LETTER_RE.test(tail) || LATIN_SUFFIX_EXACT_RE.test(tail))
    );
  }
  return DIVISION_COMPACT_RE.test(raw);
}

/** Normalize a chapter, section, or annex number token to canonical Latin form (#290). */
function normalizeDivisionNumber(raw: string): string {
  return neutralNumber(raw.replaceAll('\\.', '.')).replace(/\s+/g, '');
}

/** Where the number sits in a form, and the keyword around it. */
function splitForm(form: string): { keyword: string; numberFirst: boolean } {
  return { keyword: form.replace('#', '').trim(), numberFirst: form.startsWith('#') };
}

/** Greek capital vowels and their accented (tonos) forms. */
const GREEK_TONOS: Record<string, string> = {
  Α: 'Ά',
  Ε: 'Έ',
  Η: 'Ή',
  Ι: 'Ί',
  Ο: 'Ό',
  Υ: 'Ύ',
  Ω: 'Ώ',
};

/**
 * A keyword as a pattern source. Greek capitals drop the accent their lower case
 * carries (`ΤΜΗΜΑ` / `Τμήμα`), Formex writes some headings in title case, Dutch
 * OJ HTML uses the Unicode ligature `Ĳ` (`BĲLAGE III`), and unnumbered Romanian
 * annexes use the indefinite singular `ANEXĂ` alongside definite `ANEXA` (#292),
 * so each unaccented Greek capital vowel admits its accented form, `IJ` admits
 * `Ĳ`, and `ANEXA` admits `ANEX[AĂ]`.
 */
function keywordSource(keyword: string): string {
  return keyword
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/[ΑΕΗΙΟΥΩ]/g, (vowel) => `[${vowel}${GREEK_TONOS[vowel]}]`)
    .replaceAll('IJ', '(?:IJ|Ĳ)')
    .replaceAll('ANEXA', 'ANEX[AĂ]');
}

/**
 * A heading standing ALONE on its line — the OJ layout puts the descriptive title
 * on the following line, and requiring the heading alone rejects prose
 * cross-references ("Chapter V on the transfer of personal data…"); a chapter or
 * section may also carry a title in capitals ({@link titledPattern}). A keyword
 * after its number may carry a case ending, which the languages writing the number
 * first attach to it ("34 artiklan", #131). `number` is the number's pattern
 * source, with one capture group.
 */
function articlePatterns(form: string, number: string) {
  const { keyword, numberFirst } = splitForm(form);
  const word = keywordSource(keyword);
  const prefix = numberFirst ? `^${number}\\s+${word}\\p{Ll}*` : `^${word}\\s+${number}`;
  return {
    line: new RegExp(`${prefix}\\s*$`, 'u'),
    // A title can touch the number ("Article 2Tasks"). A single letter or
    // pair still belongs to the number ("Article 2a", "Article 325az").
    beforeTitle: new RegExp(`${prefix}(?=\\s+\\p{Lu}|\\p{Lu}\\p{Ll}{2})`, 'u'),
  };
}

/**
 * CHAPTER and SECTION also accept a title after the heading on the same line,
 * captured in group 2, as legacy `text/html` acts write it ("CHAPTER I GENERAL
 * PROVISIONS", "I JAKSO TIETOJEN LAATUA KOSKEVAT PERIAATTEET", #130). The pattern
 * is case-insensitive for the keyword, and under that flag `\p{Lu}` and `\p{Ll}`
 * match either case, so whether the title is in capitals is decided apart, by
 * {@link isCapitalized}.
 */
function titledPattern(form: string, number: string): RegExp {
  const { keyword, numberFirst } = splitForm(form);
  const word = keywordSource(keyword);
  const title = '(?:\\s+(.*?))?';
  return new RegExp(
    numberFirst
      ? `^${number}\\s+${word}(?!\\p{L})${title}\\s*$`
      : `^${word}\\s+${number}(?!\\p{L})${title}\\s*$`,
    'iu',
  );
}

/**
 * True when text has a capital letter and no lower-case one, in any script — Greek
 * and Cyrillic have case like Latin. German `ß` has no traditional capital, so an
 * all-caps title may keep it. A prose cross-reference ("Chapter V on the transfer
 * of…") always runs into lower case, so an inline heading title must pass this.
 */
function isCapitalized(text: string): boolean {
  return /\p{Lu}/u.test(text) && !/\p{Ll}/u.test(text.replaceAll('ß', ''));
}

/**
 * ANNEX also stands alone unnumbered, accepts lettered numbers (`IA`, `IIIA`, `1a`,
 * separated `III A` / `III-A` / `III.A`, Greek `ΙΑ`/`IΙΙΑ`, #271, #290), and accepts
 * a delimited inline title ("ANNEX I — Requirements"). A keyword-first number must
 * end at a space or the line end, so trailing text without a delimiter is never
 * misread as a shorter number.
 */
function annexPattern(form: string, caseInsensitive = false): RegExp {
  const { keyword, numberFirst } = splitForm(form);
  const word = keywordSource(keyword);
  const latinAny = `(?:${LATIN_SUFFIX}|${LATIN_SUFFIX.toUpperCase()})`;
  const number = `((?:${ROMAN}|\\d+)(?:${DIVISION_LETTER}{1,2}|(?:\\\\?\\.|-|\\s+)${DIVISION_LETTER}|\\s+${latinAny})?|(?:[A-ZΑ-ΩϚА-Щ]|ΣΤ))${PERIOD}`;
  const title = '(?:\\s*[-–—:.]\\s*(.*))?';
  return new RegExp(
    numberFirst
      ? `^(?:${number}\\s+)?${word}(?!\\p{L})${title}\\s*$`
      : `^${word}(?!\\p{L})(?:\\s+${number}(?=\\s|$))?${title}\\s*$`,
    caseInsensitive ? 'iu' : 'u',
  );
}

/**
 * The Formex chapter/section keyword and number matched against the flattened visible
 * text of a `<TITLE><TI>` element (`<P>` or `<NP>` with `<HT>` wrappers stripped, #90,
 * #271, #272, #290). Case-insensitive for title-case sections ("Section 1", "1. szakasz");
 * {@link isValidDivisionNumber} enforces uppercase Roman numerals afterwards.
 */
function formexHeadingPattern(forms: HeadingForms): RegExp {
  const branch = (form: string, group: 'chapter' | 'section') => {
    const { keyword, numberFirst } = splitForm(form);
    const number = `(?<${group}>-?(?:${ROMAN}|\\d+)(?:${DIVISION_LETTER}{1,2}|(?:\\.|-|\\s+)${DIVISION_LETTER}|\\s+${LATIN_SUFFIX})?)`;
    const word = keywordSource(keyword);
    // A number-first keyword must end there ("I. FEJEZETBEN" is prose, not CHAPTER I),
    // and a keyword-first number must not run into a longer word.
    return numberFirst
      ? `${number}\\.?\\s+${word}(?!\\p{L})`
      : `${word}\\s+${number}\\.?(?!\\p{L})`;
  };
  return new RegExp(
    `^(?:${branch(forms.chapter, 'chapter')}|${branch(forms.section, 'section')})$`,
    'iu',
  );
}

const vocabularies = new Map<EurLexLanguage, Vocabulary>();

/**
 * Chapter/section number pattern for {@link titledPattern}. Keyword-first languages
 * permit a space-separated one-letter suffix only at end of line (no inline title),
 * so `CHAPTER I A` parses as `CHAPTER IA` while `CHAPTER I A NEW APPROACH` stays
 * `CHAPTER I` titled `A NEW APPROACH` (#290).
 */
function divisionNumberSource(numberFirst: boolean): string {
  const spacedSingle = numberFirst
    ? `\\s+${DIVISION_LETTER}`
    : `\\s+${DIVISION_LETTER}(?=${PERIOD}\\s*$)`;
  return `(-?(?:${ROMAN}|\\d+)(?:${DIVISION_LETTER}{1,2}|(?:\\\\?\\.|-)${DIVISION_LETTER}|\\s+${LATIN_SUFFIX}|${spacedSingle})?)${PERIOD}`;
}

/** The compiled heading patterns of a language, built on first use. */
function vocabularyFor(language: EurLexLanguage): Vocabulary {
  const cached = vocabularies.get(language);
  if (cached) return cached;
  const forms = HEADING_FORMS[language];
  const one = forms.articleOne ? `|${forms.articleOne}` : '';
  const articleSplit = splitForm(forms.article);
  const chapterSplit = splitForm(forms.chapter);
  const sectionSplit = splitForm(forms.section);
  // Up to 2 attached letters (325az, 369za, 21α, 21а), 3-char Greek στ (325ιστ),
  // dot-attached (21.a excluding ordinal .o), spaced in number-first languages (21 a artikla)
  // or Bulgarian single Cyrillic letter (Член 519 д), or Portuguese ordinal with optional -A / A.
  const spacedArticleSuffix = articleSplit.numberFirst ? '[a-z]{1,2}' : '[а-яА-Я]';
  const articleSuffix = `(?:[α-ωΑ-Ω](?:στ|ΣΤ)|${DIVISION_LETTER}{1,2}|\\\\?\\.(?![oº](?:\\s|$))[a-z]{1,2}|\\s+${spacedArticleSuffix})`;
  const ordinalSuffix = `(?:\\\\?\\.(?:\\s*[oº])(?:(?:\\s*\\\\?-\\s*|\\s+)([A-Za-z]{1,2}))?)`;
  const words = (['article', 'chapter', 'section', 'annex'] as const)
    .map((kind) => keywordSource(splitForm(forms[kind]).keyword))
    .join('|');
  const article = articlePatterns(
    forms.article,
    `(\\d+(?:${articleSuffix})?${one})(?:${ordinalSuffix}|\\\\?\\.)?`,
  );
  const vocabulary: Vocabulary = {
    articlePrefix: article.beforeTitle,
    annexWord: new RegExp(`^(?:annex|${keywordSource(splitForm(forms.annex).keyword)})$`, 'iu'),
    articleOne: forms.articleOne,
    chapterNumberFirst: chapterSplit.numberFirst,
    chapterWord: new RegExp(`^${keywordSource(chapterSplit.keyword)}$`, 'iu'),
    formexAnnex: annexPattern(forms.annex, true),
    formexHeading: formexHeadingPattern(forms),
    sectionNumberFirst: sectionSplit.numberFirst,
    sectionWord: new RegExp(`^${keywordSource(sectionSplit.keyword)}$`, 'iu'),
    selectorWord: new RegExp(`^(?:${words})$`, 'iu'),
    lines: {
      article: article.line,
      chapter: titledPattern(forms.chapter, divisionNumberSource(chapterSplit.numberFirst)),
      section: titledPattern(forms.section, divisionNumberSource(sectionSplit.numberFirst)),
      annex: annexPattern(forms.annex),
    },
  };
  vocabularies.set(language, vocabulary);
  return vocabulary;
}

const GREEK_MILESIAN_HUNDREDS = new Map<string, number>([
  ['Ρ', 100],
  ['Σ', 200],
  ['Τ', 300],
  ['Υ', 400],
  ['Φ', 500],
  ['Χ', 600],
  ['Ψ', 700],
  ['Ω', 800],
  ['Ϡ', 900],
]);

const GREEK_MILESIAN_TENS = new Map<string, number>([
  ['Ι', 10],
  ['Κ', 20],
  ['Λ', 30],
  ['Μ', 40],
  ['Ν', 50],
  ['Ξ', 60],
  ['Ο', 70],
  ['Π', 80],
  ['Ϟ', 90],
  ['Ϙ', 90],
]);

const GREEK_MILESIAN_UNITS = new Map<string, number>([
  ['Α', 1],
  ['Β', 2],
  ['Γ', 3],
  ['Δ', 4],
  ['Ε', 5],
  ['Ϛ', 6],
  ['Ϝ', 6],
  ['Ζ', 7],
  ['Η', 8],
  ['Θ', 9],
]);

/** Convert a positive integer to bijective base-26 uppercase Latin (`1`→`A`, `26`→`Z`, `27`→`AA`). */
function intToBijectiveBase26(n: number): string {
  let rem = n;
  let out = '';
  while (rem > 0) {
    rem -= 1;
    out = String.fromCharCode(65 + (rem % 26)) + out;
    rem = Math.floor(rem / 26);
  }
  return out;
}

/**
 * Decode an uppercase modern Greek Milesian numeral suffix (`Α`–`Ε`→`A`–`E`, `ΣΤ`/`Ϛ`→`F`,
 * `Ζ`→`G`, `Ι`→`J`, `ΙΑ`→`K`, `ΚΣΤ`→`Z`, `ΝΒ`→`AZ`, `ΞΗ`→`BP`) to bijective base-26 Latin,
 * or return `null` when not a valid strict descending H→T→U Milesian numeral. O(1) (len ≤ 4).
 */
function greekMilesianToLatin(upper: string): string | null {
  if (upper.length === 0 || upper.length > 4) return null;
  let i = 0;
  let total = 0;
  if (i < upper.length && !(upper[i] === 'Σ' && upper[i + 1] === 'Τ')) {
    const hundreds = GREEK_MILESIAN_HUNDREDS.get(upper[i] ?? '');
    if (hundreds !== undefined) {
      total += hundreds;
      i++;
    }
  }
  if (i < upper.length) {
    const tens = GREEK_MILESIAN_TENS.get(upper[i] ?? '');
    if (tens !== undefined) {
      total += tens;
      i++;
    }
  }
  if (upper.slice(i) === 'ΣΤ') {
    total += 6;
    i += 2;
  } else if (i < upper.length) {
    const units = GREEK_MILESIAN_UNITS.get(upper[i] ?? '');
    if (units !== undefined) {
      total += units;
      i++;
    }
  }
  return i === upper.length && total > 0 ? intToBijectiveBase26(total) : null;
}

/**
 * Map a 1–2 letter uppercase Bulgarian Cyrillic suffix (`А`–`Щ` = U+0410–U+0429, consecutive
 * in Bulgarian alphabetical order) positionally to uppercase Latin (`A`–`Z`, `AA`–`ZZ`),
 * or return `null` when outside `А`–`Щ` or longer than 2 letters. O(1).
 */
function bulgarianSuffixToLatin(upper: string): string | null {
  if (upper.length === 0 || upper.length > 2) return null;
  let out = '';
  for (let i = 0; i < upper.length; i++) {
    const code = upper.charCodeAt(i);
    if (code < 0x0410 || code > 0x0429) return null;
    out += String.fromCharCode(65 + (code - 0x0410));
  }
  return out;
}

/** True for ASCII Roman numeral letters (I, V, X, L, C, D, M) and Greek capitals Ι/Χ. */
function isRomanCharCode(code: number): boolean {
  return (
    code === 73 || // I
    code === 86 || // V
    code === 88 || // X
    code === 76 || // L
    code === 67 || // C
    code === 68 || // D
    code === 77 || // M
    code === 0x0399 || // Ι
    code === 0x03a7 // Χ
  );
}

/** True for whitespace code units that may separate a stem from a suffix. */
function isWhitespaceCode(code: number): boolean {
  return (
    code === 32 ||
    code === 9 ||
    code === 10 ||
    code === 13 ||
    code === 0x00a0 ||
    code === 0x2009 ||
    code === 0x202f
  );
}

/** Replace Greek capitals Ι and Χ with the Latin Roman letters I and X they stand in for. */
function foldGreekRoman(text: string): string {
  return text.replace(/[ΙΧ]/g, (letter) => (letter === 'Ι' ? 'I' : 'X'));
}

/**
 * A numbering token in its language-neutral Latin form (#290): upper case, Greek
 * capitals Ι and Χ in Roman stems read as I and X (leaving pure Greek Roman numerals
 * `Ι`, `ΙΙ`, `ΙV`, `ΙΧ`, `ΧΙ`, `-Ι` untouched as Roman), stem–suffix `-`/`.`/whitespace
 * collapsed before a one-letter or native suffix (preserving leading `-`, Latin
 * adverbials like `1 BIS`, and Portuguese `.o` ordinals), Bulgarian Cyrillic suffixes
 * mapped positionally (`А`–`Щ`→`A`–`Z`), and Greek suffixes decoded via Milesian
 * numerals to bijective base-26 (`Α`–`Ε`→`A`–`E`, `ΣΤ`/`Ϛ`→`F`, `Ζ`→`G`…`ΞΗ`→`BP`).
 * Runs in a single linear pass with no backtracking.
 */
function neutralNumber(token: string): string {
  const upper = token.toUpperCase();
  const len = upper.length;
  if (len === 0) return '';

  let pos = 0;
  const hasLeadingSign = upper.charCodeAt(0) === 45; // '-'
  if (hasLeadingSign) pos = 1;

  const stemStart = pos;
  const firstCode = pos < len ? upper.charCodeAt(pos) : -1;
  let isRomanStem = false;
  if (firstCode >= 48 && firstCode <= 57) {
    while (pos < len) {
      const c = upper.charCodeAt(pos);
      if (c < 48 || c > 57) break;
      pos++;
    }
  } else if (isRomanCharCode(firstCode)) {
    isRomanStem = true;
    while (pos < len && isRomanCharCode(upper.charCodeAt(pos))) {
      pos++;
    }
  } else {
    if (upper.length === 1 || upper === 'ΣΤ') {
      const greek = greekMilesianToLatin(upper);
      if (greek !== null) return greek;
      const bulgarian = bulgarianSuffixToLatin(upper);
      if (bulgarian !== null) return bulgarian;
    }
    return foldGreekRoman(upper);
  }

  const rawStem = upper.slice(stemStart, pos);
  const stem = (hasLeadingSign ? '-' : '') + (isRomanStem ? foldGreekRoman(rawStem) : rawStem);

  if (pos === len) return stem;

  let sepEnd = pos;
  const sepCode = upper.charCodeAt(sepEnd);
  const hasSep = sepCode === 45 || sepCode === 46 || isWhitespaceCode(sepCode);
  if (hasSep) {
    if (isWhitespaceCode(sepCode)) {
      while (sepEnd < len && isWhitespaceCode(upper.charCodeAt(sepEnd))) sepEnd++;
    } else {
      sepEnd++;
    }
  }

  const suffix = upper.slice(sepEnd);
  if (suffix.length > 0) {
    // Keep hyphenated Roman pairs that form a canonical Roman numeral ("I-V", "I-X",
    // "V-I", "I-I", "X-I", "Ι-V", "V-Ι", "Ι-Χ") uncollapsed so unsupported Roman ranges
    // miss cleanly instead of resolving to a single chapter/annex ("IV", "IX", "VI", "II", "XI"),
    // while preserving real hyphenated lettered insertions like "I-A", "I-C", "III-A".
    if (
      isRomanStem &&
      hasSep &&
      sepCode === 45 &&
      !hasLeadingSign &&
      suffix.length === 1 &&
      CANONICAL_ROMAN_RE.test(`${stem}${foldGreekRoman(suffix)}`)
    ) {
      return `${stem}-${foldGreekRoman(suffix)}`;
    }

    const greek = greekMilesianToLatin(suffix);
    if (greek !== null) return `${stem}${greek}`;

    const bulgarian = bulgarianSuffixToLatin(suffix);
    if (bulgarian !== null) return `${stem}${bulgarian}`;

    if (hasSep && suffix.length === 1) {
      const sc = suffix.charCodeAt(0);
      // Keep Arabic ".o" / ".O" uncollapsed so Portuguese ordinals ("Artigo 21.o")
      // stay distinct from Article 21O and neutralNumber remains idempotent under foldNumber.
      const isPortugueseOrdinal = !isRomanStem && sepCode === 46 && sc === 79;
      if (sc >= 65 && sc <= 90 && !isPortugueseOrdinal) return `${stem}${suffix}`;
    }
  }

  return `${stem}${foldGreekRoman(upper.slice(pos))}`;
}

// --- HTML / Markdown: rendered-text line matching ---

interface RawLine {
  /** Legacy proposal heading and title in one paragraph. */
  joinedHeading?: NonNullable<ReturnType<typeof classifyStructural>>;
  offset: number;
  /** Inside a quoted sequence of provisions inserted into another act. */
  quoted?: boolean;
  raw: string;
  visible: string;
}

/**
 * A block-level HTML tag, open or close: paragraph, division, line break, heading,
 * list item, and table, row, cell, and table-section tags. `[^<>]` keeps each match
 * attempt inside one tag, so a run of unclosed openers costs one pass.
 */
const BLOCK_TAG_RE =
  /<\/?(?:p|div|br|h[1-6]|li|table|thead|tbody|tfoot|tr|td|th)(?=[\s/>])[^<>]*>/gi;

/**
 * Split into lines, preserving each line's character offset in the source string.
 * In an HTML body a block tag also ends a line (#126): a legacy `text/html` act
 * writes its whole text as one line of `<p>…</p>` paragraphs, so no heading would
 * otherwise stand alone on its line. A tag preceded only by whitespace on its line
 * does not split it, so a CONVEX line — one indented tag per line — keeps its
 * offset. Each segment keeps its offset in the string as served, which is never
 * rewritten (#12, #48). A Markdown line's visible text leaves out image markers
 * (#255), so an image beside or below a heading reads as it does in HTML.
 */
function splitLines(content: string, html: boolean): RawLine[] {
  const out: RawLine[] = [];
  const push = (raw: string, offset: number) =>
    out.push({
      raw,
      visible: raw ? visibleText(html ? raw : withoutImageMarkers(raw)) : '',
      offset,
    });
  let offset = 0;
  for (const line of content.split('\n')) {
    if (line.length === 0) {
      out.push({ raw: '', visible: '', offset });
      offset += 1;
      continue;
    }
    let start = 0;
    if (html && line.includes('<')) {
      const lead = line.search(/\S/);
      for (const tag of line.matchAll(BLOCK_TAG_RE)) {
        if (tag.index <= lead) continue;
        push(line.slice(start, tag.index), offset + start);
        start = tag.index;
      }
    }
    push(line.slice(start), offset + start);
    offset += line.length + 1; // + 1 for the consumed '\n'
  }
  return out;
}

/**
 * An HTML `<table>` or `</table>` tag, the closing slash in group 1. `[^<>]` keeps
 * each match attempt inside one tag, so a run of unclosed openers costs one pass.
 */
const TABLE_TAG_RE = /<(\/?)table(?=[\s/>])[^<>]*>/gi;

/** The whitespace and tags a line opens with, before its first visible character. Sticky. */
const LEADING_MARKUP_RE = /(?:\s|<[^<>]*>)*/y;

/**
 * Strip HTML tags and decode common entities to the human-visible text of a line.
 * A tag match stops at the next `<`, so a run of `<` with no `>` after it fails
 * each attempt at once instead of rescanning to the end of the text per opener.
 */
function visibleText(line: string): string {
  const stripped = line.includes('<') ? line.replace(/<[^<>]*>/g, ' ') : line;
  const decoded = stripped.includes('&') ? decodeEntities(stripped) : stripped;
  return decoded.replace(/\s+/g, ' ').trim();
}

/**
 * Named references worth resolving in OJ heading text. A Map, not an object
 * literal: the reference name comes from the document, and an object lookup
 * walks the prototype chain, so `&constructor;` would resolve to `Object` and
 * stringify into the heading. A Map resolves these five names and nothing else;
 * legacy `text/html` bodies write straight quotes as `&quot;` (#126).
 */
const NAMED_ENTITIES = new Map<string, string>([
  ['amp', '&'],
  ['gt', '>'],
  ['lt', '<'],
  ['nbsp', ' '],
  ['quot', '"'],
]);

/** Highest Unicode code point `String.fromCodePoint` accepts. */
const MAX_CODE_POINT = 0x10ffff;

/**
 * Decode every character reference in ONE pass, so each is decoded exactly once
 * (#79). A sequential replace chain decodes `&amp;` into an `&` that the later
 * passes read as the start of a fresh reference, turning the act's own escaped
 * `&amp;lt;b&amp;gt;` into real `<b>` markup. Scanning once leaves the `&` this
 * replacement produced untouched. An unknown name or an out-of-range code point
 * is left verbatim rather than dropped or thrown on.
 */
function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (reference, body: string) => {
    if (body[0] !== '#') return NAMED_ENTITIES.get(body.toLowerCase()) ?? reference;
    const hex = body[1] === 'x' || body[1] === 'X';
    const code = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10);
    return code <= MAX_CODE_POINT ? String.fromCodePoint(code) : reference;
  });
}

/**
 * A preamble recital marker, `(N)` in every language, or `N)` as legacy Finnish
 * and Swedish bodies write it (#131).
 */
const RECITAL_RE = /^\(?(\d+)\)(?:\s|$)/;

/** Classify a line's visible text as a structural (non-recital) heading, or null. */
function classifyStructural(
  v: string,
  { lines, articleOne }: Vocabulary,
): { kind: NumberedKind; number: string; title?: string } | null {
  const article = lines.article.exec(v);
  if (article) {
    const base = article[1] ?? '';
    const ordinalLetter = article[2] ?? '';
    const normalized =
      base === articleOne
        ? '1'
        : neutralNumber(`${base.replace(/\\?\.|\s+/g, '')}${ordinalLetter}`);
    return { kind: 'article', number: normalized };
  }
  for (const kind of ['chapter', 'section'] as const) {
    const heading = lines[kind].exec(v);
    const rawNum = heading?.[1];
    const title = heading?.[2];
    if (
      heading &&
      rawNum !== undefined &&
      isValidDivisionNumber(rawNum) &&
      (title === undefined || isCapitalized(title))
    ) {
      return {
        kind,
        number: normalizeDivisionNumber(rawNum),
        ...(title ? { title } : {}),
      };
    }
  }
  const annex = lines.annex.exec(v);
  if (annex) {
    const title = annex[2]?.trim();
    return {
      kind: 'annex',
      number: normalizeDivisionNumber(annex[1] ?? ''),
      ...(title ? { title } : {}),
    };
  }
  return null;
}

/**
 * A structural heading line, flagged `foreign` when it is not one of the act's own
 * headings: its text sits inside an HTML `<table>` or a consolidated quoted
 * heading paragraph (`title-*-quoted`, #106), it is a chapter, section, or article
 * heading inside an annex (#157), or it is an unclassed fallback article in an act
 * that already marks articles via `art_*` subdivisions or heading classes (#289).
 * `classed` marks an HTML article heading carrying a CONVEX article-heading class
 * whose act marks subtitles explicitly (#274). `subdivisionCloseOffset` records an
 * `art_*` subdivision's closing `</div>` offset so `eli-title` acceptance stays
 * inside the article (#287). `headingEndLine` is the last line belonging to the
 * heading itself (past a multi-line `<p>` or a two-line number+keyword heading,
 * #270/#272); `headingKeys` holds the canonical Markdown-alignment key(s) of the
 * heading's line(s).
 */
type HeadingLine = ActHeading & {
  classed: boolean;
  foreign: boolean;
  headingEndLine: number;
  headingKeys: readonly string[];
  inlineTitle: boolean;
  lineIndex: number;
  subdivisionCloseOffset?: number;
};

/**
 * The opener of the first CONVEX annex container, `<div … id="anx_…">` — an OJ
 * annex (`anx_I`) or a consolidated one (`anx_1`), its appendices nested inside.
 * Annexes follow the enacting terms and the final part, so every heading from
 * there on sits in an annex. The lazy run stays inside one tag.
 */
const ANNEX_CONTAINER_RE = /<div\b[^<>]*?\bid=["']anx_/i;

/** An HTML `<div>` or `</div>` tag, closing slash in group 1, attributes in group 2. */
const DIV_TAG_RE = /<(\/?)div(?=[\s/>])([^<>]*)>/gi;

/** An HTML `id` attribute value, double- or single-quoted. */
const HTML_ID_ATTR_RE = /\bid\s*=\s*(?:"([^"]*)"|'([^']*)')/i;

/** Last dot-separated segment of a CELLAR subdivision div ID (`art_21a`, `cpt_1BIS`, `sct_2A`, `anx_IIIA`). */
const SUBDIVISION_SEGMENT_RE = /^(art|cpt|sct|anx)_(.+)$/i;

/**
 * Article-scoped `eli-title` div ID (`art_62.tit_1`, `tis_I.art_51a.tit_1`),
 * excluding chapter, section, title, and annex `eli-title` divs (#287).
 */
const ARTICLE_ELI_TITLE_ID_RE = /(?:^|\.)art_[^.]+\.tit_/i;

const SUBDIVISION_KIND: Readonly<Record<string, NumberedKind>> = {
  art: 'article',
  cpt: 'chapter',
  sct: 'section',
  anx: 'annex',
};

interface HtmlSubdivision {
  closeOffset: number;
  divOffset: number;
  kind: NumberedKind;
  rawNum: string;
}

interface DivFrame {
  isArtEliTitle: boolean;
  isArtSub: boolean;
  subIdx: number;
}

/**
 * Collect every HTML subdivision `<div id="…">` whose last dot-separated segment is
 * `art_*`, `cpt_*`, `sct_*`, or `anx_*` (#270, #271, #272) paired with its matching
 * `</div>` offset, alongside article-scoped `<div class="eli-title">` nesting events
 * (#287), in one linear pass. Skips sub-divs (`*.tit_1`, `*.par_1`, `*.sbs_1`,
 * `*.app_1`) from `subdivisions`. Emits duplicates in document order (e.g. `tis_VII.cpt_3.sct_I`).
 */
function htmlSubdivisions(html: string): {
  articleEliTitleEvents: NestingEvent[];
  subdivisions: HtmlSubdivision[];
} {
  const subdivisions: HtmlSubdivision[] = [];
  const articleEliTitleEvents: NestingEvent[] = [];
  const divStack: DivFrame[] = [];
  let artDepth = 0;
  for (const m of html.matchAll(DIV_TAG_RE)) {
    if (m[1]) {
      const frame = divStack.pop();
      if (frame) {
        if (frame.subIdx >= 0) {
          const sub = subdivisions[frame.subIdx];
          if (sub) sub.closeOffset = m.index;
        }
        if (frame.isArtSub) artDepth--;
        if (frame.isArtEliTitle) articleEliTitleEvents.push({ at: m.index, delta: -1 });
      }
      continue;
    }
    if (m[0].endsWith('/>')) continue;
    const attrs = m[2] ?? '';
    const idMatch = HTML_ID_ATTR_RE.exec(attrs);
    const id = idMatch?.[1] ?? idMatch?.[2] ?? '';
    const lastSeg = id ? id.slice(id.lastIndexOf('.') + 1) : '';
    const segMatch = lastSeg ? SUBDIVISION_SEGMENT_RE.exec(lastSeg) : null;
    const kind = segMatch ? SUBDIVISION_KIND[(segMatch[1] ?? '').toLowerCase()] : undefined;
    let subIdx = -1;
    let isArtSub = false;
    if (kind && segMatch?.[2]) {
      subIdx = subdivisions.length;
      subdivisions.push({
        divOffset: m.index,
        closeOffset: html.length,
        kind,
        rawNum: segMatch[2],
      });
      if (kind === 'article') {
        isArtSub = true;
        artDepth++;
      }
    }
    let isArtEliTitle = false;
    if (
      artDepth > 0 &&
      attrs.includes('eli-title') &&
      parseClassList(attrs).includes('eli-title') &&
      (!id || ARTICLE_ELI_TITLE_ID_RE.test(id))
    ) {
      isArtEliTitle = true;
      articleEliTitleEvents.push({ at: m.index, delta: 1 });
    }
    divStack.push({ isArtEliTitle, isArtSub, subIdx });
  }
  return { articleEliTitleEvents, subdivisions };
}

/**
 * Canonical alignment key for matching an HTML heading's text against a Markdown line:
 * strips ATX heading hashes, Markdown backslash escapes, script marks (`^`, `_`),
 * emphasis stars (`*`), and all whitespace, then lowercases. Makes HTML `Artigo 21. o -A`
 * and Markdown `Artigo 21.o\-A`, or HTML `CHAPTER I CO 2 EMISSIONS` and Markdown
 * `CHAPTER I CO\_2 EMISSIONS`, map to the exact same key.
 */
function headingMatchKey(text: string): string {
  return plainMarkdown(text)
    .replace(/^\s*#{1,6}\s+/, '')
    .replaceAll('*', '')
    .replace(/\s+/g, '')
    .toLowerCase();
}

/** Precompute for every line index `i` the next index `> i` with non-empty `visible` text, or `-1`. */
function nextNonEmptyLines(lines: readonly RawLine[]): Int32Array {
  const next = new Int32Array(lines.length);
  let last = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    next[i] = last;
    if (lines[i]?.visible) last = i;
  }
  return next;
}

/**
 * Tags that open or end a `<p>` element, for reading the enclosing paragraph's
 * class list at ascending offsets. `<p …>` opens a paragraph (replacing any
 * unclosed previous `<p>`), a self-closing `<p …/>` encloses nothing, and `</p>`
 * or another block opener/closer ends any open `<p>`. `[^<>]` keeps each match
 * attempt inside one tag, so a run of unclosed openers costs one pass.
 */
const PARAGRAPH_SPAN_TAG_RE =
  /<(\/?)(?:(p)|(?:div|table|thead|tbody|tfoot|tr|td|th|hr|h[1-6]|ul|ol|li|blockquote|body))(?=[\s/>])([^<>]*)>/gi;

/** An HTML `class` attribute value, double- or single-quoted. */
const HTML_CLASS_ATTR_RE = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i;

/** Empty class list reused outside any `<p>` or on an unclassed `<p>`. */
const EMPTY_CLASSES: readonly string[] = [];

/**
 * A consolidated text's quoted heading class (`title-article-quoted`, etc.) —
 * amending text quoted outside a numbering table, still foreign (#106).
 */
const QUOTED_HEADING_CLASS_RE = /^title-[a-z0-9-]+-quoted$/i;

/**
 * CONVEX article heading classes whose acts carry explicit subtitle classes when
 * an article is titled (#274): consolidated (`title-article-norm`), modern OJ
 * (`oj-ti-art`), and older CONVEX OJ / treaty (`ti-art`).
 */
const ARTICLE_HEADING_CLASSES = new Set(['title-article-norm', 'oj-ti-art', 'ti-art']);

/** Explicit article subtitle classes paired with {@link ARTICLE_HEADING_CLASSES} (#274). */
const ARTICLE_SUBTITLE_CLASSES = new Set(['stitle-article-norm', 'oj-sti-art', 'sti-art']);

/**
 * True when `label` is a CELLAR consolidated amendment marker (`▼M8`, `▼M28 M32`,
 * `▼A1`, `▼B`, `►M8`, `◄`): a triangle arrow optionally followed by space-separated
 * `<LETTER><digits?>` codes. Single-pass character scan — strictly linear on any length.
 */
function isAmendmentMarkerLabel(label: string): boolean {
  const head = label[0];
  if (head !== '▼' && head !== '►' && head !== '◄') return false;
  let i = 1;
  if (i === label.length) return true;
  if (label[i] === ' ') {
    i++;
    if (i === label.length) return false;
  }
  while (i < label.length) {
    const code = label.charCodeAt(i);
    if (code < 65 || code > 90) return false; // A-Z
    i++;
    while (i < label.length) {
      const d = label.charCodeAt(i);
      if (d < 48 || d > 57) break; // 0-9
      i++;
    }
    if (i === label.length) return true;
    if (label[i] !== ' ') return false;
    i++;
    if (i === label.length) return false;
  }
  return true;
}

/**
 * True when a Markdown line's visible text is a standalone amendment marker
 * rendered from `<p class="modref">` (#266): `[▼M8](url "title")`,
 * `[▼M28 M32](url "title")`, `[▼A1](url "title")`, deleted-block
 * `[▼M9](url "title") —————`, or the unlinked marker alone. Linear-time scan.
 */
function isMarkdownAmendmentMarker(visible: string): boolean {
  const first = visible[0];
  if (first !== '[' && first !== '▼' && first !== '►' && first !== '◄') return false;
  // Strip optional trailing " —————" deletion dashes.
  let end = visible.length;
  while (end > 0) {
    const ch = visible[end - 1];
    if (ch === '—' || ch === '–' || ch === '-') end--;
    else break;
  }
  if (end < visible.length) {
    if (end === 0 || visible[end - 1] !== ' ') return false;
    end--;
  }
  const body = end === visible.length ? visible : visible.slice(0, end);
  if (first !== '[') return isAmendmentMarkerLabel(body);
  if (!body.endsWith(')')) return false;
  const mid = body.indexOf('](');
  if (mid === -1 || !isAmendmentMarkerLabel(body.slice(1, mid))) return false;
  const target = body.slice(mid + 2, -1);
  if (!target) return false;
  const space = target.indexOf(' ');
  if (space === -1) return !target.includes(')');
  if (space === 0 || target.slice(0, space).includes(')')) return false;
  const linkTitle = target.slice(space + 1);
  return (
    linkTitle.length >= 2 &&
    linkTitle.startsWith('"') &&
    linkTitle.indexOf('"', 1) === linkTitle.length - 1
  );
}

/**
 * An unclassed article's body line rather than a subtitle (#274): opens with a
 * paragraph number or parenthesized cross-reference (`1.`, `(ex Article 6 TEC)`),
 * or closes with sentence/clause punctuation (`.`, `:`, `;`, `,`).
 */
const UNCLASSED_ARTICLE_BODY_RE = /^[\d(]|[.:;,]$/;

interface ParagraphEvent {
  at: number;
  classes: readonly string[];
  /** Monotonic positive ID when `<p>` opens; `0` outside `<p>`. */
  id: number;
}

interface ParagraphInfo {
  classes: readonly string[];
  /** Offset where this `<p>` closes (the next paragraph-span event, or `Infinity`), for grouping multi-line `<p>` headings. */
  endAt: number;
  id: number;
}

const OUTSIDE_PARAGRAPH: ParagraphInfo = {
  classes: EMPTY_CLASSES,
  endAt: Number.POSITIVE_INFINITY,
  id: 0,
};

/** Extract the whitespace-separated CSS class tokens from a `<p>` tag's attributes. */
function parseClassList(attributes: string): readonly string[] {
  const match = HTML_CLASS_ATTR_RE.exec(attributes);
  const raw = (match?.[1] ?? match?.[2] ?? '').trim();
  return raw ? raw.split(/\s+/) : EMPTY_CLASSES;
}

/** Every `<p>` open/close boundary in an HTML body, in ascending offset order, in one pass. */
function paragraphEvents(content: string): ParagraphEvent[] {
  const events: ParagraphEvent[] = [];
  let nextId = 1;
  for (const m of content.matchAll(PARAGRAPH_SPAN_TAG_RE)) {
    const isOpenP = !m[1] && m[2] !== undefined && !m[0].endsWith('/>');
    events.push({
      at: m.index,
      classes: isOpenP ? parseClassList(m[3] ?? '') : EMPTY_CLASSES,
      id: isOpenP ? nextId++ : 0,
    });
  }
  return events;
}

/**
 * A reader of the enclosing `<p>` element's class list and end offset at `at`, for
 * positions asked in ascending order.
 */
function paragraphInfoFrom(events: readonly ParagraphEvent[]): (at: number) => ParagraphInfo {
  let next = 0;
  let active: ParagraphInfo = OUTSIDE_PARAGRAPH;
  return (at) => {
    for (let event = events[next]; event && event.at < at; event = events[++next]) {
      active =
        event.id > 0
          ? {
              classes: event.classes,
              endAt: events[next + 1]?.at ?? Number.POSITIVE_INFINITY,
              id: event.id,
            }
          : OUTSIDE_PARAGRAPH;
    }
    return active;
  };
}

/**
 * A reader of the enclosing `<p>` element's class list at `at`, for positions
 * asked in ascending order.
 */
function paragraphClassesFrom(
  events: readonly ParagraphEvent[],
): (at: number) => readonly string[] {
  const info = paragraphInfoFrom(events);
  return (at) => info(at).classes;
}

/** Offset within `raw` of the line's first character past leading whitespace and complete tags. */
function firstVisibleOffset(raw: string): number {
  LEADING_MARKUP_RE.lastIndex = 0;
  LEADING_MARKUP_RE.exec(raw);
  return LEADING_MARKUP_RE.lastIndex;
}

/**
 * Collect the full visible text of the `<p>` (or bare line) starting at `startLine`,
 * stopping before `limitOffset` or when the `<p>` closes. Multi-line paragraphs join
 * their raw HTML before stripping tags so inline elements broken across lines (e.g.
 * `<a href="…"\n title="…">`) decode cleanly instead of leaking raw markup. Returns
 * the decoded text and the last line index wholly inside that paragraph.
 */
function readHtmlParagraph(
  lines: readonly RawLine[],
  startLine: number,
  pEndAt: number,
  limitOffset: number,
  isInParagraph: boolean,
): { endLine: number; text: string } {
  const first = lines[startLine];
  if (!first) return { endLine: startLine, text: '' };
  if (!isInParagraph) return { endLine: startLine, text: first.visible };
  const bound = Math.min(pEndAt, limitOffset);
  const firstEnd = first.offset + first.raw.length;
  const nextLine = lines[startLine + 1];
  if (firstEnd <= bound && (!nextLine || nextLine.offset >= bound)) {
    return { endLine: startLine, text: first.visible };
  }
  const rawParts: string[] = [
    firstEnd > bound ? first.raw.slice(0, Math.max(0, bound - first.offset)) : first.raw,
  ];
  let endLine = startLine;
  for (let k = startLine + 1; k < lines.length; k++) {
    const ln = lines[k];
    if (!ln || ln.offset >= bound) break;
    const lnEnd = ln.offset + ln.raw.length;
    if (lnEnd > bound) {
      rawParts.push(ln.raw.slice(0, bound - ln.offset));
      break;
    }
    rawParts.push(ln.raw);
    endLine = k;
  }
  return { endLine, text: visibleText(rawParts.join(' ')) };
}

/**
 * Detect structural headings in a text-only pass (standalone Markdown, or unconsumed
 * HTML lines without subdivision IDs). Handles single-line headings and two-line
 * number + keyword chapter/section headings for number-first languages (#272).
 */
function textHeadingLines(
  lines: readonly RawLine[],
  nextVisible: Int32Array,
  vocabulary: Vocabulary,
  consumed?: Uint8Array,
  htmlMeta?: {
    annexStart: number;
    pEvents: readonly ParagraphEvent[];
    tableEvents: readonly NestingEvent[];
  },
): HeadingLine[] {
  const tableDepth = htmlMeta ? nestingDepthFrom(htmlMeta.tableEvents) : undefined;
  const pClasses = htmlMeta ? paragraphClassesFrom(htmlMeta.pEvents) : undefined;
  const annexStart = htmlMeta ? htmlMeta.annexStart : -1;
  const found: HeadingLine[] = [];

  for (let i = 0; i < lines.length; i++) {
    if (consumed?.[i]) continue;
    const ln = lines[i];
    if (!ln?.visible) continue;

    const c = ln.joinedHeading ?? classifyStructural(ln.visible, vocabulary);
    if (c) {
      const at = ln.offset + firstVisibleOffset(ln.raw);
      const classes = pClasses ? pClasses(at) : EMPTY_CLASSES;
      const inAnnex = annexStart !== -1 && ln.offset >= annexStart && c.kind !== 'annex';
      const quoted = ln.quoted || classes.some((cls) => QUOTED_HEADING_CLASS_RE.test(cls));
      const classed =
        c.kind === 'article' && classes.some((cls) => ARTICLE_HEADING_CLASSES.has(cls));
      found.push({
        kind: c.kind,
        number: c.number,
        label: labelFor(c.kind, c.number),
        offset: ln.offset,
        lineIndex: i,
        headingEndLine: i,
        headingKeys: [headingMatchKey(ln.visible)],
        inlineTitle: Boolean(c.title),
        classed,
        foreign: inAnnex || quoted || (tableDepth ? tableDepth(at) > 0 : false),
        ...(c.title ? { title: c.title } : {}),
      });
      continue;
    }

    // Two-line number + keyword chapter/section heading (#272) for number-first languages.
    if (!vocabulary.chapterNumberFirst && !vocabulary.sectionNumberFirst) continue;
    const nm = STANDALONE_DIVISION_NUMBER_RE.exec(ln.visible);
    if (!nm) continue;
    const kwIdx = nextVisible[i] ?? -1;
    if (kwIdx === -1 || consumed?.[kwIdx]) continue;
    const kwLine = lines[kwIdx];
    if (!kwLine) continue;
    let twoKind: 'chapter' | 'section' | undefined;
    if (vocabulary.chapterNumberFirst && vocabulary.chapterWord.test(kwLine.visible)) {
      twoKind = 'chapter';
    } else if (vocabulary.sectionNumberFirst && vocabulary.sectionWord.test(kwLine.visible)) {
      twoKind = 'section';
    }
    if (!twoKind) continue;

    const at = ln.offset + firstVisibleOffset(ln.raw);
    const classes = pClasses ? pClasses(at) : EMPTY_CLASSES;
    const inAnnex = annexStart !== -1 && ln.offset >= annexStart;
    const quoted = classes.some((cls) => QUOTED_HEADING_CLASS_RE.test(cls));
    const number = normalizeDivisionNumber(nm[1] ?? '');
    found.push({
      kind: twoKind,
      number,
      label: labelFor(twoKind, number),
      offset: ln.offset,
      lineIndex: i,
      headingEndLine: kwIdx,
      headingKeys: [headingMatchKey(ln.visible), headingMatchKey(kwLine.visible)],
      inlineTitle: false,
      classed: false,
      foreign: inAnnex || quoted || (tableDepth ? tableDepth(at) > 0 : false),
    });
    i = kwIdx;
  }
  return found;
}

/**
 * Strip trailing parenthesized footnote references (`(1)`, `( 1 )`, `(*)`, `(1) (2)`)
 * from an annex heading line in linear time, leaving every other line unchanged.
 */
function stripTrailingFootnote(text: string): string {
  let end = text.length;
  while (end > 0) {
    let cur = end;
    while (cur > 0 && isWhitespaceCode(text.charCodeAt(cur - 1))) cur--;
    if (cur === 0 || text.charCodeAt(cur - 1) !== 41) break; // ')'
    let i = cur - 1;
    while (i > 0 && isWhitespaceCode(text.charCodeAt(i - 1))) i--;
    const tokenEnd = i;
    if (i > 0 && text.charCodeAt(i - 1) === 42) {
      while (i > 0 && text.charCodeAt(i - 1) === 42) i--; // '*'
    } else {
      while (i > 0 && text.charCodeAt(i - 1) >= 48 && text.charCodeAt(i - 1) <= 57) i--;
    }
    if (i === tokenEnd) break;
    while (i > 0 && isWhitespaceCode(text.charCodeAt(i - 1))) i--;
    if (i === 0 || text.charCodeAt(i - 1) !== 40) break; // '('
    i--;
    while (i > 0 && isWhitespaceCode(text.charCodeAt(i - 1))) i--;
    end = i;
  }
  return end === text.length ? text : text.slice(0, end);
}

/**
 * Every structural (non-recital) heading in an HTML body, in document order:
 * subdivision `<div id="…">` elements first (`art_*`, `cpt_*`, `sct_*`, `anx_*`,
 * #270/#271/#272), then text-pattern fallback on unconsumed lines (for bodies or
 * annexes lacking subdivision IDs, and for in-table quoted headings without IDs).
 */
function htmlHeadingLines(
  content: string,
  lines: readonly RawLine[],
  vocabulary: Vocabulary,
  tableEvents: readonly NestingEvent[],
  pEvents: readonly ParagraphEvent[],
  subdivisions: readonly HtmlSubdivision[],
): HeadingLine[] {
  const annexStart = content.search(ANNEX_CONTAINER_RE);
  const nextVisible = nextNonEmptyLines(lines);
  const idHeadings: HeadingLine[] = [];
  let consumed: Uint8Array | undefined;

  if (subdivisions.length > 0) {
    const tableDepth = nestingDepthFrom(tableEvents);
    const pInfo = paragraphInfoFrom(pEvents);
    consumed = new Uint8Array(lines.length);
    const englishVocabulary = vocabularyFor('EN');

    let lineCursor = 0;
    for (let s = 0; s < subdivisions.length; s++) {
      const sub = subdivisions[s] as HtmlSubdivision;
      const intervalEnd = Math.min(
        sub.closeOffset,
        subdivisions[s + 1]?.divOffset ?? content.length,
      );
      while (lineCursor < lines.length && (lines[lineCursor]?.offset ?? 0) < sub.divOffset) {
        lineCursor++;
      }
      // Locate the first non-empty, non-modref line inside this subdivision before any child subdivision.
      let startLine = -1;
      let startInfo: ParagraphInfo = OUTSIDE_PARAGRAPH;
      let startAt = 0;
      for (let li = lineCursor; li < lines.length; li++) {
        const ln = lines[li];
        if (!ln || ln.offset >= intervalEnd) break;
        if (!ln.visible) continue;
        const at = ln.offset + firstVisibleOffset(ln.raw);
        const info = pInfo(at);
        if (info.classes.includes('modref')) continue;
        startLine = li;
        startInfo = info;
        startAt = at;
        break;
      }
      if (startLine === -1) continue;

      const p1 = readHtmlParagraph(
        lines,
        startLine,
        startInfo.endAt,
        intervalEnd,
        startInfo.id > 0,
      );
      let headingEndLine = p1.endLine;
      let headingKeys: readonly string[] = [headingMatchKey(p1.text)];

      // Two-line number + keyword chapter/section heading (#272): advance past the keyword `<p>`.
      let isTwoLine = false;
      if (
        (sub.kind === 'chapter' || sub.kind === 'section') &&
        STANDALONE_DIVISION_NUMBER_RE.test(p1.text)
      ) {
        const kwStart = nextVisible[p1.endLine] ?? -1;
        const kwLn = kwStart === -1 ? undefined : lines[kwStart];
        if (kwLn && kwLn.offset < intervalEnd) {
          const kwAt = kwLn.offset + firstVisibleOffset(kwLn.raw);
          const kwInfo = pInfo(kwAt);
          const p2 = readHtmlParagraph(lines, kwStart, kwInfo.endAt, intervalEnd, kwInfo.id > 0);
          const kwWord = sub.kind === 'chapter' ? vocabulary.chapterWord : vocabulary.sectionWord;
          if (kwWord.test(p2.text)) {
            headingEndLine = p2.endLine;
            headingKeys = [headingMatchKey(p1.text), headingMatchKey(p2.text)];
            isTwoLine = true;
          }
        }
      }

      let number = normalizeDivisionNumber(sub.rawNum);
      let title: string | undefined;
      let inlineTitle = false;
      if (sub.kind === 'annex') {
        // Require a singular annex heading (#288), rejecting plural index containers (`anx_ES`/`anx_S`/`anx_N`),
        // while tolerating trailing footnote markers such as `(1)` or `(*)` on the heading paragraph.
        const annexHead = stripTrailingFootnote(p1.text);
        const am =
          vocabulary.formexAnnex.exec(annexHead) ??
          (vocabulary === englishVocabulary ? null : englishVocabulary.formexAnnex.exec(annexHead));
        const rawAnnexNum = am?.[1] ?? '';
        if (
          !am ||
          (rawAnnexNum &&
            !isValidDivisionNumber(rawAnnexNum) &&
            !SINGLE_UPPER_LETTER_RE.test(rawAnnexNum))
        ) {
          continue;
        }
        number = rawAnnexNum ? normalizeDivisionNumber(rawAnnexNum) : '';
        const inline = am[2]?.trim();
        if (inline) {
          title = inline;
          inlineTitle = true;
        }
      } else if (!isTwoLine && (sub.kind === 'chapter' || sub.kind === 'section')) {
        const cm = vocabulary.lines[sub.kind].exec(p1.text);
        const inline = cm?.[2];
        if (cm && isValidDivisionNumber(cm[1] ?? '') && inline && isCapitalized(inline)) {
          title = inline;
          inlineTitle = true;
        }
      }

      for (let k = startLine; k <= headingEndLine; k++) consumed[k] = 1;
      lineCursor = headingEndLine + 1;

      const startLineObj = lines[startLine] as RawLine;
      const inAnnex =
        annexStart !== -1 && startLineObj.offset >= annexStart && sub.kind !== 'annex';
      const quoted = startInfo.classes.some((cls) => QUOTED_HEADING_CLASS_RE.test(cls));
      const classed =
        sub.kind === 'article' && startInfo.classes.some((cls) => ARTICLE_HEADING_CLASSES.has(cls));
      idHeadings.push({
        kind: sub.kind,
        number,
        label: labelFor(sub.kind, number),
        offset: startLineObj.offset,
        lineIndex: startLine,
        headingEndLine,
        headingKeys,
        inlineTitle,
        classed,
        foreign: inAnnex || quoted || tableDepth(startAt) > 0,
        ...(sub.kind === 'article' ? { subdivisionCloseOffset: sub.closeOffset } : {}),
        ...(title ? { title } : {}),
      });
    }
  }

  const fallbackHeadings = textHeadingLines(lines, nextVisible, vocabulary, consumed, {
    annexStart,
    pEvents,
    tableEvents,
  });
  // When the body marks articles via `art_*` subdivisions or heading classes, unclassed
  // fallback article lines (e.g. a list item reading only `"Article 72c."`) are cross-references,
  // not structural articles (#289). Marking them `foreign` excludes them in HTML and lets
  // aligned Markdown either drop bare-line echoes or stay aligned when merged into a list line.
  const hasStructuredArticles =
    idHeadings.some((h) => h.kind === 'article' && !h.foreign) ||
    fallbackHeadings.some((h) => h.kind === 'article' && h.classed && !h.foreign);
  if (hasStructuredArticles) {
    for (const h of fallbackHeadings) {
      if (h.kind === 'article' && !h.classed) h.foreign = true;
    }
  }
  if (idHeadings.length === 0) return fallbackHeadings;
  if (fallbackHeadings.length === 0) return idHeadings;
  const merged = [...idHeadings, ...fallbackHeadings];
  merged.sort((a, b) => a.lineIndex - b.lineIndex);
  return merged;
}

/**
 * Resolve titles for an HTML body's own headings in document order:
 * 1. Skip leading `<p class="modref">…</p>` amendment-marker blocks (#266).
 * 2. Reject candidates inside a `<table>` (#263).
 * 3. Read the full candidate `<p>` so multi-line inline tags decode cleanly.
 * 4. Reject structural headings and titles over 200 characters.
 * 5. For articles (#274, #287): drop leading `(` (old treaty numbering), accept an
 *    explicit subtitle class OR an article-scoped `<div class="eli-title">` after a
 *    classed heading, and reject body-like lines after an unclassed heading.
 *
 * Each heading scans from `headingEndLine + 1` (past any multi-line heading `<p>` or
 * two-line number+keyword heading, #270/#272) up to the next own heading's line, so `at`
 * advances strictly monotonically for the forward-only table, paragraph, and `eli-title`
 * readers.
 */
function resolveHtmlTitles(
  own: readonly HeadingLine[],
  lines: readonly RawLine[],
  vocabulary: Vocabulary,
  tableEvents: readonly NestingEvent[],
  pEvents: readonly ParagraphEvent[],
  articleEliTitleEvents: readonly NestingEvent[],
): void {
  const tableDepth = nestingDepthFrom(tableEvents);
  const pInfo = paragraphInfoFrom(pEvents);
  const articleEliTitleDepth = nestingDepthFrom(articleEliTitleEvents);
  for (let k = 0; k < own.length; k++) {
    const h = own[k] as HeadingLine;
    if (h.title) continue;
    const limit = own[k + 1]?.lineIndex ?? lines.length;
    const limitOffset = lines[limit]?.offset ?? Number.POSITIVE_INFINITY;
    for (let j = h.headingEndLine + 1; j < limit; j++) {
      const line = lines[j];
      if (!line?.visible) continue;
      const at = line.offset + firstVisibleOffset(line.raw);
      const info = pInfo(at);
      if (info.classes.includes('modref')) continue;
      if (tableDepth(at) > 0) break;
      const p = readHtmlParagraph(lines, j, info.endAt, limitOffset, info.id > 0);
      const title = p.text;
      if (!title) {
        j = p.endLine;
        continue;
      }
      if (classifyStructural(title, vocabulary) || title.length > 200) break;
      if (h.kind === 'article') {
        if (title.startsWith('(')) break;
        if (h.classed) {
          const inArticleEliTitle =
            h.subdivisionCloseOffset !== undefined &&
            at < h.subdivisionCloseOffset &&
            articleEliTitleDepth(at) > 0;
          if (
            !inArticleEliTitle &&
            !info.classes.some((cls) => ARTICLE_SUBTITLE_CLASSES.has(cls))
          ) {
            break;
          }
        } else if (UNCLASSED_ARTICLE_BODY_RE.test(title)) {
          break;
        }
      }
      h.title = title;
      break;
    }
  }
}

/** Parse an HTML body's lines, all detected headings, and its own headings with resolved titles. */
function parseHtmlHeadings(
  html: string,
  vocabulary: Vocabulary,
  proposal: boolean,
): {
  html: string;
  found: HeadingLine[];
  lines: RawLine[];
  own: HeadingLine[];
  pEvents: ParagraphEvent[];
  preamble?: ProposalPreamble;
} {
  const tableEvents = nestingEvents(html, TABLE_TAG_RE);
  const pEvents = paragraphEvents(html);
  const preamble = proposal ? proposalPreamble(html, pEvents, vocabulary) : undefined;
  const lines = preamble?.lines ?? splitLines(html, true);
  const { subdivisions, articleEliTitleEvents } = htmlSubdivisions(html);
  const found = htmlHeadingLines(html, lines, vocabulary, tableEvents, pEvents, subdivisions);
  const own = found.filter((h) => !h.foreign);
  resolveHtmlTitles(own, lines, vocabulary, tableEvents, pEvents, articleEliTitleEvents);
  return { html, found, lines, own, pEvents, ...(preamble && { preamble }) };
}

/**
 * Resolve titles for a Markdown body's own headings. When aligned with its source
 * HTML, each heading follows the source HTML's title verdict (#263, #266, #274)
 * while reading the title string from Markdown so script-mark flattening (#254)
 * applies. Without aligned source HTML, skips standalone amendment-marker lines,
 * rejects GFM table rows (`|`), and applies the unclassed article rule.
 */
function resolveMarkdownTitles(
  structural: readonly HeadingLine[],
  lines: readonly RawLine[],
  vocabulary: Vocabulary,
  sourceOwn: readonly HeadingLine[] | undefined,
): void {
  for (let k = 0; k < structural.length; k++) {
    const h = structural[k] as HeadingLine;
    const src = sourceOwn?.[k];
    if (sourceOwn !== undefined && src?.title === undefined) {
      delete h.title;
      continue;
    }
    if (h.title) {
      h.title = flattenScriptMarks(h.title);
      continue;
    }
    if (src?.inlineTitle && src.title) {
      h.title = flattenScriptMarks(src.title);
      continue;
    }
    const limit = structural[k + 1]?.lineIndex ?? lines.length;
    for (let j = h.headingEndLine + 1; j < limit; j++) {
      const line = lines[j];
      if (!line?.visible) continue;
      if (isMarkdownAmendmentMarker(line.visible)) continue;
      if (sourceOwn === undefined && line.visible.startsWith('|')) break;
      const title = flattenScriptMarks(line.visible);
      if (classifyStructural(line.visible, vocabulary) || title.length > 200) break;
      if (
        sourceOwn === undefined &&
        h.kind === 'article' &&
        UNCLASSED_ARTICLE_BODY_RE.test(title)
      ) {
        break;
      }
      h.title = title;
      break;
    }
  }
}

/** One candidate Markdown heading location for HTML-to-Markdown alignment. */
interface MarkdownCandidate {
  headingEndLine: number;
  headingKeys: readonly string[];
  inlineTitle: boolean;
  lineIndex: number;
  offset: number;
  title?: string;
}

/** True when two heading key arrays match element for element. */
function sameKeys(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((key, i) => key === b[i]);
}

/**
 * Collect candidate Markdown heading positions from both the source HTML's heading keys
 * (so inserted articles such as `Article 21 bis` or mixed-language Irish headings that
 * text patterns alone do not classify are still located, #270) and the Markdown text-pattern
 * scan (so extra Markdown headings with no HTML counterpart still fail alignment cleanly, #106).
 */
function markdownCandidates(
  lines: readonly RawLine[],
  nextVisible: Int32Array,
  textFound: readonly HeadingLine[],
  source: readonly HeadingLine[],
): MarkdownCandidate[] {
  const singleKeys = new Set<string>();
  const pairKeys = new Map<string, Set<string>>();
  for (const h of source) {
    const [first, second] = h.headingKeys;
    if (!first) continue;
    if (second !== undefined) {
      let seconds = pairKeys.get(first);
      if (!seconds) {
        seconds = new Set<string>();
        pairKeys.set(first, seconds);
      }
      seconds.add(second);
    } else {
      singleKeys.add(first);
    }
  }

  const textByLine = new Map<number, HeadingLine>();
  for (const h of textFound) textByLine.set(h.lineIndex, h);

  const candidates: MarkdownCandidate[] = [];
  const lineKeys: string[] = new Array(lines.length);
  const keyOf = (i: number): string => {
    let k = lineKeys[i];
    if (k === undefined) {
      k = headingMatchKey(lines[i]?.visible ?? '');
      lineKeys[i] = k;
    }
    return k;
  };

  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (!ln?.visible) continue;
    const textHit = textByLine.get(i);
    const k1 = keyOf(i);
    const seconds = pairKeys.get(k1);
    if (seconds) {
      const k2Idx = nextVisible[i] ?? -1;
      if (k2Idx !== -1 && seconds.has(keyOf(k2Idx))) {
        candidates.push({
          lineIndex: i,
          headingEndLine: k2Idx,
          headingKeys: [k1, keyOf(k2Idx)],
          offset: ln.offset,
          inlineTitle: false,
        });
        i = k2Idx;
        continue;
      }
    }
    if (singleKeys.has(k1)) {
      candidates.push({
        lineIndex: i,
        headingEndLine: i,
        headingKeys: [k1],
        offset: ln.offset,
        inlineTitle: textHit?.inlineTitle ?? false,
        ...(textHit?.title ? { title: textHit.title } : {}),
      });
      continue;
    }
    if (textHit) {
      candidates.push({
        lineIndex: textHit.lineIndex,
        headingEndLine: textHit.headingEndLine,
        headingKeys: textHit.headingKeys,
        offset: textHit.offset,
        inlineTitle: textHit.inlineTitle,
        ...(textHit.title ? { title: textHit.title } : {}),
      });
      if (textHit.headingEndLine > i) i = textHit.headingEndLine;
    }
  }
  return candidates;
}

/** Build a Markdown {@link HeadingLine} from an aligned source HTML heading and its Markdown placement. */
function placeMarkdownHeading(candidate: MarkdownCandidate, src: HeadingLine): HeadingLine {
  return {
    kind: src.kind,
    number: src.number,
    label: src.label,
    offset: candidate.offset,
    lineIndex: candidate.lineIndex,
    headingEndLine: candidate.headingEndLine,
    headingKeys: candidate.headingKeys,
    inlineTitle: candidate.inlineTitle,
    classed: src.classed,
    foreign: false,
    ...(candidate.inlineTitle && candidate.title ? { title: candidate.title } : {}),
  };
}

/**
 * Align Markdown candidate headings against the source HTML the Markdown was rendered
 * from to transfer heading identity (`kind`, `number`, `label`) and foreign verdicts
 * (#106, #157, #270, #271, #272). A foreign HTML heading may be passed over when Markdown
 * conversion dropped or reshaped it (e.g. a TOC table rendered as GFM rows or a quoted
 * heading merged onto a quote mark). When a Markdown candidate has no counterpart, or an
 * own HTML heading would be passed over, alignment fails (`aligned: false`) and the
 * standalone Markdown text scan is kept. Both sequences are read once, forward only.
 */
function alignMarkdown(
  candidates: readonly MarkdownCandidate[],
  source: readonly HeadingLine[],
  sourceOwn: readonly HeadingLine[],
): { aligned: boolean; headings: HeadingLine[] } {
  // Fast path: when every foreign HTML heading vanished in Markdown (e.g. a TOC table
  // rendered as GFM rows), `candidates` matches `sourceOwn` 1-to-1. Checking this first
  // prevents a leading foreign TOC entry carrying the same heading text from greedily
  // matching the first own body heading and forcing an unaligned fallback.
  if (
    candidates.length === sourceOwn.length &&
    candidates.every((c, i) => sameKeys(c.headingKeys, sourceOwn[i]?.headingKeys ?? []))
  ) {
    return {
      aligned: true,
      headings: candidates.map((c, i) => placeMarkdownHeading(c, sourceOwn[i] as HeadingLine)),
    };
  }
  const unaligned = () => ({ aligned: false, headings: [] });
  const kept: HeadingLine[] = [];
  let next = 0;
  for (const candidate of candidates) {
    let counterpart = source[next];
    while (counterpart && !sameKeys(counterpart.headingKeys, candidate.headingKeys)) {
      if (!counterpart.foreign) return unaligned();
      counterpart = source[++next];
    }
    if (!counterpart) return unaligned();
    if (!counterpart.foreign) kept.push(placeMarkdownHeading(candidate, counterpart));
    next++;
  }
  return source.slice(next).every((h) => h.foreign)
    ? { aligned: true, headings: kept }
    : unaligned();
}

function parseTextStructure(
  content: string,
  vocabulary: Vocabulary,
  html: boolean,
  sourceHtml: string | undefined,
  proposal = false,
): DocumentStructure {
  let lines: RawLine[];
  let structural: HeadingLine[];
  let parsedSource: ReturnType<typeof parseHtmlHeadings> | undefined;

  if (html) {
    parsedSource = parseHtmlHeadings(content, vocabulary, proposal);
    lines = parsedSource.lines;
    structural = parsedSource.own;
  } else {
    lines = splitLines(content, false);
    parsedSource =
      sourceHtml === undefined ? undefined : parseHtmlHeadings(sourceHtml, vocabulary, proposal);
    const intro = parsedSource?.preamble?.intro;
    if (intro) {
      const start = lines.findIndex((line) => line.visible === intro);
      if (start >= 0) lines = lines.slice(start);
    }
    const nextVisible = nextNonEmptyLines(lines);
    const textFound = textHeadingLines(lines, nextVisible, vocabulary);
    if (parsedSource && parsedSource.found.length > 0) {
      const candidates = markdownCandidates(lines, nextVisible, textFound, parsedSource.found);
      const alignment = alignMarkdown(candidates, parsedSource.found, parsedSource.own);
      structural = alignment.aligned ? alignment.headings : textFound;
      if (structural.length > 0) {
        resolveMarkdownTitles(
          structural,
          lines,
          vocabulary,
          alignment.aligned ? parsedSource.own : undefined,
        );
      }
    } else {
      structural = textFound;
      if (structural.length > 0) {
        resolveMarkdownTitles(structural, lines, vocabulary, undefined);
      }
    }
  }

  // Prefer the body's own articles or chapters: proposals and recommendations have the
  // first, explanatory notes and annual reports the second alone. For guidance, use the
  // original markup even when Markdown resembles an act.
  const source = html ? content : sourceHtml;
  const own = parsedSource?.own ?? structural;
  const divided = own.some((h) => h.kind === 'article' || h.kind === 'chapter');
  const adoption = parsedSource && adoptionBoundary(parsedSource, html ? undefined : lines);
  if (source && !divided && !adoption && GUIDANCE_MARK_RE.test(source)) {
    const annexed = ownAnnexes(own, source.search(GUIDANCE_MARK_RE));
    // An annex can repeat the main text's headings and number its points and notes from (1).
    const annexAt = annexed.length
      ? structural.filter((h) => h.kind === 'annex').at(-annexed.length)?.offset
      : undefined;
    const sections = guidanceStructure(
      source,
      html ? undefined : content.slice(0, annexAt),
      annexed[0]?.offset,
    );
    if (sections) {
      const recitals = guidanceRecitals(lines, sections);
      const annexes = ownAnnexes(structural, sections.headings[0]?.offset ?? 0).map(
        ({ kind, number, label, offset, title }): ActHeading => ({
          kind,
          number,
          label,
          offset,
          ...(title ? { title } : {}),
        }),
      );
      return {
        headings: [...recitals, ...sections.headings, ...annexes],
        boundaries: sections.boundaries,
        ...(sections.paragraphs && recitals.length === 0
          ? { paragraphs: sections.paragraphs }
          : {}),
      };
    }
  }

  // No chapter/section/article/annex heading anywhere → not a structured act
  // (e.g. case law). Bare recital-looking markers alone don't constitute
  // detectable structure, so return nothing and let the caller degrade.
  if (structural.length === 0 && !adoption) return { headings: [], boundaries: [] };

  // A proposal can summarize chapters before its preamble or amend an act
  // without an Article 1. The adoption formula is a stronger boundary in both cases.
  const firstEnacting = Math.min(
    ...structural
      .filter((h) => h.kind === 'article' || h.kind === 'chapter' || h.kind === 'section')
      .map((h) => h.offset),
  );
  const recitals =
    adoption || Number.isFinite(firstEnacting)
      ? actRecitals(lines, firstEnacting, parsedSource, adoption)
      : [];

  const all: ActHeading[] = [
    ...structural.map(
      ({
        lineIndex: _lineIndex,
        headingEndLine: _headingEndLine,
        headingKeys: _headingKeys,
        inlineTitle: _inlineTitle,
        foreign: _foreign,
        classed: _classed,
        subdivisionCloseOffset: _subdivisionCloseOffset,
        ...h
      }) => h,
    ),
    ...recitals,
  ];
  all.sort((a, b) => a.offset - b.offset);
  let boundaries: number[] = [];
  if (html) boundaries = htmlBoundaries(content);
  else if (sourceHtml !== undefined && parsedSource) {
    boundaries = markdownBoundaries(lines, structural, sourceHtml, parsedSource.own);
  }
  return {
    headings: all,
    boundaries,
    ...(adoption && recitals.length
      ? { rankedBoundaries: [{ offset: adoption.offset, rank: RANK.recital }] }
      : {}),
  };
}

interface ProposalPreamble {
  formula: number;
  intro: string;
  lines: RawLine[];
  marker: RegExp;
}

/** Some proposals continue a numbered list from the memorandum (52011PC0141). */
const PERIOD_RECITAL_RE = /^(\d+)\\?\.(?:\s|$)/;

/** The article number may itself wrap, or the title can follow it without a break. */
function proposalHeading(raw: string, visible: string, vocabulary: Vocabulary) {
  const prefix = vocabulary.articlePrefix.exec(visible)?.[0];
  const split = raw.indexOf('\n');
  if (!prefix && split === -1) return;
  const heading = classifyStructural(prefix ?? visibleText(raw.slice(0, split)), vocabulary);
  if (!heading || heading.title || (heading.kind === 'article' && !prefix)) return;
  const title = prefix ? visible.slice(prefix.length).trim() : visibleText(raw.slice(split + 1));
  if (
    !title ||
    (UNCLASSED_ARTICLE_BODY_RE.test(title) && !(prefix && split !== -1 && title.endsWith('.')))
  )
    return;
  return { ...heading, title };
}

/**
 * Before Word styles, a proposal's preamble starts with a colon introducing
 * numbered grounds and ends with an uppercase adoption formula. Keep whole paragraphs:
 * a wrapped reference can occupy a source line just like an article number.
 */
function proposalPreamble(
  html: string,
  events: ParagraphEvent[],
  vocabulary: Vocabulary,
): ProposalPreamble | undefined {
  if (
    events.some(({ classes }) => classes.includes('Formuledadoption') || hasRecitalStyle(classes))
  ) {
    return;
  }
  const english = vocabulary === vocabularyFor('EN');
  const lines: RawLine[] = [];
  let start = -1;
  let marker: RegExp | undefined;
  let formula: number | undefined;
  let quotedFrom: number | undefined;
  for (const [index, event] of events.entries()) {
    if (!event.id) continue;
    const raw = html.slice(event.at, events[index + 1]?.at);
    const visible = visibleText(raw);
    if (!visible) continue;
    const line: RawLine = { offset: event.at, raw, visible };
    if (formula === undefined) {
      const adopted = english
        ? /^(?:HAS |HAVE )?(?:ADOPTED|DECIDED|ADOPTS?) /.test(visible)
        : marker && /^\p{Lu}/u.test(visible) && visible.includes(' ') && isCapitalized(visible);
      if (adopted) {
        // A second act in an annex can have a numbered preamble of its own.
        if (!marker) return;
        formula = event.at;
      } else if (
        english
          ? visible.toLowerCase() === 'whereas:'
          : !marker && visible.endsWith(':') && !isCapitalized(visible)
      ) {
        start = lines.length;
      } else if (start >= 0 && !marker) {
        if (RECITAL_RE.test(visible)) marker = RECITAL_RE;
        else if (PERIOD_RECITAL_RE.test(visible)) marker = PERIOD_RECITAL_RE;
        // Recasts put revision markers between the introduction and first recital.
        else if (!/^(?:new$|[òðê] )/i.test(visible)) start = -1;
      }
    } else {
      const heading = proposalHeading(raw, visible, vocabulary);
      if (heading) line.joinedHeading = heading;
      if (quotedFrom === undefined && /^["“‘]/.test(visible)) {
        const opening = visible.slice(1).trimStart();
        if (vocabulary.articlePrefix.test(opening) || vocabulary.lines.article.test(opening)) {
          quotedFrom = lines.length;
        }
      }
      if (quotedFrom !== undefined && /["”’][.;,]?$/.test(visible)) {
        for (const quoted of lines.slice(quotedFrom)) quoted.quoted = true;
        line.quoted = true;
        quotedFrom = undefined;
      }
    }
    lines.push(line);
  }
  const intro = lines[start]?.visible;
  return intro && marker && formula !== undefined
    ? { intro, formula, marker, lines: lines.slice(start) }
    : undefined;
}

/** Locate the enacting formula in the same language and format as the body. */
function adoptionBoundary(
  { html, pEvents, preamble }: ReturnType<typeof parseHtmlHeadings>,
  markdown?: readonly RawLine[],
) {
  const formula =
    preamble?.formula ?? pEvents.find((event) => event.classes.includes('Formuledadoption'))?.at;
  if (formula === undefined) return;
  const sourceOffset = lineAnchored(html, formula);
  if (!markdown) return { sourceOffset, offset: sourceOffset };
  const words = withoutScriptChars(openingWords(html, formula));
  if (!words) return;
  const line = markdown.find((entry) => plainMarkdown(entry.visible).startsWith(words));
  return line ? { sourceOffset, offset: line.offset } : undefined;
}

/** A class marking a section heading in guidance: Official Journal, or Word in any letter case. */
const GUIDANCE_MARK_RE = /ti-grseq-1|Heading[123]/i;

/**
 * The annexes of guidance whose first section heading stands at `start`, without those
 * its contents list names ahead of it: an annex before the first heading whose number
 * a later one carries too.
 */
function ownAnnexes(headings: readonly HeadingLine[], start: number): HeadingLine[] {
  const annexes = headings.filter((h) => h.kind === 'annex');
  const later = new Set(annexes.filter((h) => h.offset >= start).map((h) => h.number));
  return annexes.filter((h) => h.offset >= start || !later.has(h.number));
}

/**
 * Word proposals can number objectives in the explanatory memorandum just
 * like the act's recitals (#320). Word can also switch styles partway through
 * a recital run (#328). Keep each consecutive run containing an explicit
 * recital, even when the first or last paragraph uses another style.
 */
function actRecitals(
  lines: readonly RawLine[],
  end: number,
  source: ReturnType<typeof parseHtmlHeadings> | undefined,
  adoption: ReturnType<typeof adoptionBoundary>,
): ActHeading[] {
  if (source?.preamble && adoption) {
    return recitalsBefore(lines, adoption.offset, undefined, source.preamble.marker);
  }
  if (!source || (!adoption && !source.pEvents.some((p) => hasRecitalStyle(p.classes)))) {
    return recitalsBefore(lines, end);
  }
  const paragraph = paragraphInfoFrom(source.pEvents);
  const sourceEnd =
    adoption?.sourceOffset ?? source.own.find((h) => h.kind !== 'annex')?.offset ?? 0;
  const explicitNumbers = new Set<number>();
  const keep: ('explicit' | 'inferred' | 'skip')[] = [];
  const tableAt = outermostOpenTableTracker(source.html);
  let lastTable: number | undefined;
  let inDataTable = false;
  let previousParagraph = 0;
  let previousNumber = -1;
  let runStart = 0;
  const markers = recitalsBefore(source.lines, sourceEnd, (line, number) => {
    const start = firstVisibleOffset(line.raw);
    const { id, classes } = paragraph(line.offset + start);
    // A footnote reference on a continuation line is still inside the same paragraph.
    if (id && id === previousParagraph) return false;
    const separated = id !== previousParagraph + 1;
    previousParagraph = id;
    const prefix = line.raw.slice(0, start);
    const explicit = hasRecitalStyle(classes);
    const deleted = /CR(?:MinorChange|Refonte)?Deleted/i.test(prefix);
    const note =
      /(?:foot|end)note/i.test(prefix) || classes.some((name) => /(?:foot|end)note/i.test(name));
    // Do not reach backwards across a separate paragraph such as “Whereas”.
    if (number !== previousNumber + 1 || (separated && keep[runStart] === 'skip')) {
      runStart = keep.length;
    }
    previousNumber = number;
    const table = tableAt(line.offset + start);
    if (table !== lastTable) {
      lastTable = table;
      inDataTable =
        table !== undefined &&
        isMarkedDataTable(source.html.slice(table, source.html.indexOf('>', table)));
    }
    if (note || (deleted && !explicit) || inDataTable) {
      keep.push('skip');
      runStart = keep.length;
    } else if (explicit) {
      if (keep[runStart] === 'skip') keep.fill('inferred', runStart);
      // Some revisions strike only the number (52021PC0558). A live
      // counterpart with the same number takes precedence when present.
      if (!deleted) explicitNumbers.add(number);
      keep.push(deleted ? 'inferred' : 'explicit');
    } else {
      keep.push(keep[runStart] && keep[runStart] !== 'skip' ? 'inferred' : 'skip');
    }
    return true;
  });
  const limit = adoption?.offset ?? end;
  if (!explicitNumbers.size) {
    // Without a named style, a complete run ending at the formula can
    // still distinguish recitals from an earlier numbered memorandum.
    const candidates = recitalsBefore(lines, limit);
    const first = candidates.findLastIndex((marker) => marker.number === '1');
    if (adoption && first > 0) {
      const run = candidates.slice(first);
      if (run.every((m, i) => Number(m.number) === i + 1)) return run;
    }
    return candidates;
  }
  const selected = (marker: ActHeading, index: number) =>
    keep[index] === 'explicit' ||
    (keep[index] === 'inferred' && !explicitNumbers.has(Number(marker.number)));
  if (source.lines === lines) return markers.filter(selected);

  /**
   * Match backwards within each number, including discarded duplicates. A
   * marker lost in a Markdown table must not strand earlier numbers.
   */
  const candidates = Map.groupBy(recitalsBefore(lines, limit), (entry) => entry.number);
  const aligned: ActHeading[] = [];
  let before = limit;
  for (let index = markers.length - 1; index >= 0; index--) {
    const marker = markers[index];
    if (!marker) continue;
    const matches = candidates.get(marker.number);
    let entry = matches?.pop();
    while (entry && entry.offset >= before) entry = matches?.pop();
    if (!entry) continue;
    before = entry.offset;
    if (selected(marker, index)) aligned.push(entry);
  }
  return aligned.reverse();
}

/** Word and Official Journal data tables may contain numbered cells unrelated to the preamble. */
function isMarkedDataTable(attrs: string): boolean {
  return hasOjClass(parseClassList(attrs), 'table') || /\bborder=["']1["']/i.test(attrs);
}

/** The recital markers opening a line before `end`. */
function recitalsBefore(
  lines: readonly RawLine[],
  end: number,
  accept?: (line: RawLine, number: number) => boolean,
  marker = RECITAL_RE,
): ActHeading[] {
  const recitals: ActHeading[] = [];
  for (const ln of lines) {
    if (ln.offset >= end) break;
    const number = marker.exec(ln.visible)?.[1];
    if (number === undefined) continue;
    if (accept && !accept(ln, Number(number))) continue;
    recitals.push({ kind: 'recital', number, label: `Recital ${number}`, offset: ln.offset });
  }
  return recitals;
}

/**
 * The recitals of a recommendation or other act without articles: the markers before
 * its first section heading, when they run from 1 with no gap. A run the sections
 * carry on numbers the text's own points, which are paragraphs.
 */
function guidanceRecitals(lines: readonly RawLine[], sections: DocumentStructure): ActHeading[] {
  const start = sections.headings[0]?.offset ?? 0;
  // Notes number themselves (1), (2), … too.
  const recitals = recitalsBefore(lines, Math.min(start, sections.boundaries[0] ?? start));
  if (!recitals.every(({ number }, i) => number === String(i + 1))) return [];
  const following = lines.find((ln) => ln.offset >= start && RECITAL_RE.test(ln.visible));
  const next = following && RECITAL_RE.exec(following.visible)?.[1];
  return next === String(recitals.length + 1) || sections.paragraphs?.some((p) => p.offset > start)
    ? []
    : recitals;
}

/** True when a paragraph or table carries an Official Journal class, `oj-` prefixed or in the older bare spelling. */
function hasOjClass(classes: readonly string[], name: string): boolean {
  return classes.includes(`oj-${name}`) || classes.includes(name);
}

/**
 * OJ guidelines and Word exports (#309). Only count paragraph markers from
 * outer layout tables, and require the complete run: recommendations can
 * number both recitals and operative points from 1. Don't infer paragraphs
 * from numbered prose or the lists nested inside a numbered point. `markdown` is the
 * text before the annexes, which open at `annexAt` in the html.
 */
function guidanceStructure(
  html: string,
  markdown: string | undefined,
  annexAt: number | undefined,
): DocumentStructure | undefined {
  const headings: ActHeading[] = [];
  const paragraphs: ActHeading[] = [];
  const landmarks: GuidanceLandmark[] = [];
  const boundaries: number[] = [];
  let inNotes = false;
  let annexed = false;
  let depth = 0;
  let tableStart = -1;
  let cell = false;
  let p: { at: number; start: number; classes: readonly string[] } | undefined;
  for (const tag of html.matchAll(/<(\/?)(p|table|td|hr|dl|body)(?=[\s/>])([^<>]*)>/gi)) {
    if (annexAt !== undefined && tag.index >= annexAt) break;
    const name = tag[2]?.toLowerCase();
    const attrs = tag[3] ?? '';
    if (name === 'body' && !tag[1]) inNotes = false;
    if (inNotes) {
      // Notes close the main text; an annexed text with headings of its own can follow.
      if (name !== 'p' || tag[1] || !hasOjClass(parseClassList(attrs), 'ti-grseq-1')) continue;
      inNotes = false;
      annexed = true;
    }
    if (
      !depth &&
      !tag[1] &&
      (((name === 'hr' || name === 'p') && hasOjClass(parseClassList(attrs), 'note')) ||
        (name === 'dl' && /\bid=["']footnotes["']/i.test(attrs)))
    ) {
      boundaries.push(lineAnchored(html, tag.index));
      inNotes = true;
      continue;
    }
    if (name === 'table') {
      if (tag[1]) depth = Math.max(0, depth - 1);
      else if (!attrs.endsWith('/') && depth++ === 0) {
        tableStart = isMarkedDataTable(attrs) ? -1 : tag.index;
      }
      cell = false;
    } else if (name === 'td') {
      cell = !tag[1] && !attrs.endsWith('/');
    } else if (name === 'p' && !tag[1]) {
      p = { at: tag.index, start: tag.index + tag[0].length, classes: parseClassList(attrs) };
    } else if (name === 'p' && p) {
      const { at, start, classes } = p;
      p = undefined;
      const inner = html.slice(start, tag.index);
      if (depth && cell && tableStart !== -1 && hasOjClass(classes, 'normal')) {
        const m = /^(?:\((\d+)\)|(\d+)\.)$/.exec(inner.trim());
        if (!m) continue;
        const number = m[1] ?? m[2] ?? '';
        const paragraph: ActHeading = {
          kind: 'paragraph',
          number,
          label: `Paragraph ${number}`,
          offset: lineAnchored(html, depth === 1 ? tableStart : at),
        };
        // Nested points consume their Markdown lines too, so a repeated
        // number cannot steal its parent's address.
        landmarks.push({ entry: paragraph, line: `#${number}` });
        if (depth === 1 && !annexed) paragraphs.push(paragraph);
        continue;
      }
      if (depth) continue;
      const word = classes.find((c) => /^Heading[123]$/i.test(c));
      if (!word && !hasOjClass(classes, 'ti-grseq-1')) continue;
      const label = visibleText(inner);
      // A contents entry links to its heading.
      if (TEXT_BREAK_RE.test(label) || /href=["']#(?:d\d+e|_Toc)/i.test(inner)) continue;
      const level = word
        ? Number(word.at(-1))
        : Math.min(4, /^\d+(?:\.\d+)*/.exec(label)?.[0].split('.').length ?? 1);
      const heading: ActHeading = {
        kind: 'heading',
        number: String(headings.length + 1),
        label,
        offset: lineAnchored(html, at),
        level,
      };
      headings.push(heading);
      const line = inner.split(LINE_BREAK_RE).map(visibleText).find(Boolean) ?? label;
      landmarks.push({ entry: heading, line: landmarkKey(line) });
    }
  }
  if (!headings.length) return undefined;
  const stops =
    markdown === undefined ? boundaries : alignGuidance(markdown, landmarks, boundaries);
  const numbered = paragraphs.every(
    (p, i) =>
      p.number === String(i + 1) &&
      p.offset >= 0 &&
      (i === 0 || p.offset > (paragraphs[i - 1]?.offset ?? -1)),
  );
  const located = headings.filter((h) => h.offset >= 0);
  if (!located.length) return undefined;
  return {
    headings: located,
    boundaries: stops,
    ...(numbered && paragraphs.length ? { paragraphs } : {}),
  };
}

/** A guidance entry and the key of the Markdown line it opens on. */
interface GuidanceLandmark {
  entry: ActHeading;
  /** {@link landmarkKey} of a heading's first line, or `#N` for a numbered paragraph. */
  line: string;
}

/** A break between parts of a text, set as a row of asterisks or circles ("* *", "o o"), or no text at all. */
const TEXT_BREAK_RE = /^(?:[^\p{L}\p{N}]|[oοо])*$/iu;

/** A line break inside a paragraph, which Markdown keeps as one. */
const LINE_BREAK_RE = /<br(?=[\s/>])[^<>]*>/i;

/** A line's visible text with no whitespace, as Markdown and HTML space it differently. */
function landmarkKey(text: string): string {
  return landmarkText(text).replace(/\s+/g, '');
}

/**
 * A contents table repeats section titles before the text. Work backwards
 * from the body, consuming each matching line at most once. A markup-only
 * number cell may become its own line or lead its paragraph's prose.
 */
function alignGuidance(markdown: string, landmarks: GuidanceLandmark[], notes: number[]): number[] {
  const keys = new Map<string, number[]>();
  const index = (k: string, at: number) => {
    const list = keys.get(k);
    if (list) list.push(at);
    else keys.set(k, [at]);
  };
  let at = 0;
  const noteLines: number[] = [];
  for (const line of markdown.split('\n')) {
    const text = landmarkText(stripMarkdownLinks(flattenScriptMarks(withoutImageMarkers(line))));
    if (text) {
      index(landmarkKey(text), at);
      const n = /^(?:\((\d+)\)|(\d+)\.)(?:\s|$)/.exec(text);
      if (n) index(`#${n[1] ?? n[2]}`, at);
      if (notes.length && /^\(1\)(?:\s|$)/.test(text)) noteLines.push(at);
    }
    at += line.length + 1;
  }
  let before = markdown.length;
  const stops: number[] = [];
  const alignNotesAfter = (offset: number) => {
    while ((notes.at(-1) ?? -1) > offset) {
      notes.pop();
      while ((noteLines.at(-1) ?? -1) >= before) noteLines.pop();
      const note = noteLines.pop();
      if (note !== undefined) {
        before = note;
        stops.push(note);
      }
    }
  };
  for (const { entry, line } of landmarks.reverse()) {
    alignNotesAfter(entry.offset);
    const list = keys.get(line);
    while (list?.length && (list.at(-1) ?? 0) >= before) list.pop();
    entry.offset = list?.pop() ?? -1;
    if (entry.offset >= 0) before = entry.offset;
  }
  // A decision's notes may precede every heading and numbered paragraph (#321).
  alignNotesAfter(-1);
  return stops.reverse();
}

// --- Where an act's sections stop (#153) ---

/**
 * The opener of the `<div>` CONVEX gives an act's final part — `id="fnp_1"`, after
 * the enacting terms in an OJ text (binding formula, "Done at …", signatories) and
 * in a consolidated one (the binding formula). The lazy run stays inside one tag,
 * so a run of unclosed openers costs one pass.
 */
const FINAL_PART_RE = /<div\b[^<>]*?\bid="fnp_\d+"/i;

/** The rule a consolidated text puts before the notes it gathers at its end. */
const TRAILING_NOTES_RE = /<hr\b[^<>]*?\bclass="separator-short"/i;

/** Where an html body's final part opens and where its trailing notes begin, ascending. */
function htmlBoundaries(html: string): number[] {
  return [html.search(FINAL_PART_RE), html.search(TRAILING_NOTES_RE)]
    .filter((at) => at !== -1)
    .sort((a, b) => a - b);
}

/** Where a Formex body's enacting terms end: each `</ENACTING.TERMS>`. */
function formexBoundaries(content: string): number[] {
  return Array.from(content.matchAll(/<\/ENACTING\.TERMS>/g), (m) => m.index);
}

/** A paragraph opener. `[^<>]` keeps each match attempt inside one tag. */
const PARAGRAPH_OPEN_RE = /<p\b[^<>]*>/gi;

/**
 * Most source characters of one paragraph read for its opening words: they lead
 * with the markup of a note reference or two, then the text.
 */
const PARAGRAPH_PROBE_CHARS = 2_000;

/** Visible characters a Markdown line must open with to stand for an html paragraph. */
const OPENING_WORDS_CHARS = 40;

/**
 * The opening words of the first paragraph with visible text at or after `at`, or
 * "" when none follows. A paragraph is read up to its closer or the next paragraph
 * opener, and for at most {@link PARAGRAPH_PROBE_CHARS}, both found by forward-only
 * finders, so a run of empty or unclosed paragraphs costs one pass.
 */
function openingWords(html: string, at: number): string {
  const nextClose = forwardFinder(html, '</p>');
  const nextOpen = forwardFinder(html, '<p');
  PARAGRAPH_OPEN_RE.lastIndex = at;
  for (let open = PARAGRAPH_OPEN_RE.exec(html); open; open = PARAGRAPH_OPEN_RE.exec(html)) {
    const start = PARAGRAPH_OPEN_RE.lastIndex;
    const end = Math.min(
      ...[nextClose(start), nextOpen(start)].filter((i) => i !== -1),
      start + PARAGRAPH_PROBE_CHARS,
    );
    const text = visibleText(html.slice(start, end));
    if (text) return text.slice(0, OPENING_WORDS_CHARS);
  }
  return '';
}

/** A Markdown line's visible text with its script marks and backslash escapes removed. */
function plainMarkdown(visible: string): string {
  return withoutScriptChars(flattenScriptMarks(visible).replace(/\\([!-/:-@[-`{-~])/g, '$1'));
}

/** Text without `^` or `_`: either may be the act's own or a script mark in Markdown. */
function withoutScriptChars(text: string): string {
  return text.replace(/[\^_]/g, '');
}

/**
 * Where a Markdown body's sections stop, read from the HTML it was rendered from
 * (#153). The conversion drops the markup that marks each html boundary, but keeps
 * the text after it: the binding formula or "Done at …" that opens the final part,
 * the first note after the notes rule. So each html boundary maps to the first
 * Markdown line opening with the same words, searched between the Markdown
 * counterparts of the act's own headings around it — the act's own headings align
 * one to one with the source's ({@link alignMarkdown}). A boundary whose words are
 * not found there is dropped, and its sections run on as before.
 */
function markdownBoundaries(
  lines: readonly RawLine[],
  structural: readonly HeadingLine[],
  html: string,
  own: readonly HeadingLine[],
): number[] {
  const boundaries: number[] = [];
  for (const at of htmlBoundaries(html)) {
    const before = own.filter((h) => h.offset < at).length;
    const from = structural[before - 1];
    const words = withoutScriptChars(openingWords(html, at));
    if (!from || !words) continue;
    const until = structural[before]?.offset ?? Number.POSITIVE_INFINITY;
    for (let i = from.lineIndex + 1; i < lines.length; i++) {
      const line = lines[i] as RawLine;
      if (line.offset >= until) break;
      if (plainMarkdown(line.visible).startsWith(words)) {
        boundaries.push(line.offset);
        break;
      }
    }
  }
  return boundaries;
}

// --- Formex 4 XML: element matching ---

/**
 * A Formex quotation mark, self-closing (`<QUOT.START CODE="2018" …/>`) or as an
 * empty start/end pair (`<QUOT.START CODE="2018" …></QUOT.START>`), and likewise
 * `QUOT.END`. `[^<>]` keeps each match attempt inside one tag, so a run of
 * unclosed openers costs one pass.
 */
const FORMEX_QUOT_RE = /<(QUOT\.(?:START|END))\b([^<>]*?)(?:\/>|><\/\1>)/g;

/**
 * The character reference for a quotation mark's `CODE` — the mark's code point in
 * hex — or undefined when the code is missing, not hex, beyond Unicode, or names a
 * surrogate or control character.
 */
function quoteMarkReference(attributes: string): string | undefined {
  const code = /\bCODE="([0-9A-F]{1,6})"/i.exec(attributes)?.[1];
  if (!code) return;
  const point = Number.parseInt(code, 16);
  if (point > MAX_CODE_POINT || /[\p{Cc}\p{Cs}]/u.test(String.fromCodePoint(point))) return;
  return `&#x${code};`;
}

/**
 * Strip tags/entities from a Formex element's inner text. Formex writes a quotation
 * mark as an element naming its character by `CODE` (#99); a valid one becomes a
 * character reference in place, with no padding, so the single decoding pass
 * renders it and a mark that is itself `&` never starts a second reference (#79).
 * A mark with an unusable `CODE` is left to the tag stripper, as before.
 */
function formexText(inner: string): string {
  return visibleText(
    inner.replace(
      FORMEX_QUOT_RE,
      (element, _name, attributes: string) => quoteMarkReference(attributes) ?? element,
    ),
  );
}

/** Where a Formex article heading opens. */
const FORMEX_TI_ART_OPEN_RE = /<TI\.ART>/g;

/** A `<STI.ART>` subtitle directly after an article's `</TI.ART>`. Sticky. */
const FORMEX_STI_ART_OPEN_RE = /\s*<STI\.ART>/y;

/** Where a Formex title paragraph or numbered paragraph opens — `<TI><P>` or `<TI><NP>` (#272). */
const FORMEX_TI_OPEN_RE = /<TI>\s*(?=<(?:P|NP)(?=[\s/>]))/g;

/**
 * Allowed Formex wrapper tags inside `<TI>…</TI>` stripped when flattening a heading
 * (`<P>`, `<NP>`, `<NO.P>`, `<TXT>`, `<HT>`). Non-`<HT>` wrappers such as `<HTML>` are
 * left intact so they never match as chapter/section headings (#90).
 */
const FORMEX_TI_WRAPPER_RE = /<\/?(?:P|NP|NO\.P|TXT|HT)(?=[\s/>])[^<>]*>/g;

/**
 * An `<ARTICLE>` opener followed directly by the article's `<TI.ART>`, capturing
 * its attributes. `[^<>]` keeps each match attempt inside one tag, so a run of
 * unclosed openers costs one pass; the `IDENTIFIER` is read from the captured
 * attributes afterwards, since finding it inside this pattern would rescan the
 * rest of an unclosed tag once per attribute.
 */
const FORMEX_ARTICLE_OPEN_RE = /<ARTICLE\b([^<>]*)>\s*(?=<TI\.ART>)/g;

/**
 * Article number of each `<TI.ART>` whose `<ARTICLE>` names one, keyed by the
 * heading's offset. The `IDENTIFIER` is language-neutral where the heading text
 * is not ("Article premier", "1. cikk"): zero-padded digits and an optional letter
 * suffix, `001` → `1`, `006A` → `6A`. Any other shape is skipped, leaving that
 * heading to be numbered from its text.
 */
function formexArticleNumbers(content: string): Map<number, string> {
  const numbers = new Map<number, string>();
  for (const m of content.matchAll(FORMEX_ARTICLE_OPEN_RE)) {
    const identifier = /\bIDENTIFIER="([^"]*)"/.exec(m[1] ?? '')?.[1] ?? '';
    const id = /^0*(\d+)([A-Z]*)$/i.exec(identifier);
    if (id) numbers.set(m.index + m[0].length, `${Number(id[1])}${(id[2] ?? '').toUpperCase()}`);
  }
  return numbers;
}

/** A `<STI>` subtitle directly after a heading's `</TI>`. Sticky, like the heading. */
const FORMEX_STI_OPEN_RE = /\s*<STI>/y;

/**
 * Return a finder for the first index of `needle` at or after a position. The
 * heading scan asks with a position that only moves forward, so the finder
 * answers from its previous search whenever that answer still holds, and a run
 * of openers with no closer costs one pass over the text rather than one per
 * opener. A backward position falls back to a fresh search.
 */
function forwardFinder(text: string, needle: string): (from: number) => number {
  let searchedFrom = Number.POSITIVE_INFINITY;
  let found = -1;
  return (from) => {
    if (from >= searchedFrom && (found === -1 || found >= from)) return found;
    searchedFrom = from;
    found = text.indexOf(needle, from);
    return found;
  };
}

/**
 * A Formex `<QUOT.S>` or `</QUOT.S>` tag — the container for quoted structure,
 * not the `QUOT.START` mark — with the closing slash in group 1.
 */
const FORMEX_QUOT_S_TAG_RE = /<(\/?)QUOT\.S(?=[\s/>])[^<>]*>/g;

/**
 * A Formex annex part's root, `<ANNEX>` or a consolidated text's `<CONS.ANNEX>`
 * (which nests its appendices), open or close, with the closing slash in group 1.
 */
const FORMEX_ANNEX_TAG_RE = /<(\/?)(?:CONS\.)?ANNEX(?=[\s/>])[^<>]*>/g;

/**
 * A Formex consolidated-text modification processing instruction (`CLG.MDFO` opener
 * or `CLG.MDFC` closer, #269). `[^?]*` terminates each match attempt at the first `?`,
 * so malformed or unclosed PIs stay strictly linear-time.
 */
const FORMEX_CLG_PI_RE = /<\?CLG\.MDF([OC])(?=[\s?])([^?]*)\?>/g;
const PI_ID_RE = /(?:^|\s)ID=(?:"([^"]*)"|'([^']*)')/;
const PI_IDREF_RE = /(?:^|\s)IDREF=(?:"([^"]*)"|'([^']*)')/;
const PI_ACTION_RE = /(?:^|\s)ACTION=(?:"([^"]*)"|'([^']*)')/;
const PI_ACTIVE_DOC_RE = /(?:^|\s)ACTIVE\.DOC=(?:"([^"]*)"|'([^']*)')/;

function piAttr(attrs: string, pattern: RegExp): string | undefined {
  const m = pattern.exec(attrs);
  return m ? (m[1] ?? m[2]) : undefined;
}

/**
 * Parse every `<?CLG.MDFO … ACTION="DELETED" …?>…<?CLG.MDFC …?>` span in a Formex
 * XML document (#269). Pairs `CLG.MDFC` to `CLG.MDFO` strictly by `IDREF === ID`
 * in one linear pass so nested spans (up to 4+ deep) never mis-pair. Returns spans
 * sorted by `start` ascending.
 */
export function parseFormexDeletedSpans(content: string): FormexDeletedSpan[] {
  if (!content.includes('<?CLG.MDF')) return [];
  const openDeleted = new Map<string, { start: number; activeDoc: string }>();
  const spans: FormexDeletedSpan[] = [];
  for (const m of content.matchAll(FORMEX_CLG_PI_RE)) {
    const attrs = m[2] ?? '';
    if (m[1] === 'O') {
      if (piAttr(attrs, PI_ACTION_RE) !== 'DELETED') continue;
      const id = piAttr(attrs, PI_ID_RE);
      if (!id) continue;
      openDeleted.set(id, {
        start: m.index,
        activeDoc: piAttr(attrs, PI_ACTIVE_DOC_RE) ?? '',
      });
    } else {
      const idref = piAttr(attrs, PI_IDREF_RE);
      if (!idref) continue;
      const open = openDeleted.get(idref);
      if (!open) continue;
      openDeleted.delete(idref);
      spans.push({
        start: open.start,
        end: m.index + m[0].length,
        activeDoc: open.activeDoc,
      });
    }
  }
  for (const open of openDeleted.values()) {
    spans.push({ start: open.start, end: content.length, activeDoc: open.activeDoc });
  }
  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  return spans;
}

/**
 * Collect distinct deleting-act CELEX numbers (`ACTIVE.DOC`) from `spans` that
 * overlap any `[start, end)` range in `ranges` (#269). Returns `undefined` when
 * no `DELETED` span overlaps; returns an empty array when an overlapping span
 * carries no `ACTIVE.DOC`, so callers still disclose the deletion.
 */
export function overlappingDeletedActs(
  spans: readonly FormexDeletedSpan[],
  ranges: readonly { start: number; end: number }[],
): string[] | undefined {
  if (spans.length === 0 || ranges.length === 0) return undefined;
  let overlapped = false;
  const acts = new Set<string>();
  for (const range of ranges) {
    if (range.end <= range.start) continue;
    for (const span of spans) {
      if (span.start >= range.end) break;
      if (span.end > range.start) {
        overlapped = true;
        if (span.activeDoc) acts.add(span.activeDoc);
      }
    }
  }
  return overlapped ? [...acts] : undefined;
}

/** Merge overlapping/nested intervals into disjoint outermost intervals, sorted by `start`. */
function mergeDeletedIntervals(
  spans: readonly FormexDeletedSpan[],
): { start: number; end: number }[] {
  const merged: { start: number; end: number }[] = [];
  for (const span of spans) {
    const prev = merged.at(-1);
    if (prev && span.start <= prev.end) {
      if (span.end > prev.end) prev.end = span.end;
    } else {
      merged.push({ start: span.start, end: span.end });
    }
  }
  return merged;
}

/**
 * Forward-only reader returning the start offset of the outermost `DELETED` span
 * enclosing `at`, or `-1` when `at` is outside every `DELETED` span.
 */
function enclosingDeletedStart(
  merged: readonly { start: number; end: number }[],
): (at: number) => number {
  let i = 0;
  return (at) => {
    while (i < merged.length && (merged[i] as { end: number }).end <= at) i++;
    const current = merged[i];
    return current && current.start <= at && at < current.end ? current.start : -1;
  };
}

/** Advance past ASCII/NBSP whitespace and XML processing instructions (`<?…?>`). Linear-time. */
function skipWhitespaceAndPis(text: string, from: number, end: number): number {
  let i = from;
  while (i < end) {
    const ch = text.charCodeAt(i);
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 160) {
      i++;
      continue;
    }
    if (ch === 60 && text.charCodeAt(i + 1) === 63) {
      const close = text.indexOf('?>', i + 2);
      if (close === -1 || close + 2 > end) return end;
      i = close + 2;
      continue;
    }
    break;
  }
  return i;
}

const FORMEX_CONTENTS_TAG_RE = /<(\/?)CONTENTS(?=[\s/>])[^<>]*>/g;
const FORMEX_TOC_TAG_RE = /<(\/?)TOC(?=[\s/>])[^<>]*>/g;
const FORMEX_GR_SEQ_TAG_RE = /<(\/?)GR\.SEQ(?=[\s/>])[^<>]*>/g;
const FORMEX_TI_BLOCK_OPEN_RE = /<(P|NP)(?=[\s/>])[^<>]*>/g;
const FORMEX_NESTED_ANNEX_OPEN_RE = /<(?:CONS\.)?ANNEX(?=[\s/>])[^<>]*>/;

/** True when `body` holds only a single `<TOC>…</TOC>` element (ignoring whitespace and PIs). */
function isTocOnly(body: string): boolean {
  const start = skipWhitespaceAndPis(body, 0, body.length);
  if (start >= body.length) return false;
  if (!body.startsWith('<TOC', start)) return false;
  const afterName = body.charCodeAt(start + 4);
  if (
    afterName !== 62 &&
    afterName !== 47 &&
    afterName !== 32 &&
    afterName !== 9 &&
    afterName !== 10 &&
    afterName !== 13
  ) {
    return false;
  }
  FORMEX_TOC_TAG_RE.lastIndex = start;
  let depth = 0;
  let tocEnd = -1;
  for (let m = FORMEX_TOC_TAG_RE.exec(body); m; m = FORMEX_TOC_TAG_RE.exec(body)) {
    const delta = m[1] ? -1 : m[0].endsWith('/>') ? 0 : 1;
    if (delta === 0 && depth === 0) {
      tocEnd = m.index + m[0].length;
      break;
    }
    depth = Math.max(0, depth + delta);
    if (depth === 0) {
      tocEnd = m.index + m[0].length;
      break;
    }
  }
  if (tocEnd === -1) return false;
  return skipWhitespaceAndPis(body, tocEnd, body.length) >= body.length;
}

/**
 * Extract the `<TITLE>` of the `<GR.SEQ>` opening `contentsBody` when that
 * `<GR.SEQ>` is the sole top-level `<GR.SEQ>` in `contentsBody` (#273).
 */
function soleGrSeqTitle(contentsBody: string): string | undefined {
  const start = skipWhitespaceAndPis(contentsBody, 0, contentsBody.length);
  if (start >= contentsBody.length || !contentsBody.startsWith('<GR.SEQ', start)) return undefined;
  const afterName = contentsBody.charCodeAt(start + 7);
  if (
    afterName !== 62 &&
    afterName !== 47 &&
    afterName !== 32 &&
    afterName !== 9 &&
    afterName !== 10 &&
    afterName !== 13
  ) {
    return undefined;
  }
  FORMEX_GR_SEQ_TAG_RE.lastIndex = start;
  let depth = 0;
  let topLevelCount = 0;
  let firstOpenEnd = -1;
  for (
    let m = FORMEX_GR_SEQ_TAG_RE.exec(contentsBody);
    m;
    m = FORMEX_GR_SEQ_TAG_RE.exec(contentsBody)
  ) {
    const isClose = Boolean(m[1]);
    const isSelfClosing = !isClose && m[0].endsWith('/>');
    if (!isClose) {
      if (depth === 0) {
        topLevelCount++;
        if (topLevelCount > 1) return undefined;
        firstOpenEnd = m.index + m[0].length;
      }
      if (!isSelfClosing) depth++;
    } else {
      depth = Math.max(0, depth - 1);
    }
  }
  if (topLevelCount !== 1 || firstOpenEnd === -1) return undefined;
  const titlePos = skipWhitespaceAndPis(contentsBody, firstOpenEnd, contentsBody.length);
  if (!contentsBody.startsWith('<TITLE>', titlePos)) return undefined;
  const titleClose = contentsBody.indexOf('</TITLE>', titlePos + '<TITLE>'.length);
  if (titleClose === -1) return undefined;
  return formexText(contentsBody.slice(titlePos + '<TITLE>'.length, titleClose)) || undefined;
}

/**
 * Parse one outermost `<ANNEX>` / `<CONS.ANNEX>` part into an annex heading, or
 * return `undefined` when it is not a singular annex (e.g. an `"ANNEXES"` index
 * part or a `<TOC>`-only part, #273). Runs in linear time over the part's slice.
 */
function parseFormexAnnex(
  annexBody: string,
  openStart: number,
  vocabulary: Vocabulary,
): ActHeading | undefined {
  const nestedAnnexAt = annexBody.search(FORMEX_NESTED_ANNEX_OPEN_RE);
  const headerBound = nestedAnnexAt === -1 ? annexBody.length : nestedAnnexAt;

  // Locate the annex's own <CONTENTS>…</CONTENTS> before any nested <CONS.ANNEX>.
  let contentsOpenStart = -1;
  let contentsOpenEnd = -1;
  let contentsCloseStart = -1;
  FORMEX_CONTENTS_TAG_RE.lastIndex = 0;
  let cDepth = 0;
  for (
    let m = FORMEX_CONTENTS_TAG_RE.exec(annexBody);
    m;
    m = FORMEX_CONTENTS_TAG_RE.exec(annexBody)
  ) {
    const isClose = Boolean(m[1]);
    const isSelfClosing = !isClose && m[0].endsWith('/>');
    if (contentsOpenStart === -1) {
      if (m.index >= headerBound) break;
      if (isClose) continue;
      contentsOpenStart = m.index;
      contentsOpenEnd = m.index + m[0].length;
      if (isSelfClosing) {
        contentsCloseStart = contentsOpenEnd;
        break;
      }
      cDepth = 1;
    } else {
      if (!isClose && !isSelfClosing) cDepth++;
      else if (isClose) {
        cDepth--;
        if (cDepth === 0) {
          contentsCloseStart = m.index;
          break;
        }
      }
    }
  }

  const headerSlice = annexBody.slice(
    0,
    contentsOpenStart !== -1 ? contentsOpenStart : headerBound,
  );
  const contentsBody =
    contentsOpenEnd !== -1 && contentsCloseStart > contentsOpenEnd
      ? annexBody.slice(contentsOpenEnd, contentsCloseStart)
      : undefined;

  // Skip TOC-only parts (either inside <CONTENTS> or directly under <ANNEX> without <CONTENTS>).
  if (contentsBody !== undefined && isTocOnly(contentsBody)) return undefined;
  if (contentsOpenStart === -1 && /<TOC(?=[\s/>])/.test(headerSlice)) return undefined;

  // Find the annex's own <TITLE>…</TITLE> in the header (past any <BIB.INSTANCE>).
  let titleSearchFrom = 0;
  const bibOpen = headerSlice.indexOf('<BIB.INSTANCE');
  if (bibOpen !== -1) {
    const bibClose = headerSlice.indexOf('</BIB.INSTANCE>', bibOpen);
    if (bibClose !== -1) titleSearchFrom = bibClose + '</BIB.INSTANCE>'.length;
  }
  const titleOpen = headerSlice.indexOf('<TITLE>', titleSearchFrom);
  if (titleOpen === -1) return undefined;
  const titleClose = headerSlice.indexOf('</TITLE>', titleOpen + '<TITLE>'.length);
  if (titleClose === -1) return undefined;
  const titleInner = headerSlice.slice(titleOpen + '<TITLE>'.length, titleClose);

  const tiOpen = titleInner.indexOf('<TI>');
  if (tiOpen === -1) return undefined;
  const tiClose = titleInner.indexOf('</TI>', tiOpen + '<TI>'.length);
  if (tiClose === -1) return undefined;
  const tiInner = titleInner.slice(tiOpen + '<TI>'.length, tiClose);

  // Extract each <P> or <NP> inside <TI>…</TI> in one forward pass.
  const tiBlocks: string[] = [];
  FORMEX_TI_BLOCK_OPEN_RE.lastIndex = 0;
  let tiPos = 0;
  for (
    let m = FORMEX_TI_BLOCK_OPEN_RE.exec(tiInner);
    m;
    m = FORMEX_TI_BLOCK_OPEN_RE.exec(tiInner)
  ) {
    if (m.index < tiPos) continue;
    const tag = m[1] as string;
    const innerStart = m.index + m[0].length;
    if (m[0].endsWith('/>')) {
      tiPos = innerStart;
      continue;
    }
    const closer = `</${tag}>`;
    const closeIdx = tiInner.indexOf(closer, innerStart);
    if (closeIdx === -1) break;
    tiBlocks.push(tiInner.slice(innerStart, closeIdx));
    tiPos = closeIdx + closer.length;
  }

  const headText = stripTrailingFootnote(formexText(tiBlocks[0] ?? tiInner));
  const match = vocabulary.formexAnnex.exec(headText);
  if (!match) return undefined;
  const rawNum = match[1] ?? '';
  if (rawNum && !isValidDivisionNumber(rawNum) && !SINGLE_UPPER_LETTER_RE.test(rawNum)) {
    return undefined;
  }
  const number = rawNum ? normalizeDivisionNumber(rawNum) : '';
  const inlineTitle = match[2]?.trim() || undefined;

  // Title fallback ladder (#273):
  // 1. <STI>…</STI> after </TI> inside <TITLE>
  // 2. Inline delimited title in <TI>'s first <P>, else remaining <P>s of <TI>
  // 3. <TITLE> of the sole top-level <GR.SEQ> opening <CONTENTS>
  // 4. None
  let title: string | undefined;
  const afterTi = titleInner.slice(tiClose + '</TI>'.length);
  const stiOpen = afterTi.indexOf('<STI>');
  if (stiOpen !== -1) {
    const stiClose = afterTi.indexOf('</STI>', stiOpen + '<STI>'.length);
    if (stiClose !== -1) {
      title = formexText(afterTi.slice(stiOpen + '<STI>'.length, stiClose)) || undefined;
    }
  }
  if (!title && inlineTitle) {
    title = inlineTitle;
  }
  if (!title && tiBlocks.length > 1) {
    title = tiBlocks.slice(1).map(formexText).filter(Boolean).join(' ') || undefined;
  }
  if (!title && contentsBody !== undefined) {
    title = soleGrSeqTitle(contentsBody);
  }

  return {
    kind: 'annex',
    number,
    label: labelFor('annex', number),
    offset: openStart,
    ...(title ? { title } : {}),
  };
}

function parseFormexStructure(
  content: string,
  vocabulary: Vocabulary,
): {
  deletedSpans: FormexDeletedSpan[];
  headings: ActHeading[];
  rankedBoundaries: RankedBoundary[];
} {
  const headings: ActHeading[] = [];
  const deletedSpans = parseFormexDeletedSpans(content);
  const mergedDeleted = mergeDeletedIntervals(deletedSpans);
  const rankedBoundaries: RankedBoundary[] = [];

  // Collect <QUOT.S> and <ANNEX>/<CONS.ANNEX> nesting events once and reuse them
  // across the article, chapter/section, and annex scans.
  const quoteEvents = nestingEvents(content, FORMEX_QUOT_S_TAG_RE);
  const annexEvents: NestingEvent[] = [];
  const outerAnnexes: {
    openStart: number;
    openEnd: number;
    closeStart: number;
    closeEnd: number;
  }[] = [];
  let annexDepth = 0;
  let currentAnnexOpenStart = -1;
  let currentAnnexOpenEnd = -1;
  for (const m of content.matchAll(FORMEX_ANNEX_TAG_RE)) {
    const delta = m[1] ? -1 : m[0].endsWith('/>') ? 0 : 1;
    annexEvents.push({ at: m.index, delta });
    if (delta === 1) {
      if (annexDepth === 0) {
        currentAnnexOpenStart = m.index;
        currentAnnexOpenEnd = m.index + m[0].length;
      }
      annexDepth++;
    } else if (delta === -1) {
      annexDepth = Math.max(0, annexDepth - 1);
      if (annexDepth === 0 && currentAnnexOpenStart !== -1) {
        outerAnnexes.push({
          openStart: currentAnnexOpenStart,
          openEnd: currentAnnexOpenEnd,
          closeStart: m.index,
          closeEnd: m.index + m[0].length,
        });
        currentAnnexOpenStart = -1;
      }
    }
  }

  // Articles: <TI.ART>Article 17</TI.ART> optionally followed by <STI.ART>title</STI.ART>.
  // Each heading runs to the first </TI.ART> after its opener, and its subtitle to
  // the first </STI.ART>, both through forward-only finders (#94). An opener inside
  // the previous heading or its subtitle belongs to that heading's text, not a new
  // one, so the scan resumes past the span the previous heading consumed. The
  // number comes from the enclosing <ARTICLE IDENTIFIER> where it names one (#107).
  // An opener inside <QUOT.S> heads text the act quotes into another act, not
  // one of its own articles, and is skipped (#106); so is one inside an annex part,
  // which heads the annex's own text (#157). One inside a DELETED span (#269) is
  // unlisted but still stops a preceding live article at the DELETED opener.
  const articleNumbers = formexArticleNumbers(content);
  const nextTiArtClose = forwardFinder(content, '</TI.ART>');
  const nextStiArtClose = forwardFinder(content, '</STI.ART>');
  const articleQuoteDepth = nestingDepthFrom(quoteEvents);
  const articleAnnexDepth = nestingDepthFrom(annexEvents);
  const articleDeletedAt = enclosingDeletedStart(mergedDeleted);
  let firstArticleOffset = Number.POSITIVE_INFINITY;
  let consumedTo = 0;
  for (const open of content.matchAll(FORMEX_TI_ART_OPEN_RE)) {
    if (
      open.index < consumedTo ||
      articleQuoteDepth(open.index) > 0 ||
      articleAnnexDepth(open.index) > 0
    ) {
      continue;
    }
    const labelStart = open.index + open[0].length;
    const tiClose = nextTiArtClose(labelStart);
    if (tiClose === -1) break; // no </TI.ART> anywhere past here, so no later heading closes either
    consumedTo = tiClose + '</TI.ART>'.length;

    FORMEX_STI_ART_OPEN_RE.lastIndex = consumedTo;
    const stiOpen = FORMEX_STI_ART_OPEN_RE.exec(content);
    const stiClose = stiOpen ? nextStiArtClose(FORMEX_STI_ART_OPEN_RE.lastIndex) : -1;
    let title: string | undefined;
    if (stiClose !== -1) {
      title = formexText(content.slice(FORMEX_STI_ART_OPEN_RE.lastIndex, stiClose));
      consumedTo = stiClose + '</STI.ART>'.length;
    }

    if (open.index < firstArticleOffset) firstArticleOffset = open.index;
    const delStart = articleDeletedAt(open.index);
    if (delStart !== -1) {
      rankedBoundaries.push({ offset: delStart, rank: RANK.article });
      continue;
    }

    // The label is the English one the text path and the selectors use; only an
    // article with no number to read keeps its own heading text.
    const text = formexText(content.slice(labelStart, tiClose));
    const number =
      articleNumbers.get(open.index) ?? (text.match(/(\d+[a-z]{0,2})/)?.[1] ?? '').toUpperCase();
    headings.push({
      kind: 'article',
      number,
      label: number || !text ? labelFor('article', number) : text,
      offset: open.index,
      ...(title ? { title } : {}),
    });
  }

  // Chapters / sections: a <TITLE> whose <TI><P> or <TI><NP> (#272) reads "CHAPTER I" /
  // "Section 1" / "1. FEJEZET" in the served language, closed by </TI>, with the
  // descriptive title in a sibling <STI> directly after. Each heading is bounded by its
  // own </TI> and </STI> through forward-only finders rather than a lazy scan to the
  // closer. A title inside <QUOT.S> is quoted, and one inside an annex part titles the
  // annex's own subdivisions (#157).
  const headingRe = vocabulary.formexHeading;
  const nextTiClose = forwardFinder(content, '</TI>');
  const nextStiClose = forwardFinder(content, '</STI>');
  const titleQuoteDepth = nestingDepthFrom(quoteEvents);
  const titleAnnexDepth = nestingDepthFrom(annexEvents);
  const titleDeletedAt = enclosingDeletedStart(mergedDeleted);
  let tiConsumedTo = 0;
  for (const open of content.matchAll(FORMEX_TI_OPEN_RE)) {
    if (
      open.index < tiConsumedTo ||
      titleQuoteDepth(open.index) > 0 ||
      titleAnnexDepth(open.index) > 0
    ) {
      continue;
    }
    const innerStart = open.index + open[0].length;
    const tiClose = nextTiClose(innerStart);
    if (tiClose === -1) break; // no </TI> anywhere past here, so no later heading closes either
    tiConsumedTo = tiClose + '</TI>'.length;
    const rawInner = content.slice(innerStart, tiClose);
    const headingText = decodeEntities(rawInner.replace(FORMEX_TI_WRAPPER_RE, ' '))
      .replace(/\s+/g, ' ')
      .trim();
    const head = headingRe.exec(headingText);
    if (!head) continue;
    const chapter = head.groups?.chapter;
    const rawNum = chapter ?? head.groups?.section ?? '';
    if (!isValidDivisionNumber(rawNum)) continue;
    const kind: NumberedKind = chapter === undefined ? 'section' : 'chapter';
    const number = normalizeDivisionNumber(rawNum);

    FORMEX_STI_OPEN_RE.lastIndex = tiConsumedTo;
    const stiOpen = FORMEX_STI_OPEN_RE.exec(content);
    const stiClose = stiOpen ? nextStiClose(FORMEX_STI_OPEN_RE.lastIndex) : -1;
    let title: string | undefined;
    if (stiClose !== -1) {
      title = formexText(content.slice(FORMEX_STI_OPEN_RE.lastIndex, stiClose));
      tiConsumedTo = stiClose + '</STI>'.length;
    }

    const delStart = titleDeletedAt(open.index);
    if (delStart !== -1) {
      rankedBoundaries.push({ offset: delStart, rank: RANK[kind] });
      continue;
    }

    headings.push({
      kind,
      number,
      label: labelFor(kind, number),
      offset: open.index,
      ...(title ? { title } : {}),
    });
  }

  // Outermost <ANNEX> / <CONS.ANNEX> parts (#273): skip quoted annexes (#106),
  // non-annex index/TOC parts, and deleted annexes (#269, keeping a rank-1 stop
  // at the DELETED opener). Each live annex ends at its own closing tag.
  const annexQuoteDepth = nestingDepthFrom(quoteEvents);
  const annexDeletedAt = enclosingDeletedStart(mergedDeleted);
  for (const annex of outerAnnexes) {
    if (annexQuoteDepth(annex.openStart) > 0) continue;
    const parsed = parseFormexAnnex(
      content.slice(annex.openEnd, annex.closeStart),
      annex.openStart,
      vocabulary,
    );
    if (!parsed) continue;
    const delStart = annexDeletedAt(annex.openStart);
    if (delStart !== -1) {
      rankedBoundaries.push({ offset: delStart, rank: RANK.annex });
      continue;
    }
    headings.push(parsed);
    rankedBoundaries.push({ offset: annex.closeEnd, rank: RANK.annex });
  }

  // Recitals: <NO.P>(N)</NO.P> — parenthesized, in the <GR.CONSID> preamble. Gate
  // on the first article offset so numbered article sub-points aren't miscounted.
  const recitalDeletedAt = enclosingDeletedStart(mergedDeleted);
  for (const m of content.matchAll(/<NO\.P>\s*\((\d+)\)\s*<\/NO\.P>/gi)) {
    const at = m.index ?? 0;
    if (at >= firstArticleOffset) break;
    const delStart = recitalDeletedAt(at);
    if (delStart !== -1) {
      rankedBoundaries.push({ offset: delStart, rank: RANK.recital });
      continue;
    }
    const n = m[1] ?? '';
    headings.push({ kind: 'recital', number: n, label: `Recital ${n}`, offset: at });
  }

  headings.sort((a, b) => a.offset - b.offset);
  rankedBoundaries.sort((a, b) => a.offset - b.offset || a.rank - b.rank);
  // Deduplicate stops sharing an offset by keeping the broadest (smallest numeric) rank.
  const dedupedRanked: RankedBoundary[] = [];
  for (const stop of rankedBoundaries) {
    const prev = dedupedRanked.at(-1);
    if (prev && prev.offset === stop.offset) continue;
    dedupedRanked.push(stop);
  }
  return { headings, deletedSpans, rankedBoundaries: dedupedRanked };
}

// --- Case law (#117) ---

/**
 * A work's structure, read by the parser its CELEX calls for. A sector-6 work is
 * case law: its top-level section headings and, when the CELEX names a judgment or
 * an order (descriptor `J` or `O`, as in `62012CJ0131` and `62023CO0141`), its
 * operative part; an AG opinion (`62023CC0135`) has headings only. Any other work
 * is an act, read by {@link parseActStructure}. The parser is a function of the
 * CELEX alone, so a Markdown heading list cached under its CELEX (#129) is always
 * the one this reads.
 */
export function parseDocumentStructure(
  celex: string,
  content: string,
  format: ContentFormat,
  language: EurLexLanguage,
  sourceHtml?: string,
): ActHeading[] {
  return readDocumentStructure(celex, content, format, language, sourceHtml).headings;
}

/**
 * A work's headings, as {@link parseDocumentStructure} reads them, with an act's
 * boundaries ({@link readActStructure}). Case law has none: an operative part runs
 * to the end of the body (#117).
 */
export function readDocumentStructure(
  celex: string,
  content: string,
  format: ContentFormat,
  language: EurLexLanguage,
  sourceHtml?: string,
): DocumentStructure {
  if (format !== 'xml' && /^5\d{4}PC/.test(celex)) {
    return parseTextStructure(
      content,
      vocabularyFor(language),
      format === 'html',
      sourceHtml,
      true,
    );
  }
  if (!isCaseLawCelex(celex)) return readActStructure(content, format, language, sourceHtml);
  const ruling = RULING_CELEX_RE.test(celex);
  let parsed: {
    headings: ActHeading[];
    paragraphs: ActHeading[];
    rankedBoundaries: RankedBoundary[];
  };
  if (format === 'xml') {
    parsed = formexCaseLawStructure(content, ruling);
  } else {
    const formula = operativeFormula(language);
    if (format === 'html') {
      const { landmarks, paragraphs, footnoteBoundaries } = htmlCaseLawStructure(
        content,
        formula,
        ruling,
        false,
      );
      parsed = {
        headings: landmarks.map(({ atx: _atx, text: _text, ...h }) => h),
        paragraphs: paragraphs.map(({ opening: _opening, ...p }) => p),
        rankedBoundaries: footnoteBoundaries.map((offset) => ({
          offset,
          rank: RANK.paragraph,
        })),
      };
    } else {
      parsed = markdownCaseLawStructure(content, sourceHtml, formula, ruling);
    }
  }
  return {
    headings: parsed.headings,
    boundaries: [],
    ...(parsed.paragraphs.length > 0 ? { paragraphs: parsed.paragraphs } : {}),
    ...(parsed.rankedBoundaries.length > 0 ? { rankedBoundaries: parsed.rankedBoundaries } : {}),
  };
}

/** True for a sector-6 CELEX: case law of the EU courts. */
export function isCaseLawCelex(celex: string): boolean {
  return celex.startsWith('6');
}

/** A judgment's or order's CELEX: sector 6, the year, the court letter, then `J` or `O`. */
const RULING_CELEX_RE = /^6\d{4}[A-Z][JO]/;

/**
 * How a judgment's or order's operative part opens in each language, as pattern
 * sources matched case-insensitively at the start of a paragraph: "On those
 * grounds, the Court (Grand Chamber) hereby rules:", "hereby:", or "hereby
 * orders:". Dutch has no lead-in phrase, so its ruling opens with the court and
 * the verb: "Het Hof (Vierde kamer) verklaart voor recht:", each gap bounded so a long
 * paragraph with no period is not backtracked over quadratically. EN, FR, and DE are read
 * from `62012CJ0131`, EN also from `62014TJ0353`, `62023CO0141`, and `62025TJ0069`,
 * FR also from `62025TJ0069`, ES, IT, NL, PL, SV, LT, HR, and EL from
 * `62019CJ0311`, and PT, DA, FI, HU, ET, BG, and HR again from `62018CJ0311`. Croatian
 * writes the formula both as "Slijedom navedenog" and "Slijedom navedenoga"
 * (`62018CJ0311`). The rest are the Court's standard wording, best-effort.
 */
const OPERATIVE_FORMULAS: Record<EurLexLanguage, readonly string[]> = {
  EN: ['On those grounds', 'On these grounds'],
  FR: ['Par ces motifs'],
  DE: ['Aus diesen Gründen'],
  ES: ['En virtud de todo lo expuesto', 'Por todo lo expuesto'],
  IT: ['Per questi motivi'],
  PL: ['Z powyższych względów'],
  PT: ['Pelos fundamentos expostos'],
  NL: [
    'Om die redenen',
    'Het (?:Hof|Gerecht)\\b[^.]{0,100}\\b(?:verklaart|beschikt|rechtdoende)\\b[^.]{0,100}:$',
    'De (?:vice-?)?president\\b[^.]{0,100}\\bbeschikt:$',
  ],
  CS: ['Z těchto důvodů'],
  DA: ['På grundlag af disse præmisser'],
  EL: ['Για τους λόγους αυτούς'],
  ET: ['Esitatud põhjendustest lähtudes'],
  FI: ['Näillä perusteilla'],
  HU: ['A fenti indokok alapján'],
  LT: ['Remdamasis šiais motyvais'],
  LV: ['Ar šādu pamatojumu'],
  MT: ['Għal dawn il-motivi'],
  RO: ['Pentru aceste motive'],
  SK: ['Z týchto dôvodov'],
  SL: ['Iz teh razlogov'],
  SV: ['Mot denna bakgrund', 'På dessa grunder'],
  BG: ['По изложените съображения'],
  HR: ['Slijedom navedenoga?'],
  GA: ['Ar na forais sin'],
};

const formulas = new Map<EurLexLanguage, RegExp>();

/** A paragraph opening with the language's operative formula, built on first use. */
function operativeFormula(language: EurLexLanguage): RegExp {
  const cached = formulas.get(language);
  if (cached) return cached;
  const formula = new RegExp(`^(?:${OPERATIVE_FORMULAS[language].join('|')})(?!\\p{L})`, 'iu');
  formulas.set(language, formula);
  return formula;
}

/**
 * A case-law landmark in an HTML body, with what a Markdown rendering of the body
 * shows for it: a heading element renders as an ATX heading line (`## Grounds`),
 * and `text` is its visible text as {@link landmarkText} reads a line.
 */
interface Landmark extends ActHeading {
  atx: boolean;
  text: string;
}

/**
 * The classes of a top-level section heading, one per generation of CELLAR's html:
 * `title-grseq-2` in CONVEX xhtml, `coj-sum-title-1` in the `coj-` CONVEX xhtml
 * (which writes the document header in it too), and `C04Titre1` (unnumbered) or
 * `C21Titrenumerote1` (numbered, #285) in the text/html Word export of recent
 * General Court judgments and AG opinions. Lower Word heading levels
 * (`C05Titre2`–`C07Titre4`, `C22Titrenumerote2`–`C25Titrenumerote5`) stay out of
 * top-level outlines. A legacy text/html body writes its sections as `<h2>`.
 */
const CASE_HEADING_CLASSES = new Set([
  'title-grseq-2',
  'coj-sum-title-1',
  'C04Titre1',
  'C21Titrenumerote1',
]);

/**
 * A paragraph or `<h2>` opener, the tag in group 1 and its attributes in group 2.
 * `[^<>]` keeps each match attempt inside one tag.
 */
const CASE_BLOCK_OPEN_RE = /<(p|h2)\b([^<>]*)>/gi;

/** A paragraph or `<h2>` closer, the tag in group 1. */
const CASE_BLOCK_CLOSE_RE = /<\/(p|h2)\s*>/gi;

/**
 * A `coj-sum-title-1` heading's content opens with a bold span. The document header
 * lines in that class — court, date, Advocate General — do not.
 */
const COJ_BOLD_OPEN_RE = /^\s*<span\b[^<>]*\bclass\s*=\s*"[^"]*\bcoj-bold\b/i;

/** Opening `<span ...>` at the start of a `coj-normal` paragraph's inner HTML (#285). */
const COJ_SPAN_OPEN_RE = /^\s*<span\b([^<>]*)>/i;

/**
 * Sticky uppercase Roman numeral (`I`–`XXXIX`) closing the first bold span of a
 * `coj-normal` heading (#285, #293). Restricting to `[IVX]+` excludes lettered
 * General Court level-2 subheadings `C.`, `D.`, `L.`, and `M.`.
 */
const COJ_ROMAN_NUMERAL_CLOSE_RE = /\s*([IVX]+)\.\s*<\/span>/y;

/** Sticky whitespace/NBSP (raw or entity) between the numeral and title bold spans (#285). */
const COJ_NBSP_SEP_RE = /[\s\u00a0]*(?:(?:&nbsp;|&#(?:160|x0*a0);)[\s\u00a0]*)*/iy;

/** Sticky `<span ...>` opener directly following the separator in a `coj-normal` heading (#285). */
const COJ_SPAN_OPEN_STICKY_RE = /<span\b([^<>]*)>/iy;

/** True when a tag's attribute string carries the `coj-bold` class token. */
function hasCojBoldClass(attrs: string): boolean {
  return parseClassList(attrs).includes('coj-bold');
}

/**
 * Parse the top-level Roman section number (`1`–`39`) when an outside-table
 * `<p class="coj-normal">` opens with a bold canonical uppercase Roman numeral
 * span (`I.`–`XXXIX.`) followed by a bold title span (`<span class="coj-bold">I.</span>`
 * + whitespace/NBSP + `<span class="coj-bold">…</span>`), as `fmx2xhtml` renders
 * numbered `<GR.SEQ LEVEL="1">` headings (#285, #293). Italicized `A.`/`B.`/`C.`
 * subheadings wrap `<span class="coj-italic">` inside `coj-bold`, General Court
 * plain bold `C.`/`D.`/`L.`/`M.` subheadings fail `[IVX]+`, malformed numerals
 * (`IIII.`, `VX.`) fail {@link CANONICAL_ROMAN_RE}, and judgment party names lack
 * a Roman numeral + second bold span, so all return `null`. Every step uses an
 * anchored or sticky single-pass match and bounds canonical validation to ≤7 chars
 * (`XXXVIII`), keeping scanning linear in `inner`.
 */
function cojRomanHeadingNumber(inner: string): number | null {
  const first = COJ_SPAN_OPEN_RE.exec(inner);
  if (!first || !hasCojBoldClass(first[1] ?? '')) return null;
  COJ_ROMAN_NUMERAL_CLOSE_RE.lastIndex = first[0].length;
  const romanMatch = COJ_ROMAN_NUMERAL_CLOSE_RE.exec(inner);
  const numeral = romanMatch?.[1];
  if (!romanMatch || !numeral || numeral.length > 7 || !CANONICAL_ROMAN_RE.test(numeral)) {
    return null;
  }
  COJ_NBSP_SEP_RE.lastIndex = COJ_ROMAN_NUMERAL_CLOSE_RE.lastIndex;
  COJ_NBSP_SEP_RE.exec(inner);
  COJ_SPAN_OPEN_STICKY_RE.lastIndex = COJ_NBSP_SEP_RE.lastIndex;
  const second = COJ_SPAN_OPEN_STICKY_RE.exec(inner);
  if (!second || !hasCojBoldClass(second[1] ?? '')) return null;
  return romanToInt(numeral);
}

/** The legacy text/html anchor opening a judgment's operative part, `<a name="DI"/>`. */
const LEGACY_OPERATIVE_ANCHOR_RE = /<a\s[^<>]*\bname\s*=\s*"DI"[^<>]*>/gi;

/**
 * The legacy text/html anchor opening an AG opinion's text, `<a name="OP"/>`, which
 * the `<h2>` naming the document ("Opinion of the Advocate-General") follows.
 */
const LEGACY_OPINION_ANCHOR_RE = /<a\s[^<>]*\bname\s*=\s*"OP"[^<>]*>/i;

/**
 * Return a finder for the first `</p>` or `</h2>` at or after a position, for
 * positions asked in ascending order per tag. The closers are found in one pass, and
 * each question only reads forward.
 */
function blockCloser(content: string): (tag: 'p' | 'h2', from: number) => number {
  const closers = { p: [] as number[], h2: [] as number[] };
  for (const m of content.matchAll(CASE_BLOCK_CLOSE_RE)) {
    closers[(m[1] ?? '').toLowerCase() === 'h2' ? 'h2' : 'p'].push(m.index);
  }
  const next = { p: 0, h2: 0 };
  return (tag, from) => {
    const list = closers[tag];
    while ((list[next[tag]] ?? Number.POSITIVE_INFINITY) < from) next[tag]++;
    return list[next[tag]] ?? -1;
  };
}

/**
 * A position moved back to the start of its line when only spaces precede it there,
 * as an act heading's offset is: CONVEX writes one indented tag per line.
 */
function lineAnchored(content: string, at: number): number {
  let start = at;
  while (start > 0 && (content[start - 1] === ' ' || content[start - 1] === '\t')) start--;
  return start === 0 || content[start - 1] === '\n' ? start : at;
}

/** The outermost `<table>` still open at a position, or undefined outside any table. */
function outermostOpenTable(content: string, at: number): number | undefined {
  const open: number[] = [];
  for (const tag of content.matchAll(TABLE_TAG_RE)) {
    if (tag.index >= at) break;
    if (tag[1]) open.pop();
    else if (!tag[0].endsWith('/>')) open.push(tag.index);
  }
  return open[0];
}

/**
 * Text as a Markdown line and the HTML element it renders both read: no ATX marker,
 * backslash escapes, emphasis marks, or carets, and whitespace collapsed.
 */
function landmarkText(text: string): string {
  return text
    .replace(/^\s*#{1,6}\s+/, '')
    .replace(/\\(.)/g, '$1')
    .replace(/[*_^]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** A judgment's or order's operative part, opening at `offset`. */
function operativePart(offset: number): ActHeading {
  return { kind: 'operative_part', number: '', label: labelFor('operative_part', ''), offset };
}

/** Headings before the operative part, numbered by position, then the operative part. */
function sequence<T extends ActHeading>(headings: readonly T[], operative: T | undefined): T[] {
  const kept = operative ? headings.filter((h) => h.offset < operative.offset) : [...headings];
  kept.forEach((h, i) => {
    h.number = String(i + 1);
  });
  return operative ? [...kept, operative] : kept;
}

/**
 * The landmarks of a case-law HTML body. Each heading is a block of heading markup
 * ({@link CASE_HEADING_CLASSES}, `<h2>`, or an outside-table `<p class="coj-normal">`
 * opening with a strictly increasing bold canonical uppercase Roman numeral `I.`–`XXXIX.`
 * + bold title span per #285/#293), labeled
 * with its visible text. A `coj-sum-title-1` heading must open with a bold span,
 * which leaves out the document header, and in a judgment or order the first one
 * before the first numbered paragraph (`id="pointN"` / `name="pointN"`, #298) is
 * the document's title ("Judgment", "Arrêt"), not a section.
 * `<p class="coj-subtitle">` carries case captions and party names and is excluded.
 * In an AG opinion, a first heading that is the `<h2>` directly after the legacy
 * `<a name="OP"/>` anchor is the document's title ("Opinion of the Advocate-General")
 * and would span the whole opinion, so it is left out too. The operative part is the
 * legacy `<a name="DI"/>` anchor, else the last paragraph opening with the served
 * language's formula; CONVEX lays that paragraph out in a table cell, which a quoted
 * heading of an amending act also sits in (#106), so a table does not disqualify it
 * here, and the part starts at the outermost table holding it. A heading after the
 * operative part's start belongs to it, as the legacy `<h2>` after the anchor does.
 * Every closer is found in one forward pass.
 */
function htmlLandmarks(
  content: string,
  formula: RegExp,
  ruling: boolean,
  firstPointOffset: number | undefined,
): Landmark[] {
  const closerOf = blockCloser(content);
  let tableAt: ((at: number) => number | undefined) | undefined;
  const headings: Landmark[] = [];
  let lastFormula: number | undefined;
  let formulaText = '';
  let seenBoldCoj = false;
  let hasCojSectionTitle = false;
  let lastCojRoman = 0;
  for (const open of content.matchAll(CASE_BLOCK_OPEN_RE)) {
    const tag = (open[1] ?? '').toLowerCase() === 'h2' ? 'h2' : 'p';
    const start = open.index + open[0].length;
    const end = closerOf(tag, start);
    if (end === -1) continue;
    const inner = content.slice(start, end);
    const classes = parseClassList(open[2] ?? '');
    const coj = classes.includes('coj-sum-title-1');
    let cojNormalHeading = false;
    if (tag === 'p' && classes.includes('coj-normal') && !hasCojSectionTitle) {
      tableAt ??= outermostOpenTableTracker(content);
      if (tableAt(open.index) === undefined) {
        const roman = cojRomanHeadingNumber(inner);
        if (roman !== null && roman > lastCojRoman) {
          cojNormalHeading = true;
          lastCojRoman = roman;
        }
      }
    }
    const heading =
      tag === 'h2' ||
      cojNormalHeading ||
      (classes.some((c) => CASE_HEADING_CLASSES.has(c)) && (!coj || COJ_BOLD_OPEN_RE.test(inner)));
    if (!heading && !ruling) continue;
    const text = visibleText(inner);
    if (heading && text) {
      if (coj) {
        const isDocTitle =
          !seenBoldCoj && ruling && firstPointOffset !== undefined && open.index < firstPointOffset;
        seenBoldCoj = true;
        if (isDocTitle) continue;
        hasCojSectionTitle = true;
      }
      headings.push({
        kind: 'heading',
        number: '',
        label: text,
        offset: lineAnchored(content, open.index),
        atx: tag === 'h2',
        text: landmarkText(text),
      });
    } else if (!heading && formula.test(text)) {
      lastFormula = open.index;
      formulaText = text;
    }
  }

  let operative: Landmark | undefined;
  const anchor = ruling ? [...content.matchAll(LEGACY_OPERATIVE_ANCHOR_RE)].at(-1) : undefined;
  if (anchor) {
    const title = headings.find((h) => h.offset > anchor.index);
    operative = {
      ...operativePart(lineAnchored(content, anchor.index)),
      atx: title?.atx ?? false,
      text: title?.text ?? '',
    };
  } else if (lastFormula !== undefined) {
    operative = {
      ...operativePart(
        lineAnchored(content, outermostOpenTable(content, lastFormula) ?? lastFormula),
      ),
      atx: false,
      text: landmarkText(formulaText),
    };
  }

  const [first] = headings;
  const opinionAnchor = ruling ? undefined : LEGACY_OPINION_ANCHOR_RE.exec(content);
  const opinionTextStart = opinionAnchor ? opinionAnchor.index + opinionAnchor[0].length : -1;
  const dropOpinionTitle =
    first?.atx &&
    opinionTextStart !== -1 &&
    first.offset >= opinionTextStart &&
    content.slice(opinionTextStart, first.offset).trim() === '';
  const sections = dropOpinionTitle ? headings.slice(1) : headings;
  return sequence(sections, operative);
}

/** One case-law paragraph in HTML, with its normalized opening prose for Markdown alignment (#280). */
interface HtmlParagraph extends ActHeading {
  opening: string;
}

/** An HTML opening tag (name in group 1, attributes in group 2). `[^<>]` stays inside one tag. */
const HTML_OPEN_TAG_RE = /<([a-z][a-z0-9]*)\b([^<>]*)>/gi;

/** An `id="pointN"` or `name="pointN"` paragraph anchor attribute (#280, #298). */
const POINT_ATTR_RE = /(?:^|[\s/"'])(?:id|name)\s*=\s*(?:"point([1-9]\d*)"|'point([1-9]\d*)')/i;

/** An HTML `<p>` or `</p>` tag, closing slash in group 1, case-insensitive (handles Word `<P>`). */
const CASE_P_TAG_RE = /<(\/?)p(?=[\s/>])[^<>]*>/gi;

/** An HTML `<hr>` tag, attributes in group 1. `[^<>]` stays inside one tag. */
const CASE_HR_TAG_RE = /<hr\b([^<>]*)>/gi;

/** Footnote class value on `<hr>` or `<p>`: `coj-note` or `note`. */
const CASE_NOTE_CLASS_RE =
  /\bclass\s*=\s*(?:"[^"]*\b(?:coj-)?note\b[^"]*"|'[^']*\b(?:coj-)?note\b[^']*')/i;

/** Visible characters of opening prose matched to locate a case-law paragraph in Markdown. */
const PARAGRAPH_OPENING_CHARS = 32;

/** Maximum HTML characters probed after a paragraph anchor to read its opening prose. */
const POINT_PROBE_CHARS = 2_000;

/**
 * Forward-only tracker for the outermost `<table>` open at ascending positions.
 * One pass over `<table>` tags serves every anchor in O(N) total.
 */
function outermostOpenTableTracker(content: string): (at: number) => number | undefined {
  const tags = [...content.matchAll(TABLE_TAG_RE)];
  let next = 0;
  const open: number[] = [];
  return (at) => {
    for (let tag = tags[next]; tag && tag.index < at; tag = tags[++next]) {
      if (tag[1]) open.pop();
      else if (!tag[0].endsWith('/>')) open.push(tag.index);
    }
    return open[0];
  };
}

/**
 * Forward-only tracker for the enclosing `<p>`/`<P>` opener at ascending positions.
 * HTML paragraphs cannot nest, so the latest unclosed `<p>` is the enclosing one.
 */
function enclosingParagraphTracker(content: string): (at: number) => number | undefined {
  const tags = [...content.matchAll(CASE_P_TAG_RE)];
  let next = 0;
  let openAt: number | undefined;
  return (at) => {
    for (let tag = tags[next]; tag && tag.index < at; tag = tags[++next]) {
      if (tag[1]) openAt = undefined;
      else if (!tag[0].endsWith('/>')) openAt = tag.index;
    }
    return openAt;
  };
}

/** Normalize HTML inline prose for Markdown matching: inline tags drop without adding spaces. */
function paragraphSnippetHtml(inner: string, maxChars = PARAGRAPH_OPENING_CHARS): string {
  let plain = inner;
  if (plain.includes('<')) {
    let previous: string;
    do {
      previous = plain;
      plain = plain.replace(/<br\b[^<>]*>/gi, ' ').replace(/<[^<>]*>/g, '');
    } while (plain !== previous);
  }
  const decoded = plain.includes('&') ? decodeEntities(plain) : plain;
  return landmarkText(decoded).slice(0, maxChars).trim();
}

/** Extract the normalized opening prose of a paragraph anchor from a bounded HTML slice. */
function extractAnchorOpening(
  content: string,
  tag: string,
  afterAnchor: number,
  nextAnchorAt: number,
): string {
  const probe = content.slice(afterAnchor, Math.min(nextAnchorAt, afterAnchor + POINT_PROBE_CHARS));
  if (tag === 'p') {
    const closeCount = /<\/p\s*>/i.exec(probe);
    const afterCount = closeCount ? closeCount.index + closeCount[0].length : 0;
    const rest = probe.slice(afterCount);
    const proseOpen = /<p\b[^<>]*>/i.exec(rest);
    if (!proseOpen) return '';
    const innerStart = proseOpen.index + proseOpen[0].length;
    const afterOpen = rest.slice(innerStart);
    const stop = afterOpen.search(/<\/p\s*>|<p(?=[\s/>])|<\/td\s*>/i);
    return paragraphSnippetHtml(stop === -1 ? afterOpen : afterOpen.slice(0, stop));
  }
  const closeA = /<\/a\s*>/i.exec(probe);
  const innerStart = closeA ? closeA.index + closeA[0].length : 0;
  const afterA = probe.slice(innerStart);
  const stop = afterA.search(/<\/p\s*>|<p(?=[\s/>])/i);
  return paragraphSnippetHtml(stop === -1 ? afterA : afterA.slice(0, stop));
}

/**
 * Opening words of the first `<p>`/`<P>` with visible text at or after `at` (case-insensitive),
 * normalized through {@link landmarkText} for matching a case-law footnote boundary in Markdown.
 */
function caseLawOpeningWords(html: string, at: number): string {
  const probe = html.slice(at, at + 4_000);
  const re = /<p\b[^<>]*>/gi;
  for (let open = re.exec(probe); open; open = re.exec(probe)) {
    const start = re.lastIndex;
    const rest = probe.slice(start);
    const stop = rest.search(/<\/p\s*>|<p(?=[\s/>])/i);
    const inner = stop === -1 ? rest.slice(0, PARAGRAPH_PROBE_CHARS) : rest.slice(0, stop);
    const text = paragraphSnippetHtml(inner, OPENING_WORDS_CHARS);
    if (text) return text;
  }
  return '';
}

/**
 * Footnote separator offsets in a case-law HTML body (#280): every `<hr class="coj-note"/>`
 * or `<hr class="note"/>`, bare `<HR>` (Word export) after the first paragraph, and — when
 * no `<hr>` follows the last paragraph — the first trailing `<p class="coj-note">` or
 * `<p class="note">` after it.
 */
function htmlCaseLawFootnoteBoundaries(
  content: string,
  firstParagraphOffset: number | undefined,
  lastParagraphOffset: number | undefined,
): number[] {
  const stops: number[] = [];
  for (const hr of content.matchAll(CASE_HR_TAG_RE)) {
    const attrs = hr[1] ?? '';
    const isNoteHr = CASE_NOTE_CLASS_RE.test(attrs);
    const isBareAfterPoint =
      firstParagraphOffset !== undefined &&
      hr.index > firstParagraphOffset &&
      !/\bclass\s*=/i.test(attrs);
    if (isNoteHr || isBareAfterPoint) {
      stops.push(lineAnchored(content, hr.index));
    }
  }
  if (lastParagraphOffset !== undefined && !stops.some((at) => at > lastParagraphOffset)) {
    const re = /<p\b([^<>]*)>/gi;
    re.lastIndex = lastParagraphOffset;
    for (let open = re.exec(content); open; open = re.exec(content)) {
      if (CASE_NOTE_CLASS_RE.test(open[1] ?? '')) {
        stops.push(lineAnchored(content, open.index));
        break;
      }
    }
  }
  stops.sort((a, b) => a - b);
  return stops.filter((at, i) => i === 0 || at !== stops[i - 1]);
}

/**
 * Parse a case-law HTML body's outline landmarks, numbered paragraphs (`id="pointN"` /
 * `NAME="pointN"`, #280), and footnote boundaries in linear time.
 */
function htmlCaseLawStructure(
  content: string,
  formula: RegExp,
  ruling: boolean,
  extractOpening: boolean,
): {
  footnoteBoundaries: number[];
  landmarks: Landmark[];
  paragraphs: HtmlParagraph[];
} {
  const rawAnchors: { afterAnchor: number; index: number; number: string; tag: string }[] = [];
  if (/point[1-9]/i.test(content)) {
    for (const open of content.matchAll(HTML_OPEN_TAG_RE)) {
      const attrs = open[2] ?? '';
      if (attrs.length < 10) continue;
      const point = POINT_ATTR_RE.exec(attrs);
      if (!point) continue;
      const num = point[1] ?? point[2] ?? '';
      if (!num) continue;
      rawAnchors.push({
        index: open.index,
        afterAnchor: open.index + open[0].length,
        tag: (open[1] ?? '').toLowerCase(),
        number: num,
      });
    }
  }

  const landmarks = htmlLandmarks(content, formula, ruling, rawAnchors[0]?.index);
  const operativeOffset = landmarks.find((h) => h.kind === 'operative_part')?.offset;

  const tableAt = rawAnchors.length > 0 ? outermostOpenTableTracker(content) : undefined;
  const enclosingPAt = rawAnchors.length > 0 ? enclosingParagraphTracker(content) : undefined;
  const paragraphs: HtmlParagraph[] = [];
  for (let i = 0; i < rawAnchors.length; i++) {
    const anchor = rawAnchors[i] as (typeof rawAnchors)[number];
    const tableStart = tableAt?.(anchor.index);
    const start =
      tableStart !== undefined
        ? tableStart
        : anchor.tag === 'p'
          ? anchor.index
          : (enclosingPAt?.(anchor.index) ?? anchor.index);
    const offset = lineAnchored(content, start);
    if (operativeOffset !== undefined && offset >= operativeOffset) continue;
    const nextAnchorAt = rawAnchors[i + 1]?.index ?? content.length;
    paragraphs.push({
      kind: 'paragraph',
      number: anchor.number,
      label: labelFor('paragraph', anchor.number),
      offset,
      opening: extractOpening
        ? extractAnchorOpening(content, anchor.tag, anchor.afterAnchor, nextAnchorAt)
        : '',
    });
  }

  const footnoteBoundaries =
    paragraphs.length > 0
      ? htmlCaseLawFootnoteBoundaries(content, paragraphs[0]?.offset, paragraphs.at(-1)?.offset)
      : [];
  return { landmarks, paragraphs, footnoteBoundaries };
}

/**
 * Strip inline Markdown links (`[label](url)` → `label`) in one linear pass so
 * opening prose containing an external link matches its source HTML text.
 */
function stripMarkdownLinks(text: string): string {
  if (!text.includes('](')) return text;
  const nextOpen = forwardFinder(text, '[');
  const nextBracket = forwardFinder(text, ']');
  const nextParen = forwardFinder(text, ')');
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === '[') {
      const closeBracket = nextBracket(i + 1);
      if (closeBracket === -1) return out + text.slice(i);
      const nestedOpen = nextOpen(i + 1);
      if ((nestedOpen === -1 || nestedOpen > closeBracket) && text[closeBracket + 1] === '(') {
        const closeParen = nextParen(closeBracket + 2);
        if (closeParen === -1) return out + text.slice(i);
        out += text.slice(i + 1, closeBracket);
        i = closeParen + 1;
        continue;
      }
    }
    out += text[i];
    i++;
  }
  return out;
}

/** An ATX heading line in Markdown. */
const ATX_LINE_RE = /^\s*#{1,6}\s/;

/** Leading paragraph number on a normalized Markdown line (`14 ...` or `14. ...`). */
const MD_PARAGRAPH_LEAD_RE = /^([1-9]\d*)\.?\s+(.*)$/;

/**
 * The landmarks, numbered paragraphs, and footnote boundaries of a case-law
 * Markdown body. Conversion drops the markup that marks them, so they are read
 * from the HTML the Markdown was rendered from and found in the Markdown in
 * order: headings by exact text match (ATX line for an HTML heading element),
 * numbered paragraphs by paragraph number + opening prose so quoted legislation
 * lines never collide (#280), and footnote separators by opening words of the
 * first footnote paragraph. Without `sourceHtml`, only the operative part
 * formula is read.
 */
function markdownCaseLawStructure(
  markdown: string,
  sourceHtml: string | undefined,
  formula: RegExp,
  ruling: boolean,
): {
  headings: ActHeading[];
  paragraphs: ActHeading[];
  rankedBoundaries: RankedBoundary[];
} {
  const lines: { atx: boolean; offset: number; plain: string; text: string }[] = [];
  let offset = 0;
  for (const line of markdown.split('\n')) {
    const flat = flattenScriptMarks(withoutImageMarkers(line));
    const text = landmarkText(flat);
    const plain = flat.includes('](') ? landmarkText(stripMarkdownLinks(flat)) : text;
    lines.push({ atx: ATX_LINE_RE.test(line), offset, text, plain });
    offset += line.length + 1;
  }
  const byText = Map.groupBy(lines.keys(), (i) => lines[i]?.text ?? '');

  const htmlStruct =
    sourceHtml === undefined ? undefined : htmlCaseLawStructure(sourceHtml, formula, ruling, true);

  const found: ActHeading[] = [];
  let cursor = -1;
  let operativeLine: number | undefined;
  for (const landmark of htmlStruct?.landmarks ?? []) {
    if (!landmark.text) continue;
    const index = byText
      .get(landmark.text)
      ?.find((i) => i > cursor && (!landmark.atx || lines[i]?.atx));
    const line = index === undefined ? undefined : lines[index];
    if (index === undefined || !line) continue;
    cursor = index;
    if (landmark.kind === 'operative_part') operativeLine = index;
    found.push({
      kind: landmark.kind,
      number: landmark.number,
      label: landmark.label,
      offset: line.offset,
    });
  }

  let headings = found;
  if (ruling && !found.some((h) => h.kind === 'operative_part')) {
    const formulaIdx = lines.findLastIndex((l) => formula.test(l.text));
    if (formulaIdx !== -1) {
      const formulaLine = lines[formulaIdx] as (typeof lines)[number];
      operativeLine = formulaIdx;
      headings = [
        ...found.filter((h) => h.offset < formulaLine.offset),
        operativePart(formulaLine.offset),
      ];
    }
  }

  const paragraphs: ActHeading[] = [];
  const rankedBoundaries: RankedBoundary[] = [];
  if (sourceHtml !== undefined && htmlStruct && htmlStruct.paragraphs.length > 0) {
    const byParagraphNumber = new Map<string, { index: number; rest: string }[]>();
    const maxLine = operativeLine ?? lines.length;
    for (let i = 0; i < maxLine; i++) {
      const plain = lines[i]?.plain ?? '';
      const m = MD_PARAGRAPH_LEAD_RE.exec(plain);
      if (!m) continue;
      const num = m[1] as string;
      const rest = m[2] as string;
      const list = byParagraphNumber.get(num);
      if (list) list.push({ index: i, rest });
      else byParagraphNumber.set(num, [{ index: i, rest }]);
    }

    let paraCursor = -1;
    for (const p of htmlStruct.paragraphs) {
      const candidates = byParagraphNumber.get(p.number);
      if (!candidates) continue;
      const match =
        candidates.find(
          (c) => c.index > paraCursor && (!p.opening || c.rest.startsWith(p.opening)),
        ) ??
        (p.opening.length > 12
          ? candidates.find(
              (c) => c.index > paraCursor && c.rest.startsWith(p.opening.slice(0, 12)),
            )
          : undefined);
      if (!match) continue;
      paraCursor = match.index;
      paragraphs.push({
        kind: 'paragraph',
        number: p.number,
        label: p.label,
        offset: (lines[match.index] as (typeof lines)[number]).offset,
      });
    }

    for (const at of htmlStruct.footnoteBoundaries) {
      const words = caseLawOpeningWords(sourceHtml, at);
      if (!words) continue;
      for (let i = Math.max(0, paraCursor + 1); i < lines.length; i++) {
        const line = lines[i] as (typeof lines)[number];
        if (line.plain.startsWith(words)) {
          rankedBoundaries.push({ offset: line.offset, rank: RANK.paragraph });
          break;
        }
      }
    }
  }

  return { headings, paragraphs, rankedBoundaries };
}

/** A Formex `<GR.SEQ ...>` opener, attributes in group 1. `[^<>]` stays inside one tag. */
const FORMEX_GR_SEQ_OPEN_RE = /<GR\.SEQ\b([^<>]*)>/g;

/** The level attribute on a `<GR.SEQ>` opener when it is level 1 or 2. */
const FORMEX_GR_SEQ_LEVEL_RE = /\bLEVEL="([12])"/;

/** The `<TITLE><TI>` directly opening a Formex section. Sticky. */
const FORMEX_SECTION_TITLE_RE = /\s*<TITLE>\s*<TI>/y;

/** A Formex judgment's or order's operative part, `<JURISDICTION>`. */
const FORMEX_JURISDICTION_RE = /<JURISDICTION(?=[\s/>])[^<>]*>/g;

/** Formex case-law container and paragraph tags for single-pass depth tracking (#280). */
const FORMEX_CASE_PARA_TAG_RE = /<(\/?)(NP\.ECR|NP|QUOT\.S|LIST|JURISDICTION)(?=[\s/>])([^<>]*)>/g;

/** Sticky `<NO.P>` opener directly following a Formex `<NP>` or `<NP.ECR>` opener. */
const FORMEX_NO_P_OPEN_RE = /\s*<NO\.P\b[^<>]*>/y;

/** Positive Arabic paragraph number inside `<NO.P>`, with optional trailing period. */
const FORMEX_NUMERIC_NO_P_RE = /^([1-9]\d*)\.?$/;

/** `<NP.ECR IDENTIFIER="NP0001">` attribute value. */
const FORMEX_NP_ECR_ID_RE = /\bIDENTIFIER\s*=\s*"NP0*([1-9]\d*)"/i;

/**
 * The landmarks and numbered paragraphs of a case-law Formex body. Formex 05.58+
 * puts top-level sections directly at `<GR.SEQ LEVEL="1">` (with subheadings at
 * `LEVEL="2"`), whereas older Formex 05.55 (`62012CJ0131`) wraps the entire body
 * in a single `<GR.SEQ LEVEL="1">` "Judgment" around `LEVEL="2"` sections. Both
 * `<GR.SEQ>` scanning and `<JURISDICTION>` resolution skip blocks inside `<QUOT.S>`
 * and `<ANNEX>`/`<CONS.ANNEX>` at any nesting depth (without treating inline
 * `<QUOT.START>`/`<QUOT.END>` punctuation marks as containers), and `<GR.SEQ>`
 * scanning stops at the last non-quoted `<JURISDICTION>` before deciding whether
 * more than one `LEVEL="1"` section is present (#294). When more than one
 * `LEVEL="1"` section is present, `LEVEL="1"` is used — dropping a leading
 * `LEVEL="1"` before the first paragraph when `ruling` is true (mirroring
 * {@link htmlLandmarks} dropping "Judgment"); otherwise `LEVEL="2"` is kept.
 * Also reads numbered paragraphs from either modern `<NP.ECR IDENTIFIER="NP0001">`
 * or older top-level numeric `<NP><NO.P>N</NO.P>` outside `<QUOT.S>`, `<LIST>`,
 * and `<JURISDICTION>` (#280). Each paragraph also emits a rank-scoped boundary
 * at its closing tag so trailing structural closers or footnotes are excluded.
 */
function formexCaseLawStructure(
  content: string,
  ruling: boolean,
): {
  headings: ActHeading[];
  paragraphs: ActHeading[];
  rankedBoundaries: RankedBoundary[];
} {
  const quoteEvents = nestingEvents(content, FORMEX_QUOT_S_TAG_RE);
  const annexEvents = nestingEvents(content, FORMEX_ANNEX_TAG_RE);

  let jurisdictionOffset: number | undefined;
  if (ruling) {
    const jurisQuoteDepth = nestingDepthFrom(quoteEvents);
    const jurisAnnexDepth = nestingDepthFrom(annexEvents);
    for (const m of content.matchAll(FORMEX_JURISDICTION_RE)) {
      if (jurisQuoteDepth(m.index) === 0 && jurisAnnexDepth(m.index) === 0) {
        jurisdictionOffset = m.index;
      }
    }
  }

  const nextTiClose = forwardFinder(content, '</TI>');
  const grSeqQuoteDepth = nestingDepthFrom(quoteEvents);
  const grSeqAnnexDepth = nestingDepthFrom(annexEvents);
  const level1: ActHeading[] = [];
  const level2: ActHeading[] = [];
  for (const open of content.matchAll(FORMEX_GR_SEQ_OPEN_RE)) {
    if (jurisdictionOffset !== undefined && open.index >= jurisdictionOffset) break;
    if (grSeqQuoteDepth(open.index) > 0 || grSeqAnnexDepth(open.index) > 0) continue;
    const level = FORMEX_GR_SEQ_LEVEL_RE.exec(open[1] ?? '')?.[1];
    if (!level) continue;
    FORMEX_SECTION_TITLE_RE.lastIndex = open.index + open[0].length;
    if (!FORMEX_SECTION_TITLE_RE.exec(content)) continue;
    const close = nextTiClose(FORMEX_SECTION_TITLE_RE.lastIndex);
    if (close === -1) break;
    const label = formexText(content.slice(FORMEX_SECTION_TITLE_RE.lastIndex, close));
    if (!label) continue;
    const heading: ActHeading = { kind: 'heading', number: '', label, offset: open.index };
    if (level === '1') level1.push(heading);
    else level2.push(heading);
  }

  const nextNoPClose = forwardFinder(content, '</NO.P>');
  const readNoP = (afterOpen: number): string | undefined => {
    FORMEX_NO_P_OPEN_RE.lastIndex = afterOpen;
    if (!FORMEX_NO_P_OPEN_RE.exec(content)) return undefined;
    const innerStart = FORMEX_NO_P_OPEN_RE.lastIndex;
    const close = nextNoPClose(innerStart);
    if (close === -1 || close - innerStart > 120) return undefined;
    const num = FORMEX_NUMERIC_NO_P_RE.exec(formexText(content.slice(innerStart, close)));
    return num?.[1];
  };

  let quotDepth = 0;
  let listDepth = 0;
  let jurisDepth = 0;
  let npEcrDepth = 0;
  let npDepth = 0;
  const ecrSpans: { end: number; number: string; offset: number }[] = [];
  const npSpans: { end: number; number: string; offset: number }[] = [];
  let activeEcr: { end: number; number: string; offset: number } | undefined;
  let activeNp: { end: number; number: string; offset: number } | undefined;

  for (const m of content.matchAll(FORMEX_CASE_PARA_TAG_RE)) {
    const close = Boolean(m[1]);
    const self = !close && m[0].endsWith('/>');
    const name = m[2];
    if (name === 'QUOT.S') {
      if (!self) quotDepth = Math.max(0, quotDepth + (close ? -1 : 1));
      continue;
    }
    if (name === 'LIST') {
      if (!self) listDepth = Math.max(0, listDepth + (close ? -1 : 1));
      continue;
    }
    if (name === 'JURISDICTION') {
      if (!self && quotDepth === 0) jurisDepth = Math.max(0, jurisDepth + (close ? -1 : 1));
      continue;
    }
    if (name === 'NP.ECR') {
      if (!close) {
        if (quotDepth === 0 && listDepth === 0 && jurisDepth === 0 && npEcrDepth === 0) {
          const num = FORMEX_NP_ECR_ID_RE.exec(m[3] ?? '')?.[1] ?? readNoP(m.index + m[0].length);
          if (num) {
            const entry = { number: num, offset: m.index, end: self ? m.index + m[0].length : -1 };
            ecrSpans.push(entry);
            if (!self) activeEcr = entry;
          }
        }
        if (!self) npEcrDepth++;
      } else {
        npEcrDepth = Math.max(0, npEcrDepth - 1);
        if (npEcrDepth === 0 && activeEcr) {
          activeEcr.end = m.index + m[0].length;
          activeEcr = undefined;
        }
      }
      continue;
    }
    if (name === 'NP') {
      if (!close) {
        if (
          quotDepth === 0 &&
          listDepth === 0 &&
          jurisDepth === 0 &&
          npDepth === 0 &&
          npEcrDepth === 0
        ) {
          const num = readNoP(m.index + m[0].length);
          if (num) {
            const entry = { number: num, offset: m.index, end: self ? m.index + m[0].length : -1 };
            npSpans.push(entry);
            if (!self) activeNp = entry;
          }
        }
        if (!self) npDepth++;
      } else {
        npDepth = Math.max(0, npDepth - 1);
        if (npDepth === 0 && activeNp) {
          activeNp.end = m.index + m[0].length;
          activeNp = undefined;
        }
      }
    }
  }

  const chosen = ecrSpans.length > 0 ? ecrSpans : npSpans;
  let rawHeadings = level2;
  if (level1.length > 1) {
    const firstParagraphOffset = chosen[0]?.offset;
    const dropLeadingTitle =
      ruling &&
      firstParagraphOffset !== undefined &&
      level1[0] !== undefined &&
      level1[0].offset < firstParagraphOffset;
    rawHeadings = dropLeadingTitle ? level1.slice(1) : level1;
  }
  const sequenced = sequence(
    rawHeadings,
    jurisdictionOffset !== undefined ? operativePart(jurisdictionOffset) : undefined,
  );

  const paragraphs: ActHeading[] = chosen.map((p) => ({
    kind: 'paragraph',
    number: p.number,
    label: labelFor('paragraph', p.number),
    offset: p.offset,
  }));
  const rankedBoundaries: RankedBoundary[] = chosen
    .filter((p) => p.end > p.offset)
    .map((p) => ({ offset: p.end, rank: RANK.paragraph }));
  return { headings: sequenced, paragraphs, rankedBoundaries };
}

// --- Selection ---

/**
 * Normalize a selector token to the language-neutral number headings carry: drop
 * a leading English kind word, then a kind word of the served language where that
 * language writes it, before the number or after it ("Artikel 1", "1. cikk"), and
 * a trailing period. The token is split into words rather than matched with a
 * whitespace-spanning pattern, so a caller-sized token is read in one pass.
 */
function normalizeToken(
  token: string,
  kind: SectionKind,
  { articleOne, selectorWord }: Vocabulary,
): string {
  const words = token
    .trim()
    .replace(/^(article|chapter|section|annex|recital|heading|paragraph)\s+/i, '')
    .split(/\s+/);
  if (words.length > 1 && selectorWord.test(words[0] ?? '')) words.shift();
  else if (words.length > 1 && selectorWord.test(words.at(-1) ?? '')) words.pop();
  const number = words.join(' ').replace(/\.$/, '');
  return kind === 'article' && number.toLowerCase() === articleOne ? '1' : neutralNumber(number);
}

const ROMAN_VALUES: Record<string, number> = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };

/** Convert a Roman numeral to an integer, or null when not a clean Roman numeral. */
function romanToInt(s: string): number | null {
  if (!/^[IVXLCDM]+$/.test(s)) return null;
  let total = 0;
  let prev = 0;
  for (let i = s.length - 1; i >= 0; i--) {
    const val = ROMAN_VALUES[s[i] ?? ''] ?? 0;
    if (val < prev) total -= val;
    else {
      total += val;
      prev = val;
    }
  }
  return total;
}

/** A key two numbering tokens share when they denote the same unit (Roman ↔ Arabic). */
function unitKey(number: string): string {
  const value = romanToInt(number) ?? (/^\d+$/.test(number) ? Number(number) : undefined);
  return value === undefined ? number : `=${value}`;
}

/**
 * An inserted provision's number in neutral form ("21A", "IIIA", "1BIS"), its stem in
 * group 1. "IC" splits as I and C because IC is no canonical Roman numeral; "IV" is 4.
 */
const INSERTED_NUMBER_RE = new RegExp(`^(\\d+|[IVXLCDM]+)(?:[A-Z]{1,2}|\\s?${LATIN_SUFFIX})$`, 'i');

/** The whole number of a Roman or Arabic numeral, or undefined when `text` is neither. */
function wholeNumber(text: string): number | undefined {
  if (/^\d+$/.test(text)) return Number(text);
  return text && CANONICAL_ROMAN_RE.test(text) ? (romanToInt(text) ?? undefined) : undefined;
}

/** The whole number an inserted provision follows: 21 for "21A", 3 for "IIIA". */
function insertedAfter(number: string): number | undefined {
  if (wholeNumber(number) !== undefined) return undefined;
  return wholeNumber(INSERTED_NUMBER_RE.exec(number)?.[1] ?? '');
}

/** Order of two provisions inserted after the same one: "21A" before "21B" before "21AA". */
function compareInserted(a: string, b: string): number {
  return a.length - b.length || (a < b ? -1 : Number(a > b));
}

/** The select field each kind word names (#195, #280); a section word names none, as no field takes one. */
const FIELD_OF_KIND = {
  article: 'articles',
  chapter: 'chapters',
  section: undefined,
  annex: 'annexes',
  recital: 'recitals',
  heading: 'headings',
  paragraph: 'paragraphs',
} as const satisfies Record<
  Exclude<SectionKind, 'operative_part'>,
  keyof SectionSelectors | undefined
>;

type WordKind = keyof typeof FIELD_OF_KIND;

/**
 * A whole word naming a heading kind, in any case: English `article`, `chapter`,
 * `section`, `annex`, `recital`, `heading`, or `paragraph`, or any language's
 * article, chapter, section, or annex keyword ({@link HEADING_FORMS}). The named
 * group that matched is the kind. No keyword names two kinds across the 24
 * languages — `Artikel`, `KAPITEL`, `AFDELING`, and `ANEXO` each name the same
 * kind in every language that writes them — so a word's kind never depends on the
 * language served.
 */
const KIND_WORD = new RegExp(
  `^(?:${(['article', 'chapter', 'section', 'annex'] as const)
    .map((kind) => {
      const keywords = Object.values(HEADING_FORMS).map((forms) =>
        keywordSource(splitForm(forms[kind]).keyword),
      );
      return `(?<${kind}>${[...new Set([kind, ...keywords])].join('|')})`;
    })
    .join('|')}|(?<recital>recital)|(?<heading>heading)|(?<paragraph>paragraph))$`,
  'iu',
);

/** Reads the kind a word names, or undefined for a word that names none. */
type KindReader = (word: string) => WordKind | undefined;

/** The kind a heading keyword names in any language, or undefined for any other word. */
function headingWordKind(word: string): WordKind | undefined {
  const groups = KIND_WORD.exec(word)?.groups;
  if (!groups) return undefined;
  return (Object.keys(FIELD_OF_KIND) as WordKind[]).find((kind) => groups[kind] !== undefined);
}

/** An English kind word, singular, plural, or abbreviated. */
const ENGLISH_KIND_WORD_RE =
  /^(?:(?:art|article)s?\.?|chapters?|recitals?|annex(?:es)?|headings?|paragraphs?|section)$/i;

/** The kind a word names in a citation: a heading keyword, or its English plural or abbreviation. */
function kindOfWord(word: string): WordKind | undefined {
  if (/^(?:art|article)s?\.?$/i.test(word)) return 'article';
  if (/^annexes$/i.test(word)) return 'annex';
  return headingWordKind(
    /^(?:chapters|recitals|headings|paragraphs)$/i.test(word) ? word.slice(0, -1) : word,
  );
}

/**
 * Fold a normalized number token for case-, whitespace-, and ordinal-insensitive
 * matching against printed numbers (`"21 bis"` ↔ `"21bis"`, `"21.º-A"` ↔ `"21.o-A"`,
 * `"21 a"` ↔ `"21A"`, #270).
 */
function foldNumber(token: string): string {
  return neutralNumber(token).replaceAll('º', 'O').replace(/\s+/g, '');
}

/** Maximum characters read at a heading's offset to extract its printed number. */
const PRINTED_HEADING_PROBE_CHARS = 500;

/**
 * Extract the folded printed number of `heading` from `content` at `heading.offset`
 * so `select` matches printed forms (`21 bis`, `21.o-A`, `8.o A`, `21.a`, `21 a`,
 * `21α`, `21а`, `1 BIS`) across `html`, `markdown`, and `xml` without a per-language
 * suffix table (#270). Returns `""` for unnumbered headings (`number === ""`).
 */
function printedHeadingNumber(
  content: string,
  heading: ActHeading,
  vocabulary: Vocabulary,
): string {
  if (!heading.number) return '';
  const slice = content.slice(heading.offset, heading.offset + PRINTED_HEADING_PROBE_CHARS);
  let text = '';
  if (slice.startsWith('<ANNEX') || slice.startsWith('<CONS.ANNEX')) return '';
  if (slice.startsWith('<TI.ART>')) {
    const close = slice.indexOf('</TI.ART>', '<TI.ART>'.length);
    if (close === -1) return '';
    text = formexText(slice.slice('<TI.ART>'.length, close));
  } else if (slice.startsWith('<TI>')) {
    const close = slice.indexOf('</TI>', '<TI>'.length);
    if (close === -1) return '';
    text = formexText(slice.slice('<TI>'.length, close));
  } else if (/^\s*<p(?=[\s/>])/i.test(slice)) {
    const close = slice.search(/<\/p\s*>/i);
    text = visibleText(close === -1 ? (slice.split('\n', 1)[0] ?? '') : slice.slice(0, close));
  } else if (/^\s*</.test(slice)) {
    const close = slice.search(/<\/p\s*>|\n/i);
    text = visibleText(close === -1 ? slice : slice.slice(0, close));
  } else {
    const nl = slice.indexOf('\n');
    const line = nl === -1 ? slice : slice.slice(0, nl);
    text = plainMarkdown(withoutImageMarkers(line)).replaceAll('*', '').trim();
  }
  if (!text) return '';
  if (heading.title && text.endsWith(heading.title)) {
    text = text.slice(0, text.length - heading.title.length).trim();
  }
  return foldNumber(normalizeToken(text, heading.kind, vocabulary));
}

// --- Selector grammar (#195, #270, #305) ---

/** A word saying which sub-unit is meant, on its own or before its name ("first subparagraph"). */
const UNIT_POSITION =
  '(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|last|introductory)';

/** The sub-units EU texts cite below an article, chapter, annex, or recital. */
const UNIT_NAME =
  '(?:(?:(?:sub-?)?(?:paragraph|point|section)|part|indent|sentence|letter|table|appendix|phrase|wording)s?|(?:sub-?)?paras?\\.?)';

/** A sub-unit's name, its position in group 1, up to the end of the word. Sticky. */
const UNIT_NAME_RE = new RegExp(
  ` ?(?:(${UNIT_POSITION})(?: ${UNIT_NAME})?|${UNIT_NAME})(?![\\p{L}\\p{N}])`,
  'iuy',
);

/** A sub-unit's own label: in parentheses (group 1) or bare (group 2), "1a", "f", "iii", or "aa". Sticky. */
const UNIT_LABEL_RE =
  /(?:\((\d+[a-z]{0,2}|[ivxlcdm]+[a-z]?|[a-z]{1,2})\)|(\d+[a-z]{0,2}|[ivxlcdm]+[a-z]?|[a-z]{1,2})(?![\p{L}\p{N}]))/iuy;

/** One decimal level below a number ("1.2", "point 4.1"). Sticky. */
const UNIT_DECIMAL_RE = /\.\d+/y;

/** Where a provision's own number stops: at its first sub-unit or at a hyphen. */
const NUMBER_STOP_RE = new RegExp(
  `[(-]|(?<!\\.)\\.(?=\\d)| (?=(?:${UNIT_POSITION}|${UNIT_NAME})(?![\\p{L}\\p{N}]))`,
  'giu',
);

/** Where the number of a heading or paragraph, which takes no sub-unit, stops. */
const HYPHEN_RE = /-/g;

/** A word and the space after it. Sticky. */
const LEADING_WORD_RE = /([\p{L}.]+) /uy;

/** A recital number in the parentheses the preamble prints it in. Sticky. */
const WRAPPED_NUMBER_RE = /\((\d+)\)/y;

/** Run a sticky or global pattern from `at`. */
function execAt(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at;
  return pattern.exec(text);
}

/**
 * A provision's number in any form acts print it: "6", "21a", "21 bis", "8.o A", "IV",
 * "III-A", "A", or a language's word for the first article ("premier").
 */
const PROVISION_NUMBER_RE = new RegExp(
  `^(?:-?(?:\\d\\S*|${ROMAN}(?:[.-]?\\p{L}{1,2})?\\.?|\\p{L}{1,2}\\.?)(?: (?:\\p{L}{1,2}|${LATIN_SUFFIX}))?|${Object.values(
    HEADING_FORMS,
  )
    .flatMap(({ articleOne }) => articleOne ?? [])
    .join('|')})$`,
  'iu',
);

/** True when `text` numbers a provision, a kind word after it aside, or is a lone annex's kind word. */
function isProvisionNumber(text: string, kindOf: KindReader): boolean {
  const words = text.split(' ');
  if (words.length === 1 && kindOf(text) === 'annex') return true;
  if (words.length > 1 && kindOf(words.at(-1) ?? '')) words.pop();
  return PROVISION_NUMBER_RE.test(words.join(' '));
}

/** One provision a selector names: its number, and the sub-units written after it. */
interface ProvisionReference {
  /** Last label of an open plural list ("points 4, 5"), which a bare label can continue. */
  list?: string | undefined;
  /** The kind word before the number was written out ("Article 6"). */
  named: boolean;
  number: string;
  /** The pinpoint below the number as written ("(1)(f)", " point 4"), or "". */
  units: string;
}

/** One item of a selector list: a provision, or two joined by a hyphen, "to", or a dash. */
interface Citation {
  from: ProvisionReference;
  to?: ProvisionReference;
}

/** True when two sub-unit labels count in the same series: digits, letters, or Roman numerals. */
function sameSeries(a: string, b: string): boolean {
  const digits = /^\d/;
  if (digits.test(a) || digits.test(b)) return digits.test(a) && digits.test(b);
  return a.length === b.length || [a, b].every((label) => romanToInt(label.toUpperCase()) !== null);
}

/**
 * Read sub-unit references from `start`: `(1)(f)`, `(1)-(3)`, `.1`, ` point (f)`,
 * ` first subparagraph`. `bare` reads one label first, as the next item of a plural
 * list writes it ("points 4 and 5(a)"). Each step consumes text and none is retried,
 * so a run of any length is read in one pass.
 */
function readUnits(
  text: string,
  start: number,
  bare = false,
): { end: number; list?: string | undefined } {
  let end = start;
  /** Consume a label, or a range of two in one series, and return the last one read. */
  const label = (at: number): RegExpExecArray | undefined => {
    const first = execAt(UNIT_LABEL_RE, text, at);
    if (!first) return undefined;
    end = UNIT_LABEL_RE.lastIndex;
    const next = text[end] === '-' ? execAt(UNIT_LABEL_RE, text, end + 1) : null;
    if (
      !next ||
      (first[1] === undefined) !== (next[1] === undefined) ||
      !sameSeries(first[1] ?? first[2] ?? '', next[1] ?? next[2] ?? '')
    )
      return first;
    end = UNIT_LABEL_RE.lastIndex;
    return next;
  };
  let list: string | undefined;
  if (bare) {
    list = label(start)?.[2];
    if (!list) return { end };
  }
  for (;;) {
    const at = text[end] === ' ' ? end + 1 : end;
    if (text[at] === '(') {
      if (label(at)) continue;
      break;
    }
    if (execAt(UNIT_DECIMAL_RE, text, end)) {
      end = UNIT_DECIMAL_RE.lastIndex;
      continue;
    }
    const name = execAt(UNIT_NAME_RE, text, end);
    if (!name) break;
    const after = UNIT_NAME_RE.lastIndex;
    const own = label(text[after] === ' ' ? after + 1 : after);
    if (!own && !name[1]) break;
    if (!own) end = after;
    list = /s\.?$/i.test(name[0]) ? own?.[2] : undefined;
  }
  return { end, list };
}

/** Kinds whose sub-units a citation can name; a ruling's headings and paragraphs have none. */
function takesPinpoints(kind: WordKind): boolean {
  return kind !== 'heading' && kind !== 'paragraph';
}

/** Kinds an act can number in Roman numerals. */
function takesRoman(kind: WordKind): boolean {
  return kind === 'chapter' || kind === 'annex';
}

/** Read the provision written at `start`, and where it ends, or undefined when none starts there. */
function readReference(
  text: string,
  start: number,
  kind: WordKind,
  kindOf: KindReader,
): (ProvisionReference & { end: number }) | undefined {
  let at = start;
  const word = execAt(LEADING_WORD_RE, text, start)?.[1];
  // "Annex point 4" names a lone annex by its kind word, which then stands for its number.
  if (
    word &&
    kindOf(word) === kind &&
    !(takesPinpoints(kind) && execAt(UNIT_NAME_RE, text, start + word.length))
  )
    at += word.length + 1;
  const named = at > start;
  const wrapped = kind === 'recital' ? execAt(WRAPPED_NUMBER_RE, text, at) : null;
  const stop = wrapped
    ? WRAPPED_NUMBER_RE.lastIndex
    : (execAt(takesPinpoints(kind) ? NUMBER_STOP_RE : HYPHEN_RE, text, at)?.index ?? text.length);
  const number = wrapped?.[1] ?? text.slice(at, stop).trimEnd();
  if (!number) return undefined;
  const { end, list } = takesPinpoints(kind) ? readUnits(text, stop) : { end: stop };
  if (end > stop && !isProvisionNumber(number, kindOf)) return undefined;
  return { named, number, units: text.slice(stop, end), end, list };
}

/** Read one item of a list. An item in no known form is one number, looked up as written. */
function readCitation(text: string, kind: WordKind, kindOf: KindReader): Citation {
  const from = readReference(text, 0, kind, kindOf);
  if (from?.end === text.length) return { from };
  if (from && text[from.end] === '-') {
    const start = from.end + 1;
    const to = readReference(text, start, kind, kindOf);
    if (to?.end === text.length) return { from, to };
    // A conflicting kind can have its own pinpoint grammar ("5 to Annex 7(2)").
    // Keep the endpoint visible to the field check even when this grammar fails.
    const prefix = execAt(LEADING_WORD_RE, text, start)?.[1];
    const other = prefix && kindOf(prefix);
    if (other && other !== kind) {
      return { from, to: { named: true, number: text.slice(start), units: '' } };
    }
  }
  const word = execAt(LEADING_WORD_RE, text, 0)?.[1];
  const named = word !== undefined && kindOf(word) === kind;
  return {
    from: { named, number: named ? text.slice(word.length + 1) : text, units: '' },
  };
}

/**
 * The provisions a selector list of one kind names, split at commas and "and", with
 * "to" and the en dash read as a hyphen. An item that only names a sub-unit belongs
 * to the provision before it: "6(1), point (f)" and "6(1) and (2)" are Article 6. A
 * bare label does too while a plural list is open ("points 4 and 5", which "and"
 * closes), or when it is a digit below a provision numbered otherwise ("III, point 4
 * and 5"); any other bare number is a provision of its own ("6(1) and 7").
 */
function readCitations(raw: string, kind: WordKind, kindOf: KindReader): Citation[] {
  const parts = raw
    .trim()
    .replace(/\s{2,}|[^\S ]/g, ' ')
    .replace(/ to | ?[–-] ?/gi, '-')
    .split(/(,| and )/i);
  const citations: Citation[] = [];
  let open: ProvisionReference | undefined;
  let and = false;
  for (let i = 0; i < parts.length; i += 2) {
    if (i > 0 && parts[i - 1] !== ',') and = true;
    const text = parts[i]?.trim();
    if (!text) continue;
    const joined = and;
    and = false;
    if (open && takesPinpoints(kind)) {
      // "(48)" after "(47)(a)" is the next recital, never a paragraph of the one before.
      const recital = kind === 'recital' && execAt(WRAPPED_NUMBER_RE, text, 0);
      let run = recital ? undefined : readUnits(text, 0);
      let separator = joined ? ' and ' : text[0] === '(' ? ', ' : ' ';
      if (run?.end !== text.length && open.units) {
        run = readUnits(text, 0, true);
        const continues =
          (open.list && run.list && sameSeries(open.list, run.list)) ||
          (takesRoman(kind) && !/^\d/.test(open.number) && /^\d/.test(text));
        if (!continues) run = undefined;
        else if (joined) run.list = undefined;
        separator = joined ? ' and ' : ', ';
      }
      if (run?.end === text.length) {
        open.units += separator + text;
        open.list = run.list;
        continue;
      }
    }
    const citation = readCitation(text, kind, kindOf);
    citations.push(citation);
    const last = citation.to ?? citation.from;
    open = isProvisionNumber(last.number, kindOf) ? last : undefined;
  }
  return citations;
}

/** First word of a two-word number (`21`, `21.`, `8.o`, `8.º`, `III`, `1`). */
const MULTI_WORD_NUMBER_HEAD_RE = /^(?:\d+(?:\.[oº]?)?|[IVXLCDMΙΧ]+\.?)$/iu;

/** Second word of a two-word number (letter or insertion suffix: `bis`, `ter`, `a`, `A`, `α`, `а`). */
const MULTI_WORD_NUMBER_TAIL_RE = /^\p{L}+$/u;

/**
 * One item of a selector string: a one- or two-word number, with a kind word before
 * it, after it ("5. cikk"), or absent, or an annex word alone, which names the act's
 * lone unnumbered annex as `ANNEX`. Undefined for any other text.
 */
function readNumberedItem(
  text: string,
  kindOf: KindReader,
): { kind: WordKind | undefined; number: string } | undefined {
  const words = text.split(/\s+/);
  const first = kindOf(words[0] ?? '');
  if (words.length === 1) {
    if (!first) return { kind: undefined, number: text };
    return first === 'annex' ? { kind: first, number: 'ANNEX' } : undefined;
  }
  const last = kindOf(words.at(-1) ?? '');
  if (first && last) return undefined;
  if (first) words.shift();
  else if (last) words.pop();
  const [head = '', tail] = words;
  if (
    words.length > 2 ||
    (tail !== undefined &&
      !(MULTI_WORD_NUMBER_HEAD_RE.test(head) && MULTI_WORD_NUMBER_TAIL_RE.test(tail)))
  )
    return undefined;
  return { kind: first ?? last, number: words.join(' ') };
}

/** Read a string of {@link readCitations} items, or undefined when one is no provision number. */
function readCitationString(text: string): SectionSelectors | undefined {
  let kind: WordKind | undefined;
  for (const [word] of text.matchAll(/[^\s,]+/g)) {
    kind = kindOfWord(word);
    if (kind) break;
  }
  const field = kind && FIELD_OF_KIND[kind];
  if (!kind || !field) return undefined;
  const items: string[] = [];
  let pinpointed = false;
  for (const { from, to } of readCitations(text, kind, kindOfWord)) {
    const ends: string[] = [];
    for (const reference of to ? [from, to] : [from]) {
      const item = readNumberedItem(reference.number, kindOfWord);
      if (!item || (item.kind && item.kind !== kind)) return undefined;
      if (!isProvisionNumber(item.number, kindOfWord)) return undefined;
      ends.push(`${item.number}${reference.units}`);
    }
    // The kind word keeps "Annex III, point 4, Annex 5" from reading 5 as a point.
    items.push(`${pinpointed && from.named ? `${kind} ` : ''}${ends.join('-')}`);
    pinpointed = Boolean((to ?? from).units);
  }
  return items.length > 0 ? { [field]: items.join(',') } : undefined;
}

/**
 * A select sent as one string — "Article 4", "Article 6(1), point (f)", "Article 21,
 * 21 bis", "21 a artikla", "Artikel 1, 5", "5. cikk", "Annex II", "Anhang" — read as
 * the selectors naming the same sections, or undefined when it has no single reading
 * (#195, #270, #305). Every kind word must name the same field, and one item must
 * carry one. A comma-separated list of one- or two-word numbers that is no citation
 * ("Article 6/7") is read as written, for its numbers to be looked up and reported
 * missed. A string naming no kind, a section alone, two kinds, or trailing prose has
 * no reading.
 */
export function readSelectorString(text: string): SectionSelectors | undefined {
  const cited = readCitationString(text);
  if (cited) return cited;
  let kind: WordKind | undefined;
  const numbers: string[] = [];
  for (const token of text.split(',')) {
    const trimmed = token.trim().replace(/(\d)\s*[-–]\s*(\d)/g, '$1-$2');
    if (!trimmed) continue;
    const item = readNumberedItem(trimmed, headingWordKind);
    if (!item || (item.kind && kind && item.kind !== kind)) return undefined;
    kind ??= item.kind;
    numbers.push(item.number);
  }
  const field = kind && FIELD_OF_KIND[kind];
  return field ? { [field]: numbers.join(',') } : undefined;
}

/**
 * The sections not contained in another section of the list — the slices a
 * selection's text is built from. `sections` must be in document order.
 *
 * A section spans from its heading to the next heading of the same or broader
 * rank or the next boundary, whichever comes first, so any two spans are nested or
 * disjoint, never partially overlapping: every heading between a section's start
 * and its end is narrower, so its own span closes no later, and a boundary that
 * cuts one span cuts every span open across it at the same point (#153).
 * Containment is therefore the whole test, and one pass that tracks the furthest
 * end seen so far finds it (#88).
 */
export function outermostSections<T extends { chars: number; offset: number }>(
  sections: readonly T[],
): T[] {
  const outer: T[] = [];
  let coveredTo = -1;
  for (const section of sections) {
    const end = section.offset + section.chars;
    if (end <= coveredTo) continue;
    outer.push(section);
    coveredTo = end;
  }
  return outer;
}

/**
 * Lookups over a body's headings by kind and number, each table built on its first
 * use, so a selector list of any length costs one lookup per item.
 */
function indexHeadings(content: string, headings: readonly ActHeading[], vocabulary: Vocabulary) {
  const table = <K, V>(build: (kind: SectionKind) => Map<K, V[]>) => {
    const tables = new Map<SectionKind, Map<K, V[]>>();
    return (kind: SectionKind) => {
      let found = tables.get(kind);
      if (!found) {
        found = build(kind);
        tables.set(kind, found);
      }
      return found;
    };
  };
  const push = <K, V>(map: Map<K, V[]>, key: K, value: V) => {
    const list = map.get(key);
    if (list) list.push(value);
    else map.set(key, [value]);
  };
  const byNumber = table((kind) => {
    const map = new Map<string, number[]>();
    headings.forEach((h, i) => {
      if (h.kind === kind) push(map, kind === 'paragraph' ? h.number : unitKey(h.number), i);
    });
    return map;
  });
  const byPrintedNumber = table((kind) => {
    const map = new Map<string, number[]>();
    headings.forEach((h, i) => {
      if (h.kind !== kind || h.number === '') return;
      const forms = [foldNumber(h.number), printedHeadingNumber(content, h, vocabulary)];
      for (const form of new Set(forms)) push(map, form, i);
    });
    return map;
  });
  return {
    /** Positions of the headings a number names: by value, else by the form the body prints. */
    locate: (kind: SectionKind, number: string): readonly number[] => {
      if (kind === 'paragraph') return byNumber(kind).get(number) ?? [];
      const found = byNumber(kind).get(unitKey(number));
      if (found || !number) return found ?? [];
      return byPrintedNumber(kind).get(foldNumber(number)) ?? [];
    },
    /** True when a heading carries this very number, whatever value it has as a numeral. */
    isPrinted: (kind: SectionKind, number: string): boolean =>
      byPrintedNumber(kind).has(foldNumber(number)),
    /** The inserted provisions after each whole number, in document order. */
    insertedNumbers: table((kind) => {
      const map = new Map<number, { number: string; position: number }[]>();
      headings.forEach(({ kind: own, number }, position) => {
        const after = own === kind ? insertedAfter(number) : undefined;
        if (after !== undefined) push(map, after, { number, position });
      });
      return map;
    }),
  };
}

/**
 * Extract the requested sections from the content, in document order. For each
 * requested section, slices from its heading to the next same-or-broader heading,
 * or to the first of `boundaries` past the heading when that comes first (#153).
 * Reports which requests matched and which missed — a miss is never an error.
 * `language` is the language the body was served in, whose kind words a selector
 * may use alongside the English ones; every descriptor is reported in English.
 */
export function extractSections(
  content: string,
  headings: readonly ActHeading[],
  selectors: SectionSelectors,
  language: EurLexLanguage,
  boundaries: readonly number[] = [],
  rankedBoundaries: readonly RankedBoundary[] = [],
  paragraphs: readonly ActHeading[] = [],
): SelectionResult {
  const vocabulary = vocabularyFor(language);
  const requests: (
    | { kind: SectionKind; token: string; descriptor: string; pinpoint?: string }
    | { kind: 'misplaced'; descriptor: string }
  )[] = [];
  const fieldHints = new Set<string>();
  const invalidRanges: string[] = [];
  const pinpoints: string[] = [];
  let budget = MAX_SELECTION_RANGE;
  const seenParagraphs = new Set<string>();

  const allHeadings =
    paragraphs.length === 0
      ? headings
      : [...headings, ...paragraphs].sort(
          (a, b) => a.offset - b.offset || RANK[a.kind] - RANK[b.kind],
        );
  const { locate, isPrinted, insertedNumbers } = indexHeadings(content, allHeadings, vocabulary);

  /**
   * One end of a range: its whole number, its own number when it is an inserted
   * provision, and its position in the outline, where a missing inserted one would
   * stand between its neighbours. Undefined when the text numbers no such unit.
   */
  const rangeEnd = (kind: WordKind, text: string) => {
    const written = normalizeToken(text, kind, vocabulary);
    const arabic = /^\d/.test(written);
    // A lone C, D, L, or M is the letter of an inserted chapter or annex ("I-C"), never a number.
    if (!arabic && (!takesRoman(kind) || /^[CDLM]$/.test(written))) return;
    const at = locate(kind, written)[0];
    const number = (at === undefined ? undefined : allHeadings[at]?.number) ?? written;
    const whole = wholeNumber(number);
    if (whole !== undefined) return { arabic, value: whole, position: at };
    const value = insertedAfter(number);
    if (value === undefined) return;
    const before = insertedNumbers(kind)
      .get(value)
      ?.filter((other) => compareInserted(other.number, number) < 0)
      .at(-1)?.position;
    const previous = before ?? locate(kind, String(value))[0];
    return {
      arabic,
      value,
      inserted: number,
      position: at ?? (previous === undefined ? undefined : previous + 0.5),
    };
  };
  /**
   * The provisions between two ends, with the inserted ones the outline lists between
   * them, or undefined when the ends are not numbers of one system. Empty when the
   * range is inverted, starts at zero, or passes the expansion budget.
   */
  const expandRange = (kind: WordKind, first: string, last: string): string[] | undefined => {
    const start = rangeEnd(kind, first);
    const end = rangeEnd(kind, last);
    if (!start || !end || start.arabic !== end.arabic) return undefined;
    const width = end.value - start.value + 1;
    const from = start.position ?? Number.NEGATIVE_INFINITY;
    const to = end.position ?? Number.POSITIVE_INFINITY;
    if (!Number.isSafeInteger(end.value) || start.value < 1 || width < 1 || width > budget)
      return [];
    if (width === 1 && from > to) return [];
    const inserted = insertedNumbers(kind);
    const tokens: string[] = [];
    for (let n = start.value; n <= end.value && tokens.length <= budget; n++) {
      tokens.push((n === start.value && start.inserted) || String(n));
      if (n === end.value && !end.inserted) break;
      for (const { number, position } of inserted.get(n) ?? [])
        if (position > from && position < to) tokens.push(number);
    }
    if (end.inserted && end.inserted !== start.inserted) tokens.push(end.inserted);
    return tokens.length <= budget ? tokens : [];
  };

  // A field takes English kind words and those of the language served.
  const kindOf: KindReader = (word) => {
    // A lone annex keyword doubles as its number (#156).
    if (vocabulary.annexWord.test(word)) return 'annex';
    return ENGLISH_KIND_WORD_RE.test(word) || vocabulary.selectorWord.test(word)
      ? kindOfWord(word)
      : undefined;
  };
  const add = (kind: WordKind, raw: string | undefined, label: string) => {
    if (!raw) return;
    const emit = (token: string, pinpoint?: string) => {
      if (kind === 'paragraph') {
        if (seenParagraphs.has(token)) return;
        seenParagraphs.add(token);
      }
      requests.push({
        kind,
        token,
        descriptor: token ? `${label} ${token}` : label,
        ...(pinpoint ? { pinpoint } : {}),
      });
    };
    const written = ({ number, units }: ProvisionReference) => number + units;
    const pinpointOf = (reference: ProvisionReference) =>
      reference.units ? written(reference) : undefined;
    // readCitations has already attached sub-units ("Chapter III, Section 2").
    // Check the remaining number before normalization can strip a conflicting
    // prefix or suffix, including at either end of a range (#319).
    const conflictingKind = ({ number }: ProvisionReference) => {
      const space = number.indexOf(' ');
      if (space === -1 && /^\d/.test(number)) return;
      const first = kindOf(space === -1 ? number : number.slice(0, space));
      if (first && first !== kind) return first;
      if (space === -1) return;
      const last = kindOf(number.slice(number.lastIndexOf(' ') + 1));
      return last !== kind ? last : undefined;
    };
    for (const { from, to } of readCitations(raw, kind, kindOf)) {
      if (!to && kind === 'annex' && vocabulary.annexWord.test(from.number)) {
        emit('', pinpointOf(from));
        continue;
      }
      const whole = to ? `${written(from)}-${written(to)}` : written(from);
      const conflict = conflictingKind(from) ?? (to && conflictingKind(to));
      if (conflict) {
        const field = FIELD_OF_KIND[kind];
        const target = FIELD_OF_KIND[conflict];
        requests.push({ kind: 'misplaced', descriptor: `select.${field}: ${whole}` });
        fieldHints.add(
          target
            ? `Move ${target} from select.${field} to select.${target}.`
            : `A section cannot be selected on its own in select.${field}. Read its enclosing chapter or use the outline offset.`,
        );
        continue;
      }
      // A number the act prints as written comes before any reading of it as a range or pinpoint.
      const exact = normalizeToken(whole, kind, vocabulary);
      if (kind !== 'paragraph' && whole !== from.number && isPrinted(kind, exact)) {
        emit(exact);
        continue;
      }
      const range = to && expandRange(kind, from.number, to.number);
      if (range) {
        if (range.length === 0) {
          invalidRanges.push(whole);
          emit(whole);
          continue;
        }
        budget -= range.length;
        const last = range.length - 1;
        range.forEach((token, i) => {
          if (last === 0) emit(token, from.units || to.units ? whole : undefined);
          else if (i === 0) emit(token, pinpointOf(from));
          else emit(token, i === last ? pinpointOf(to) : undefined);
        });
        continue;
      }
      // What is no range is one hyphenated number ("21-A", "I-C").
      const provision = to ? { ...to, number: `${written(from)}-${to.number}` } : from;
      const token = normalizeToken(provision.number, kind, vocabulary);
      if (token) {
        emit(
          kind === 'paragraph' ? token.replace(/^0+(?=[1-9])/, '') : token,
          pinpointOf(provision),
        );
      }
    }
  };
  add('article', selectors.articles, 'Article');
  add('chapter', selectors.chapters, 'CHAPTER');
  add('recital', selectors.recitals, 'Recital');
  add('annex', selectors.annexes, 'ANNEX');
  add('heading', selectors.headings, 'Heading');
  add('paragraph', selectors.paragraphs, 'Paragraph');
  if (selectors.operative_part) {
    requests.push({
      kind: 'operative_part',
      token: '',
      descriptor: labelFor('operative_part', ''),
    });
  }

  const matched: { descriptor: string; offset: number; end: number }[] = [];
  const missed: string[] = [];
  const duplicateEntries: { firstOffset: number; entry: DuplicateSelectionMatch }[] = [];
  const seenDuplicates = new Set<string>();
  for (const req of requests) {
    if (req.kind === 'misplaced') {
      missed.push(req.descriptor);
      continue;
    }
    const matchIndices = locate(req.kind, req.token);
    const idx = matchIndices[0] ?? -1;
    const heading = idx === -1 ? undefined : allHeadings[idx];
    if (!heading) {
      missed.push(req.descriptor);
      continue;
    }
    if (req.pinpoint) pinpoints.push(`For "${req.pinpoint}", selected the whole ${heading.label}.`);
    if (matchIndices.length > 1) {
      const dupKey = `${req.kind}:${heading.offset}`;
      if (!seenDuplicates.has(dupKey)) {
        seenDuplicates.add(dupKey);
        duplicateEntries.push({
          firstOffset: heading.offset,
          entry: {
            label: heading.label,
            total: matchIndices.length,
            others: matchIndices.slice(1, 6).map((j) => {
              const other = allHeadings[j] as ActHeading;
              return {
                label: other.label,
                offset: other.offset,
                ...(other.title ? { title: other.title } : {}),
              };
            }),
          },
        });
      }
    }
    const start = heading.offset;
    const rank = heading.level ?? RANK[req.kind];
    let end = boundaries.find((at) => at > start) ?? content.length;
    for (const stop of rankedBoundaries) {
      if (stop.offset > start && stop.rank <= rank) {
        end = Math.min(end, stop.offset);
        break;
      }
    }
    for (let j = idx + 1; j < allHeadings.length; j++) {
      const next = allHeadings[j];
      if (next && (next.level ?? RANK[next.kind]) <= rank) {
        end = Math.min(end, next.offset);
        break;
      }
    }
    matched.push({ descriptor: heading.label, offset: start, end });
  }

  // Address every distinct located section in document order — a section
  // requested twice resolves to one heading offset, so it is addressed once.
  matched.sort((a, b) => a.offset - b.offset);
  const seen = new Set<number>();
  const sections: SelectedSection[] = [];
  for (const s of matched) {
    if (seen.has(s.offset)) continue;
    seen.add(s.offset);
    sections.push({ label: s.descriptor, offset: s.offset, chars: s.end - s.offset });
  }

  duplicateEntries.sort((a, b) => a.firstOffset - b.firstOffset);
  const duplicateMatches = duplicateEntries.map((d) => d.entry);

  // Slice only the outermost spans (#88): an article selected alongside the
  // chapter holding it is already inside the chapter's slice, so slicing it too
  // would emit its text twice and charge it twice against the body cap.
  return {
    text: outermostSections(sections)
      .map((s) => content.slice(s.offset, s.offset + s.chars).trim())
      .join('\n\n'),
    requested: requests.map((r) => r.descriptor),
    matched: matched.map((s) => s.descriptor),
    missed,
    sections,
    ...(duplicateMatches.length > 0 ? { duplicateMatches } : {}),
    ...(fieldHints.size > 0 ? { fieldHints: [...fieldHints] } : {}),
    ...(invalidRanges.length > 0 ? { invalidRanges } : {}),
    ...(pinpoints.length > 0 ? { pinpoints } : {}),
  };
}
