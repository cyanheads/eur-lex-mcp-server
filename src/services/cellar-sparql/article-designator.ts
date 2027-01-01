/**
 * @fileoverview The `article` input of eurlex_get_relations and the two ways CELLAR
 * designates an article on an edge: the provision a location axiom records
 * (`interpreted_by`), and the fragment a citation annotation records (`cites`). One
 * reading of numbers, letters, and Latin ordinals serves both.
 * @module services/cellar-sparql/article-designator
 */

/**
 * The `article` input as callers type it: an article number with at most one letter
 * (`17`, `6a`), optionally prefixed `Article`, `Art.`, or `Art`, in any case, or a
 * blank value. Nothing after the number is admitted — no paragraph (`17(1)`), range,
 * or Roman numeral — so a parsed value carries no SPARQL-significant character. No
 * quantifier can trade characters with its neighbour, so matching is linear. Case
 * classes are spelled out rather than flagged, because the JSON Schema pattern
 * clients validate against carries no flags.
 */
export const ARTICLE_INPUT_PATTERN =
  /^\s*(?:(?:[Aa][Rr][Tt][Ii][Cc][Ll][Ee]|[Aa][Rr][Tt]\.?)\s*)?\d{1,4}[A-Za-z]?\s*$|^\s*$/;

/** An article of the related act: its number without leading zeros, and its letter in lower case. */
export interface ArticleFilter {
  letter?: string;
  number: string;
}

/**
 * The article a value matching {@link ARTICLE_INPUT_PATTERN} names, or `undefined`
 * for a blank one.
 */
export function parseArticle(value: string): ArticleFilter | undefined {
  const core = value.trim().replace(/^(?:article|art\.?)\s*/i, '');
  if (!core) return;
  const letter = /[a-z]$/i.test(core) ? core.slice(-1).toLowerCase() : undefined;
  const number = (letter ? core.slice(0, -1) : core).replace(/^0+(?=\d)/, '');
  return letter ? { number, letter } : { number };
}

/** An article as the tool echoes it: `17`, `28c`. */
export function articleLabel(article: ArticleFilter): string {
  return `${article.number}${article.letter ?? ''}`;
}

/**
 * The Latin ordinals CELLAR's legacy codes write a lettered article with, following
 * the French numbering: Article 28a is `A28BIS`, 28c is `A28QUATER`. Index 0 is `a`.
 */
const LATIN_ORDINALS = [
  'BIS',
  'TER',
  'QUATER',
  'QUINQUIES',
  'SEXIES',
  'SEPTIES',
  'OCTIES',
  'NONIES',
  'DECIES',
  'UNDECIES',
  'DUODECIES',
  'TERDECIES',
  'QUATERDECIES',
  'QUINDECIES',
  'SEXDECIES',
  'SEPTDECIES',
  'OCTODECIES',
  'NOVODECIES',
  'VICIES',
];

/** The short ordinals authority-token designators carry (`AR 10BI`, `AR 28TR.2`, `AR 10QT`). */
const TOKEN_ORDINALS: Readonly<Record<string, string>> = { a: 'BI', b: 'TR', c: 'QT' };

/**
 * Letters that open a sub-article segment in a compact code (`P` paragraph, `L`
 * point letter or subparagraph, `T` indent, `SNT`), so `A17P1` is Article 17(1),
 * never Article 17p: a lettered article with one of these is matched by its
 * ordinal alone in the compact form.
 */
const COMPACT_SEGMENT_LETTERS = new Set(['l', 'p', 's', 't']);

const alternation = (options: readonly string[]) =>
  options.length ? `(${options.join('|')})` : '';

const latinOrdinal = (letter: string | undefined) =>
  letter ? LATIN_ORDINALS[letter.charCodeAt(0) - 97] : undefined;

/**
 * The REGEX a recorded provision matches when it lies in `article`, at any depth.
 * Two forms carry the article (2026-10-24, interprets axioms):
 *  - compact codes (80%): `A`, the number with optional zero padding, then the
 *    end or a segment — `A17`, `A17P1LC`, `A067SNT2` (Article 67) — and never a
 *    longer number or another article's suffix (`A170`, `A17BIS`, `A17TER`);
 *  - authority tokens (5%): `{AR|…} 17`, then the end, a space, or a dot —
 *    `AR 17.6 L2`, `AR 17 .6` — and never `AR 17a`.
 * A letter matches itself and its Latin ordinal (`28c`: `A28QUATER…`, `AR 28c`,
 * `AR 28QT`). The pattern is built from the parsed digits and letter alone.
 */
export function articleLocationPattern(article: ArticleFilter): string {
  const { number, letter } = article;
  const ordinal = latinOrdinal(letter);
  const compact = letter
    ? [
        ...(COMPACT_SEGMENT_LETTERS.has(letter) ? [] : [letter.toUpperCase()]),
        ...(ordinal ? [ordinal] : []),
      ]
    : [];
  const token = letter
    ? [
        letter,
        letter.toUpperCase(),
        ...(ordinal ? [ordinal] : []),
        ...(TOKEN_ORDINALS[letter] ? [TOKEN_ORDINALS[letter]] : []),
      ]
    : [];
  const branches = [
    ...(letter && compact.length === 0
      ? []
      : [`A0*${number}${alternation(compact)}(P|L|T[0-9]|SNT|$)`]),
    `\\{AR\\|[^}]*\\} 0*${number}${alternation(token)}([ .]|$)`,
  ];
  return `^(${branches.join('|')})`;
}

/**
 * What a citation annotation writes before an article: the part, title, chapter, or
 * section holding it (`CH7A25P2`). An annex, protocol, or other act before it
 * (`N1A11`, `PRO3A16`) names an article of that instead, and stays out.
 */
const CITED_ARTICLE_CONTAINER = '((PART|TIT|CH|S)[0-9]+(BIS)?)*';

/**
 * What a citation annotation writes after an article: the segments a provision takes,
 * then what its looser hands add — an indent as `TIR3`, an *alinéa* (`A21AL1`), a rule
 * the article sets out (`A01R22`), a number (`A859N6`), punctuation before a paragraph,
 * number, or range end (`A17.2`, `A217-P2`, `A16: N 2`, `A13-20`), or a space, unless
 * a Latin ordinal follows it (`A46 BISP3LD`).
 */
const CITED_ARTICLE_END =
  '(P|L|T(I[RT]E?)?[0-9]|SNT|AL[0-9]|[NR][0-9]|[.,:)*-]| (?![BDNOQSTUV][A-Z])|$)';

/** Ordinals citation annotations also write short or misspelt (`A93BI`, `A06QUARTERP1`). */
const CITED_ORDINALS: Readonly<Record<string, string>> = { a: 'BIS?', c: 'QUAR?TER' };

/**
 * The REGEX, for a case-insensitive match, a citation annotation's cited fragment
 * matches when it lies in `article`, at any depth. It reads the compact codes of
 * {@link articleLocationPattern} in the freer hand citations use: an optional space
 * after `A` (`A 82`) and the containers and endings above. A recital (`C82`), a
 * paragraph of a ruling or an annex (`N82`), and a longer number or another article's
 * suffix (`A820`, `A82BIS`) never match. Of the 18,506 article fragments CELLAR writes in
 * these freer forms, among 1.36 million, 185 match no article, most of them doubly
 * lettered (`A08BISTER`), and none matches two (2026-12-21); the articles after the
 * first of a range or list are not read on ordinary annotations. National references
 * explicitly give ranges as A15-A22 or A18-21. Match either endpoint, never an
 * interior number or a paragraph suffix such as the 7 in A05P2-7.
 *
 * `T` opens an indent only before a digit, which no ending here starts with, so `17t`
 * matches `A17T` beside an ordinal; `AL1` is an *alinéa*, not Article 17a's `L1`.
 */
export function citedArticlePattern(
  article: ArticleFilter,
  kind: 'annotation' | 'national' = 'annotation',
): string {
  const { number, letter } = article;
  const ordinal = letter ? (CITED_ORDINALS[letter] ?? latinOrdinal(letter)) : undefined;
  const suffixes = letter
    ? [
        ...(letter === 'a' ? ['A(?!L[0-9])'] : []),
        ...(letter !== 'a' && (letter === 't' || !COMPACT_SEGMENT_LETTERS.has(letter))
          ? [letter.toUpperCase()]
          : []),
        ...(ordinal ? [` ?${ordinal}`] : []),
      ]
    : [];
  const start =
    kind === 'national'
      ? ` *(-?${CITED_ARTICLE_CONTAINER}A|A[0-9]+ *- *A?)`
      : `${CITED_ARTICLE_CONTAINER}A`;
  return `^${start} ?0*${number}${alternation(suffixes)}${CITED_ARTICLE_END}`;
}
