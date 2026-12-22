/**
 * @fileoverview Tests for the #12 act-structure parser — parseActStructure (HTML /
 * markdown rendered-text path and Formex XML element path, each in the served
 * language's heading vocabulary) and extractSections
 * (offset slicing, Roman↔Arabic equivalence, misses, degradation). Fixtures mirror
 * the CELLAR layout confirmed live against GDPR (32016R0679): headings render on
 * their own line, recitals as parenthesized `(N)` in the preamble.
 * @module tests/services/act-structure.test
 */

import { describe, expect, it } from 'vitest';
import {
  type ActHeading,
  collapseRecitals,
  extractSections,
  outermostSections,
  parseActStructure,
  readActStructure,
  readDocumentStructure,
  readSelectorString,
  type SectionSelectors,
} from '@/services/eurlex-content/act-structure.js';
import {
  type ContentFormat,
  EURLEX_LANGUAGES,
  type EurLexLanguage,
} from '@/services/eurlex-content/eurlex-content-service.js';
import {
  AI_ACT_ANNEX_HTML,
  AI_ACT_FORMEX,
  DIRECTIVE_FORMEX,
  DIRECTIVE_OJ_HTML,
  DRONES_CONSOLIDATED_FORMEX,
  DRONES_CONSOLIDATED_HTML,
  GDPR_ARTICLE_99_DE,
  GDPR_ARTICLE_99_EN,
  GDPR_ARTICLE_99_ET,
  GDPR_ARTICLE_99_FI,
  GDPR_ARTICLE_99_LV,
  GDPR_CONSOLIDATED_HTML,
  WHISTLEBLOWER_CONSOLIDATED_HTML,
} from '../fixtures/eurlex-act-boundaries.js';
import { AI_ACT_HEADINGS, actHtml } from '../fixtures/eurlex-act-headings.js';
import {
  AMENDING_FORMEX,
  AMENDING_HTML,
  CRR2_EXCERPT_HTML,
} from '../fixtures/eurlex-amending-act.js';
import { FORMEX_DOC_2 } from '../fixtures/eurlex-formex-multipart.js';
import {
  LEGACY_ACT_HTML,
  LEGACY_FINNISH_ACT_HTML,
  LEGACY_TWO_CHAPTER_ACT_HTML,
} from '../fixtures/eurlex-legacy-act.js';
import { bestCpuMs, CPU_TIMED_TEST_TIMEOUT_MS, expectLinearScaling } from '../helpers/cpu-time.js';
import { htmlToMarkdown } from '../helpers/markdown.js';

/** A structured act: two preamble recitals, two chapters, three articles, one annex. */
const STRUCTURED_HTML = [
  '<html><body>',
  '<p class="oj-doc-ti">REGULATION (EU) 2016/679</p>',
  '<p class="oj-normal">(1)</p>',
  '<p class="oj-normal">The protection of natural persons is a fundamental right.</p>',
  '<p class="oj-normal">(2)</p>',
  '<p class="oj-normal">This Regulation respects fundamental rights and freedoms.</p>',
  '<p class="oj-ti-grseq">CHAPTER I</p>',
  '<p class="oj-ti-grseq">General provisions</p>',
  '<p class="oj-ti-art">Article 1</p>',
  '<p class="oj-sti-art">Subject-matter and objectives</p>',
  '<p class="oj-normal">This Regulation lays down rules relating to the protection of natural persons.</p>',
  '<p class="oj-ti-art">Article 2</p>',
  '<p class="oj-sti-art">Material scope</p>',
  '<p class="oj-normal">This Regulation applies to the processing of personal data.</p>',
  '<p class="oj-ti-grseq">CHAPTER II</p>',
  '<p class="oj-ti-grseq">Principles</p>',
  '<p class="oj-ti-art">Article 5</p>',
  '<p class="oj-sti-art">Principles relating to processing of personal data</p>',
  '<p class="oj-normal">Personal data shall be processed lawfully, fairly and transparently.</p>',
  '<p class="oj-ti-grseq">ANNEX I</p>',
  '<p class="oj-ti-grseq">Correlation table</p>',
  '<p class="oj-normal">Annex body content here.</p>',
  '</body></html>',
].join('\n');

/** The same act as rendered markdown (no DOM classes survive conversion). */
const STRUCTURED_MD = [
  '# REGULATION (EU) 2016/679',
  '',
  '(1)',
  '',
  'The protection of natural persons is a fundamental right.',
  '',
  '(2)',
  '',
  'This Regulation respects fundamental rights.',
  '',
  'CHAPTER I',
  '',
  'General provisions',
  '',
  'Article 1',
  '',
  'Subject-matter and objectives',
  '',
  'This Regulation lays down rules.',
  '',
  'Article 2',
  '',
  'Material scope',
  '',
  'This Regulation applies to processing.',
].join('\n');

/** A judgment — no chapter/article/annex structure at all. */
const UNSTRUCTURED_HTML = [
  '<html><body>',
  '<p>JUDGMENT OF THE COURT (Grand Chamber)</p>',
  '<p>In Case C-123/45,</p>',
  '<p>APPLICANT v RESPONDENT,</p>',
  '<p>gives the following Judgment.</p>',
  '<p>On those grounds, the Court hereby rules that the action is dismissed.</p>',
  '</body></html>',
].join('\n');

/**
 * Titles carrying character references — both single-encoded (ordinary markup an
 * act escapes) and double-encoded (`&amp;lt;`, meaning the literal characters
 * `&lt;`). Only the heading-classification path decodes these; the body text the
 * selectors slice is read from the original string.
 */
const ENTITY_HTML = [
  '<html><body>',
  '<p class="oj-ti-art">Article&nbsp;1</p>',
  '<p class="oj-sti-art">Markup &amp;lt;b&amp;gt; and &amp;#60; stay escaped</p>',
  '<p class="oj-normal">Body of Article 1.</p>',
  '<p class="oj-ti-art">Article 2</p>',
  '<p class="oj-sti-art">Rights &amp; freedoms, &lt;scope&gt;, &#8217;quoted&#8217;</p>',
  '<p class="oj-normal">Body of Article 2.</p>',
  '</body></html>',
].join('\n');

/** `(N)` markers both before AND after the enacting terms begin. */
const GATING_HTML = [
  '<html><body>',
  '<p>(1)</p>',
  '<p>First recital.</p>',
  '<p>(2)</p>',
  '<p>Second recital.</p>',
  '<p class="oj-ti-art">Article 1</p>',
  '<p>Definitions</p>',
  '<p>(1)</p>',
  '<p>This parenthesized point is a numbered sub-point inside the article, not a recital.</p>',
  '</body></html>',
].join('\n');

function countKinds(headings: readonly ActHeading[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const h of headings) counts[h.kind] = (counts[h.kind] ?? 0) + 1;
  return counts;
}

describe('parseActStructure', () => {
  describe('HTML / rendered-text path', () => {
    it('detects chapters, articles, annexes, and preamble recitals', () => {
      const headings = parseActStructure(STRUCTURED_HTML, 'html', 'EN');
      expect(countKinds(headings)).toEqual({ recital: 2, chapter: 2, article: 3, annex: 1 });
    });

    it('emits offsets in ascending document order, each landing on its heading text', () => {
      const headings = parseActStructure(STRUCTURED_HTML, 'html', 'EN');
      const offsets = headings.map((h) => h.offset);
      expect([...offsets].sort((a, b) => a - b)).toEqual(offsets);
      const article1 = headings.find((h) => h.kind === 'article' && h.number === '1');
      expect(article1).toBeDefined();
      expect(STRUCTURED_HTML.slice(article1!.offset)).toMatch(/^<p[^>]*>Article 1</);
    });

    it('captures the descriptive title from the line after the heading', () => {
      const headings = parseActStructure(STRUCTURED_HTML, 'html', 'EN');
      expect(headings.find((h) => h.kind === 'article' && h.number === '1')?.title).toBe(
        'Subject-matter and objectives',
      );
      expect(headings.find((h) => h.kind === 'chapter' && h.number === 'I')?.title).toBe(
        'General provisions',
      );
      expect(headings.find((h) => h.kind === 'annex' && h.number === 'I')?.title).toBe(
        'Correlation table',
      );
    });

    it('counts parenthesized markers before the enacting terms as recitals only', () => {
      const headings = parseActStructure(GATING_HTML, 'html', 'EN');
      // Two preamble recitals; the (1) after Article 1 is a sub-point, not a third recital.
      expect(countKinds(headings)).toEqual({ recital: 2, article: 1 });
    });

    it('returns an empty outline for an act with no detectable structure (case law)', () => {
      expect(parseActStructure(UNSTRUCTURED_HTML, 'html', 'EN')).toEqual([]);
    });
  });

  describe('markdown path', () => {
    it('detects structure from rendered markdown text without DOM classes', () => {
      const headings = parseActStructure(STRUCTURED_MD, 'markdown', 'EN');
      expect(countKinds(headings)).toEqual({ recital: 2, chapter: 1, article: 2 });
      expect(headings.find((h) => h.kind === 'article' && h.number === '1')?.title).toBe(
        'Subject-matter and objectives',
      );
    });
  });

  describe('character references in heading text (#79)', () => {
    /** Title of the article numbered `n` in ENTITY_HTML. */
    const titleOf = (n: string, content = ENTITY_HTML, format: 'html' | 'xml' = 'html') =>
      parseActStructure(content, format, 'EN').find((h) => h.kind === 'article' && h.number === n)
        ?.title;

    it('decodes each reference exactly once, leaving a double-encoded one escaped', () => {
      // `&amp;lt;b&amp;gt;` is the act writing the literal characters `&lt;b&gt;`.
      // Decoding `&amp;` first and `&lt;` after collapses it to real markup.
      expect(titleOf('1')).toBe('Markup &lt;b&gt; and &#60; stay escaped');
    });

    it('still decodes ordinary single-encoded references', () => {
      expect(titleOf('2')).toBe('Rights & freedoms, <scope>, ’quoted’');
    });

    it('decodes a hexadecimal character reference', () => {
      const html = [
        '<p class="oj-ti-art">Article 3</p>',
        '<p class="oj-sti-art">Angle &#x3C;bracket&#x3E; and &#X41;</p>',
      ].join('\n');
      expect(titleOf('3', html)).toBe('Angle <bracket> and A');
    });

    it('leaves an out-of-range numeric reference verbatim instead of throwing', () => {
      const html = [
        '<p class="oj-ti-art">Article 4</p>',
        '<p class="oj-sti-art">Overflow &#99999999; and &#xFFFFFFFF; survive</p>',
      ].join('\n');
      expect(() => parseActStructure(html, 'html', 'EN')).not.toThrow();
      expect(titleOf('4', html)).toBe('Overflow &#99999999; and &#xFFFFFFFF; survive');
    });

    it('decodes a non-breaking space inside the heading itself so the pattern still matches', () => {
      expect(parseActStructure(ENTITY_HTML, 'html', 'EN').map((h) => h.label)).toEqual([
        'Article 1',
        'Article 2',
      ]);
    });

    it('applies the same single decoding on the Formex subtitle path', () => {
      const formex =
        '<ARTICLE><TI.ART>Article 1</TI.ART><STI.ART>Scope of &amp;lt;TAG&amp;gt;</STI.ART></ARTICLE>';
      expect(titleOf('1', formex, 'xml')).toBe('Scope of &lt;TAG&gt;');
    });

    it('leaves a reference named after an Object prototype member verbatim', () => {
      // `&constructor;` matches the named-reference pattern, so a lookup that
      // walks the prototype chain answers with Object itself and stringifies it
      // into the title. Only the four mapped names may ever resolve.
      const html = [
        '<p class="oj-ti-art">Article 5</p>',
        '<p class="oj-sti-art">Escape &constructor; and &valueof; unchanged</p>',
      ].join('\n');
      expect(titleOf('5', html)).toBe('Escape &constructor; and &valueof; unchanged');
    });
  });

  describe('Formex quotation marks (#99)', () => {
    /** Formex article with the given subtitle markup. */
    const article = (label: string, subtitle: string) =>
      `<ARTICLE><TI.ART>${label}</TI.ART><STI.ART>${subtitle}</STI.ART><ALINEA>Body.</ALINEA></ARTICLE>`;
    /** Subtitle of the first article in a Formex fragment. */
    const subtitle = (formex: string) =>
      parseActStructure(formex, 'xml', 'EN').find((h) => h.kind === 'article')?.title;
    const quote = (name: 'START' | 'END', code: string, id: string) =>
      `<QUOT.${name} CODE="${code}" ID="${id}" REF.${name === 'START' ? 'END' : 'START'}="${id}"/>`;

    it.each([
      [
        'English',
        'Article 17',
        `Right to erasure (${quote('START', '2018', 'QS0048')}right to be forgotten${quote('END', '2019', 'QE0048')})`,
        'Right to erasure (‘right to be forgotten’)',
      ],
      [
        'French',
        'Article 17',
        `Droit à l'effacement (${quote('START', '00AB', 'QS0046')}droit à l'oubli${quote('END', '00BB', 'QE0046')})`,
        "Droit à l'effacement («droit à l'oubli»)",
      ],
      [
        'German',
        'Artikel 17',
        `Recht auf Löschung (${quote('START', '201E', 'QS0055')}Recht auf Vergessenwerden${quote('END', '201C', 'QE0055')})`,
        'Recht auf Löschung („Recht auf Vergessenwerden“)',
      ],
    ])(
      'renders GDPR Article 17’s %s marks as the HTML title does',
      (_lang, label, markup, title) => {
        // The markup CELLAR serves for 32016R0679 in each language.
        expect(subtitle(article(label, markup))).toBe(title);
      },
    );

    it('renders the paired element form, inside a <P>', () => {
      // 32018R1725 Article 19 writes each mark as an empty start/end tag pair.
      const markup =
        '<P>Right to erasure (<QUOT.START CODE="2018" ID="QS0044" REF.END="QE0044"></QUOT.START>right to be forgotten<QUOT.END CODE="2019" ID="QE0044" REF.START="QS0044"></QUOT.END>)</P>';
      expect(subtitle(article('Article 19', markup))).toBe(
        'Right to erasure (‘right to be forgotten’)',
      );
    });

    it('adds no padding around a mark', () => {
      expect(
        subtitle(article('Article 1', '(<QUOT.START CODE="2018"/>x<QUOT.END CODE="2019"/>)')),
      ).toBe('(‘x’)');
    });

    it('renders marks in a chapter subtitle, and numbers an article through them', () => {
      const formex = [
        '<DIVISION><TITLE><TI><P>CHAPTER I</P></TI><STI><P>The <QUOT.START CODE="201C"/>general<QUOT.END CODE="201D"/> part</P></STI></TITLE>',
        '<ARTICLE><TI.ART>Article <QUOT.START CODE="2018"/>2<QUOT.END CODE="2019"/></TI.ART></ARTICLE></DIVISION>',
      ].join('');
      const headings = parseActStructure(formex, 'xml', 'EN');
      expect(headings.find((h) => h.kind === 'chapter')?.title).toBe('The “general” part');
      expect(headings.find((h) => h.kind === 'article')?.label).toBe('Article 2');
    });

    it.each([
      ['missing', '<QUOT.START/>x<QUOT.END ID="QE1"></QUOT.END>'],
      ['non-hex', '<QUOT.START CODE="ZZ18"/>x<QUOT.END CODE="20 19"></QUOT.END>'],
      ['out-of-range', '<QUOT.START CODE="110000"/>x<QUOT.END CODE="FFFFFFF"></QUOT.END>'],
      ['surrogate or control', '<QUOT.START CODE="D800"/>x<QUOT.END CODE="0007"></QUOT.END>'],
    ])('renders a %s CODE as before and keeps detecting structure', (_label, marks) => {
      const formex = [
        article('Article 1', `Scope (${marks})`),
        article('Article 2', 'Definitions'),
      ].join('');
      const headings = parseActStructure(formex, 'xml', 'EN');
      expect(headings.map((h) => [h.label, h.title])).toEqual([
        ['Article 1', 'Scope ( x )'],
        ['Article 2', 'Definitions'],
      ]);
    });

    it('decodes a mark once, so the character it names never starts a reference', () => {
      // CODE 0026 names "&": followed by "lt;" it must stay the four characters "&lt;".
      expect(subtitle(article('Article 1', 'A <QUOT.START CODE="0026"/>lt; B'))).toBe('A &lt; B');
    });
  });

  describe('Formex XML path', () => {
    it('detects articles and recitals from Formex elements, with the STI.ART subtitle', () => {
      const headings = parseActStructure(FORMEX_DOC_2, 'xml', 'EN');
      const kinds = countKinds(headings);
      expect(kinds.article).toBeGreaterThanOrEqual(1);
      expect(kinds.recital).toBeGreaterThanOrEqual(1);
      const article1 = headings.find((h) => h.kind === 'article' && h.number === '1');
      expect(article1?.title).toBe('Subject-matter and objectives');
      // Recitals precede the article.
      const recital = headings.find((h) => h.kind === 'recital');
      expect(recital!.offset).toBeLessThan(article1!.offset);
    });

    it('detects a Formex chapter from its <TITLE><TI><P>CHAPTER…</P>', () => {
      const headings = parseActStructure(FORMEX_DOC_2, 'xml', 'EN');
      const chapter = headings.find((h) => h.kind === 'chapter');
      expect(chapter?.number).toBe('I');
      expect(chapter?.title).toBe('General provisions');
    });
  });

  describe('Formex headings wrapped in inline formatting (#90)', () => {
    /**
     * The markup GDPR (32016R0679) carries live: every chapter keyword sits inside
     * `<HT TYPE="ITALIC">`, every section keyword inside `<HT TYPE="EXPANDED">` in
     * title case, and each subtitle inside two nested `<HT>` elements.
     */
    const WRAPPED_FORMEX = [
      '<ACT><TITLE><TI><P><HT TYPE="UC">Regulation</HT> (EU) 2016/679</P></TI></TITLE>',
      '<PREAMBLE><GR.CONSID><CONSID><NP><NO.P>(1)</NO.P><TXT>Recital.</TXT></NP></CONSID></GR.CONSID></PREAMBLE>',
      '<ENACTING.TERMS>',
      '<DIVISION><TITLE><TI><P><HT TYPE="ITALIC">CHAPTER I</HT></P></TI><STI><P><HT TYPE="BOLD"><HT TYPE="ITALIC">General provisions</HT></HT></P></STI></TITLE>',
      '<ARTICLE IDENTIFIER="001"><TI.ART>Article 1</TI.ART><STI.ART>Subject-matter</STI.ART><ALINEA>One.</ALINEA></ARTICLE>',
      '</DIVISION>',
      '<DIVISION><TITLE><TI><P><HT TYPE="ITALIC">CHAPTER III</HT></P></TI><STI><P><HT TYPE="BOLD"><HT TYPE="ITALIC">Rights of the data subject</HT></HT></P></STI></TITLE>',
      '<DIVISION><TITLE><TI><P><HT TYPE="EXPANDED">Section 1</HT></P></TI><STI><P><HT TYPE="BOLD"><HT TYPE="EXPANDED">Transparency and modalities</HT></HT></P></STI></TITLE>',
      '<ARTICLE IDENTIFIER="012"><TI.ART>Article 12</TI.ART><STI.ART>Transparent information</STI.ART><ALINEA>Twelve.</ALINEA></ARTICLE>',
      '</DIVISION>',
      '<DIVISION><TITLE><TI><P><HT TYPE="BOLD"><HT TYPE="EXPANDED">Section 2</HT></HT></P></TI><STI><P>Information and access</P></STI></TITLE>',
      '<ARTICLE IDENTIFIER="013"><TI.ART>Article 13</TI.ART><ALINEA>Thirteen.</ALINEA></ARTICLE>',
      '</DIVISION></DIVISION>',
      '</ENACTING.TERMS></ACT>',
    ].join('');

    it('detects an <HT>-wrapped chapter and strips nested <HT> from its <STI> title', () => {
      const headings = parseActStructure(WRAPPED_FORMEX, 'xml', 'EN');
      const chapters = headings.filter((h) => h.kind === 'chapter');
      expect(chapters.map((h) => [h.label, h.title])).toEqual([
        ['CHAPTER I', 'General provisions'],
        ['CHAPTER III', 'Rights of the data subject'],
      ]);
      // Each offset lands on the heading's own <TI>.
      for (const h of chapters) expect(WRAPPED_FORMEX.slice(h.offset)).toMatch(/^<TI><P><HT/);
    });

    it('detects title-case sections under one or two nested <HT> wrappers', () => {
      const sections = parseActStructure(WRAPPED_FORMEX, 'xml', 'EN').filter(
        (h) => h.kind === 'section',
      );
      expect(sections.map((h) => [h.label, h.title])).toEqual([
        ['Section 1', 'Transparency and modalities'],
        ['Section 2', 'Information and access'],
      ]);
    });

    it('orders the wrapped headings with the articles and recitals, and skips the act title', () => {
      expect(parseActStructure(WRAPPED_FORMEX, 'xml', 'EN').map((h) => h.label)).toEqual([
        'Recital 1',
        'CHAPTER I',
        'Article 1',
        'CHAPTER III',
        'Section 1',
        'Article 12',
        'Section 2',
        'Article 13',
      ]);
    });

    it('selects an <HT>-wrapped chapter by number in the XML body', () => {
      const headings = parseActStructure(WRAPPED_FORMEX, 'xml', 'EN');
      const result = extractSections(WRAPPED_FORMEX, headings, { chapters: 'III' }, 'EN');
      expect(result.matched).toEqual(['CHAPTER III']);
      expect(result.missed).toEqual([]);
      expect(result.text).toContain('Article 12');
      expect(result.text).toContain('Article 13');
      expect(result.text).not.toContain('Article 1<');
    });

    it('skips a keyword run into a longer word, and a wrapper that is not <HT>', () => {
      const formex =
        '<TI><P><HT TYPE="BOLD">CHAPTERS I to III</HT></P></TI><TI><P><HTML>CHAPTER I</HTML></P></TI>';
      expect(parseActStructure(formex, 'xml', 'EN')).toEqual([]);
    });
  });

  /** Build a string of exactly `n` characters by repeating `unit`. */
  const fill = (unit: string, n: number) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);

  /**
   * A 120k-character parse must take under 20 ms of CPU time on its best of five
   * rounds. The linear scan takes 2 ms or less there; the lazy regexes it replaced
   * took 60–380 ms on these shapes, re-reading the rest of the document once per
   * unclosed opener. CPU time leaves out the time the thread waits for a core, so
   * the bound holds however loaded the machine is.
   */
  const expectLinearParse = async (build: (n: number) => string) => {
    const text = build(120_000);
    expect(await bestCpuMs(() => parseActStructure(text, 'xml', 'EN'))).toBeLessThan(20);
  };

  describe('Formex heading scan stays linear on adversarial input (#90)', () => {
    const ADVERSARIAL: Record<string, (n: number) => string> = {
      'repeated <HT openers with no closer': (n) => `<TI><P>${fill('<HT', n - 7)}`,
      'repeated <TI><P><HT openers': (n) => fill('<TI><P><HT TYPE="X"', n),
      'nested <HT><HT>… before the keyword': (n) => `<TI><P>${fill('<HT>', n - 16)}CHAPTER I`,
      'an unclosed <TI><P> heading, repeated': (n) => fill('<TI><P>CHAPTER I ', n),
      'an unclosed <TI><P><HT> heading, repeated': (n) => fill('<TI><P><HT>CHAPTER I ', n),
      'an unclosed <STI> subtitle, repeated': (n) => fill('<TI><P>CHAPTER I</P></TI><STI><P>xx', n),
    };

    it.each(Object.entries(ADVERSARIAL))(
      '%s',
      (_label, build) => expectLinearParse(build),
      CPU_TIMED_TEST_TIMEOUT_MS,
    );
  });

  describe('Formex article headings (#94)', () => {
    /**
     * Article markup in every shape the scan must keep reading the same way:
     * whitespace before `<STI.ART>`, an empty subtitle, `<HT>`-wrapped label and
     * subtitle, no subtitle, an unnumbered heading, an opener nested inside a
     * heading, an opener inside a subtitle, an unclosed subtitle, and a trailing
     * opener with no closer.
     */
    const ARTICLE_EDGE_FORMEX = [
      '<ARTICLE><TI.ART>Article 1</TI.ART> \n <STI.ART>Spaced subtitle</STI.ART></ARTICLE>',
      '<ARTICLE><TI.ART>Article 2</TI.ART><STI.ART></STI.ART></ARTICLE>',
      '<ARTICLE><TI.ART><HT TYPE="BOLD">Article</HT> 3a</TI.ART><STI.ART><HT TYPE="ITALIC">Wrapped</HT> title</STI.ART></ARTICLE>',
      '<ARTICLE><TI.ART>Article 4</TI.ART><ALINEA>No subtitle.</ALINEA></ARTICLE>',
      '<ARTICLE><TI.ART>Final provision</TI.ART><STI.ART>Unnumbered</STI.ART></ARTICLE>',
      '<ARTICLE><TI.ART>Article 6 <TI.ART>inner</TI.ART><STI.ART>Six</STI.ART></ARTICLE>',
      '<ARTICLE><TI.ART>Article 7</TI.ART><STI.ART>Cites <TI.ART>Article 8</TI.ART> inline</STI.ART></ARTICLE>',
      '<ARTICLE><TI.ART>Article 9</TI.ART><STI.ART>Unclosed subtitle</ARTICLE>',
      '<ARTICLE><TI.ART>Article 10</TI.ART></ARTICLE><TI.ART>Article 11 unterminated',
    ].join('');

    const articles = (content: string) =>
      parseActStructure(content, 'xml', 'EN').filter((h) => h.kind === 'article');

    it('reads number, label, offset, and subtitle from each article shape', () => {
      expect(articles(ARTICLE_EDGE_FORMEX)).toEqual([
        { kind: 'article', number: '1', label: 'Article 1', offset: 9, title: 'Spaced subtitle' },
        { kind: 'article', number: '2', label: 'Article 2', offset: 91 },
        { kind: 'article', number: '3A', label: 'Article 3A', offset: 155, title: 'Wrapped title' },
        { kind: 'article', number: '4', label: 'Article 4', offset: 277 },
        { kind: 'article', number: '', label: 'Final provision', offset: 351, title: 'Unnumbered' },
        { kind: 'article', number: '6', label: 'Article 6', offset: 431, title: 'Six' },
        {
          kind: 'article',
          number: '7',
          label: 'Article 7',
          offset: 512,
          title: 'Cites Article 8 inline',
        },
        { kind: 'article', number: '9', label: 'Article 9', offset: 615 },
        { kind: 'article', number: '10', label: 'Article 10', offset: 686 },
      ]);
    });

    it('reads the article of a live GDPR Formex document', () => {
      expect(articles(FORMEX_DOC_2)).toEqual([
        {
          kind: 'article',
          number: '1',
          label: 'Article 1',
          offset: 1313,
          title: 'Subject-matter and objectives',
        },
      ]);
    });

    const ADVERSARIAL_ARTICLES: Record<string, (n: number) => string> = {
      'repeated <TI.ART> openers with no closer': (n) => fill('<TI.ART>Article 1 ', n),
      'nested <TI.ART> openers with no closer': (n) => fill('<TI.ART>', n),
      'interleaved unclosed <TI.ART> and <STI.ART> openers': (n) =>
        fill('<TI.ART>Article 1<STI.ART>Title ', n),
      'a closed heading before an unclosed <STI.ART>, repeated': (n) =>
        fill('<TI.ART>Article 1</TI.ART><STI.ART>xx', n),
      'an unclosed <STI.ART> nesting the next <TI.ART>, repeated': (n) =>
        fill('<TI.ART>Article 1</TI.ART><STI.ART><TI.ART>', n),
      'unclosed <QUOT.START> openers inside a closed heading (#99)': (n) =>
        `<TI.ART>${fill('<QUOT.START CODE="2018" ', n - 17)}</TI.ART>`,
      'paired <QUOT.START> openers missing their closer (#99)': (n) =>
        `<TI.ART>${fill('<QUOT.START CODE="2018">', n - 17)}</TI.ART>`,
    };

    it.each(Object.entries(ADVERSARIAL_ARTICLES))(
      'stays linear on %s',
      (_label, build) => expectLinearParse(build),
      CPU_TIMED_TEST_TIMEOUT_MS,
    );
  });
});

describe('extractSections', () => {
  const html = STRUCTURED_HTML;
  const headings = parseActStructure(STRUCTURED_HTML, 'html', 'EN');

  it('slices a single article from its heading to the next same-or-broader heading', () => {
    const result = extractSections(html, headings, { articles: '1' }, 'EN');
    expect(result.requested).toEqual(['Article 1']);
    expect(result.matched).toEqual(['Article 1']);
    expect(result.missed).toEqual([]);
    expect(result.text).toContain('Article 1');
    expect(result.text).toContain('Subject-matter and objectives');
    // Article 1 ends at Article 2 (same rank), so its neighbor is not included.
    expect(result.text).not.toContain('Material scope');
  });

  it('returns multiple selected sections in document order regardless of request order', () => {
    const result = extractSections(html, headings, { articles: '5', chapters: 'I' }, 'EN');
    // CHAPTER I precedes Article 5 in the document.
    expect(result.matched).toEqual(['CHAPTER I', 'Article 5']);
  });

  it('treats Roman and Arabic chapter numbers as equivalent', () => {
    const result = extractSections(html, headings, { chapters: '2' }, 'EN');
    expect(result.matched).toEqual(['CHAPTER II']);
    expect(result.text).toContain('Principles');
  });

  it('a chapter slice spans its nested articles up to the next chapter', () => {
    const result = extractSections(html, headings, { chapters: 'I' }, 'EN');
    // CHAPTER I holds Articles 1 and 2, ending at CHAPTER II.
    expect(result.text).toContain('Article 1');
    expect(result.text).toContain('Article 2');
    expect(result.text).not.toContain('Article 5');
    expect(result.text).not.toContain('CHAPTER II');
  });

  it('reports a miss without returning any text', () => {
    const result = extractSections(html, headings, { articles: '99' }, 'EN');
    expect(result.matched).toEqual([]);
    expect(result.missed).toEqual(['Article 99']);
    expect(result.text).toBe('');
  });

  it('reports every request as missed with empty text when no structure was detected', () => {
    const emptyHeadings = parseActStructure(UNSTRUCTURED_HTML, 'html', 'EN');
    const result = extractSections(
      UNSTRUCTURED_HTML,
      emptyHeadings,
      { articles: '1', chapters: 'I' },
      'EN',
    );
    expect(result.matched).toEqual([]);
    expect(result.missed).toEqual(['Article 1', 'CHAPTER I']);
    expect(result.text).toBe('');
  });

  it('deduplicates a section requested twice — text appears once', () => {
    const result = extractSections(html, headings, { articles: '1,1' }, 'EN');
    expect(result.requested).toEqual(['Article 1', 'Article 1']);
    expect(result.matched).toEqual(['Article 1', 'Article 1']);
    const occurrences = result.text.split('Subject-matter and objectives').length - 1;
    expect(occurrences).toBe(1);
    // One address per slice that fed the text, not per request (#80).
    expect(result.sections).toHaveLength(1);
  });

  it('addresses each sliced section by its own source span (#80)', () => {
    const result = extractSections(html, headings, { articles: '5', chapters: 'I' }, 'EN');

    expect(result.sections.map((s) => s.label)).toEqual(['CHAPTER I', 'Article 5']);

    // Each address re-cuts its own slice out of the source string, which is what
    // lets a caller re-read one section through the paging floor.
    const spans = result.sections.map((s) => html.slice(s.offset, s.offset + s.chars));
    expect(spans[0]).toContain('CHAPTER I');
    expect(spans[0]).toContain('Article 2'); // nested inside the chapter
    expect(spans[0]).not.toContain('Article 5');
    expect(spans[1]).toContain('Article 5');
    expect(result.text).toBe(spans.map((s) => s.trim()).join('\n\n'));

    // Disjoint and ascending — the chapter ends before the article's own slice.
    const [chapter, article] = result.sections;
    expect(chapter!.offset + chapter!.chars).toBeLessThanOrEqual(article!.offset);
  });

  it('tolerates selector tokens that carry the kind word (e.g. "Article 1")', () => {
    const result = extractSections(html, headings, { articles: 'Article 1' }, 'EN');
    expect(result.matched).toEqual(['Article 1']);
  });

  it('slices the original body, so character references reach the caller undecoded (#79)', () => {
    // Decoding happens only on the classification path; the returned text is a
    // slice of the source string, so the act's own escaping survives verbatim.
    const entityHeadings = parseActStructure(ENTITY_HTML, 'html', 'EN');
    const result = extractSections(ENTITY_HTML, entityHeadings, { articles: '1' }, 'EN');
    expect(result.text).toContain('&amp;lt;b&amp;gt;');
    expect(result.text).not.toContain('<b>');
  });
});

describe('extractSections — nested and overlapping selections (#88)', () => {
  /**
   * Three chapters, the second split into two sections, and an annex. Every body
   * line is unique, so counting one shows whether a source character was emitted
   * more than once. CHAPTER III's last article ends where the chapter does.
   */
  const NESTED_HTML = [
    '<p>(1)</p>',
    '<p>Recital one.</p>',
    '<p class="oj-ti-section-1">CHAPTER I</p>',
    '<p>General provisions</p>',
    '<p class="oj-ti-art">Article 1</p>',
    '<p>Subject-matter</p>',
    '<p>Body one.</p>',
    '<p class="oj-ti-art">Article 2</p>',
    '<p>Scope</p>',
    '<p>Body two.</p>',
    '<p class="oj-ti-section-1">CHAPTER II</p>',
    '<p>Rights</p>',
    '<p class="oj-ti-section-1">Section 1</p>',
    '<p>Transparency</p>',
    '<p class="oj-ti-art">Article 3</p>',
    '<p>Information</p>',
    '<p>Body three.</p>',
    '<p class="oj-ti-art">Article 4</p>',
    '<p>Access</p>',
    '<p>Body four.</p>',
    '<p class="oj-ti-section-1">Section 2</p>',
    '<p>Rectification</p>',
    '<p class="oj-ti-art">Article 5</p>',
    '<p>Erasure</p>',
    '<p>Body five.</p>',
    '<p class="oj-ti-section-1">CHAPTER III</p>',
    '<p>Final provisions</p>',
    '<p class="oj-ti-art">Article 6</p>',
    '<p>Entry into force</p>',
    '<p>Body six.</p>',
    '<p class="oj-ti-section-1">ANNEX I</p>',
    '<p>Correlation table</p>',
    '<p>Annex body.</p>',
  ].join('\n');
  const headings = parseActStructure(NESTED_HTML, 'html', 'EN');
  const select = (selectors: Parameters<typeof extractSections>[2]) =>
    extractSections(NESTED_HTML, headings, selectors, 'EN');
  const BODIES = ['Body one.', 'Body two.', 'Body three.', 'Body four.', 'Body five.', 'Body six.'];
  /** Every body line appears at most once — no source character is emitted twice. */
  const expectEachBodyAtMostOnce = (text: string) => {
    for (const body of BODIES) expect(text.split(body).length - 1).toBeLessThanOrEqual(1);
  };

  it('carries an article inside its selected chapter once, with the chapter slice unchanged', () => {
    const result = select({ chapters: 'I', articles: '1' });

    expect(result.text).toBe(select({ chapters: 'I' }).text);
    expectEachBodyAtMostOnce(result.text);
    expect(result.matched).toEqual(['CHAPTER I', 'Article 1']);
    // The nested article keeps its own address, and that address still re-cuts it.
    expect(result.sections.map((s) => s.label)).toEqual(['CHAPTER I', 'Article 1']);
    const [chapter, article] = result.sections;
    expect(article!.offset).toBeGreaterThan(chapter!.offset);
    expect(article!.offset + article!.chars).toBeLessThanOrEqual(chapter!.offset + chapter!.chars);
    const reread = NESTED_HTML.slice(article!.offset, article!.offset + article!.chars);
    expect(reread).toContain('Body one.');
    expect(reread).not.toContain('Body two.');
    expect(outermostSections(result.sections).map((s) => s.label)).toEqual(['CHAPTER I']);
  });

  it('carries articles two levels down (chapter ⊃ section ⊃ article) once', () => {
    const result = select({ chapters: 'II', articles: '3,5' });

    expect(result.text).toBe(select({ chapters: 'II' }).text);
    expectEachBodyAtMostOnce(result.text);
    expect(result.sections.map((s) => s.label)).toEqual(['CHAPTER II', 'Article 3', 'Article 5']);
    expect(outermostSections(result.sections)).toHaveLength(1);
  });

  it('carries nested articles once across two selected chapter ranges, which stay separate slices', () => {
    const result = select({ chapters: 'I,II', articles: '2,4' });

    expect(result.text).toBe(select({ chapters: 'I,II' }).text);
    expectEachBodyAtMostOnce(result.text);
    expect(result.sections.map((s) => s.label)).toEqual([
      'CHAPTER I',
      'Article 2',
      'CHAPTER II',
      'Article 4',
    ]);
    // The two chapters are adjacent, not merged: two slices joined in order.
    const slices = outermostSections(result.sections);
    expect(slices.map((s) => s.label)).toEqual(['CHAPTER I', 'CHAPTER II']);
    expect(result.text).toBe(
      slices.map((s) => NESTED_HTML.slice(s.offset, s.offset + s.chars).trim()).join('\n\n'),
    );
  });

  it('drops a nested article whose span ends exactly where its chapter ends', () => {
    const result = select({ articles: '6', chapters: 'III' });

    const [chapter, article] = result.sections;
    expect(article!.offset + article!.chars).toBe(chapter!.offset + chapter!.chars);
    expect(result.text).toBe(select({ chapters: 'III' }).text);
    expectEachBodyAtMostOnce(result.text);
  });

  it('drops a nested article requested before its chapter and more than once', () => {
    const result = select({ articles: '4,4', chapters: 'II' });

    expect(result.text).toBe(select({ chapters: 'II' }).text);
    // matched is unchanged: one entry per request, in document order.
    expect(result.matched).toEqual(['CHAPTER II', 'Article 4', 'Article 4']);
    expect(result.sections.map((s) => s.label)).toEqual(['CHAPTER II', 'Article 4']);
  });

  it('keeps adjacent sections as separate slices, unchanged', () => {
    const articles = select({ articles: '1,2' });
    expect(outermostSections(articles.sections).map((s) => s.label)).toEqual([
      'Article 1',
      'Article 2',
    ]);
    expect(articles.text).toBe(
      `${select({ articles: '1' }).text}\n\n${select({ articles: '2' }).text}`,
    );

    const chapters = select({ chapters: 'I,II' });
    expect(outermostSections(chapters.sections)).toHaveLength(2);
    expect(chapters.text).toBe(
      `${select({ chapters: 'I' }).text}\n\n${select({ chapters: 'II' }).text}`,
    );
  });

  it('carries a disjoint section beside a nested pair, in document order', () => {
    const result = select({ chapters: 'I', articles: '1,5', annexes: 'I' });

    expect(result.text).toBe(
      [select({ chapters: 'I' }), select({ articles: '5' }), select({ annexes: 'I' })]
        .map((r) => r.text)
        .join('\n\n'),
    );
    expect(outermostSections(result.sections).map((s) => s.label)).toEqual([
      'CHAPTER I',
      'Article 5',
      'ANNEX I',
    ]);
    expectEachBodyAtMostOnce(result.text);
  });
});

describe('headings in every EUR-Lex language (#107)', () => {
  type Row = [kind: string, number: string, title: string | undefined];
  const rows = (headings: readonly ActHeading[]): Row[] =>
    headings.map((h) => [h.kind, h.number, h.title]);

  /** The outline of {@link actHtml} in any language: numbers and titles as in English. */
  const EXPECTED: Row[] = [
    ['recital', '1', undefined],
    ['recital', '2', undefined],
    ['chapter', 'I', 'General provisions'],
    ['section', '1', 'Classification'],
    ['article', '1', 'Subject matter'],
    ['article', '2', 'Scope'],
    ['chapter', 'IV', 'Transparency'],
    ['annex', 'I', 'List of legislation'],
  ];

  /** Visible characters of a line, for comparing HTML and Markdown renderings. */
  const bare = (line: string) => line.replace(/<[^<>]*>|\\|\s/g, '');

  describe.each(['html', 'markdown'] as const)('%s', (format) => {
    const bodyIn = (language: (typeof EURLEX_LANGUAGES)[number]) => {
      const html = actHtml(AI_ACT_HEADINGS[language]);
      return format === 'html' ? html : htmlToMarkdown(html);
    };

    it.each(EURLEX_LANGUAGES)('%s: detects every heading kind, numbered as in English', (lang) => {
      const content = bodyIn(lang);
      const headings = parseActStructure(content, format, lang);
      expect(rows(headings)).toEqual(EXPECTED);
      // Each offset lands on the line carrying that heading's own text.
      const markup = AI_ACT_HEADINGS[lang];
      const lineAt = (h: ActHeading | undefined) =>
        bare(content.slice(h?.offset ?? 0).split('\n')[0] ?? '');
      expect(lineAt(headings.find((h) => h.kind === 'article'))).toBe(bare(markup.article1));
      expect(lineAt(headings.find((h) => h.kind === 'annex'))).toBe(bare(markup.annex1));
    });

    it.each(EURLEX_LANGUAGES)('%s: selects article 1, chapter IV, and annex I', (lang) => {
      const content = bodyIn(lang);
      const result = extractSections(
        content,
        parseActStructure(content, format, lang),
        { articles: '1', chapters: 'IV', annexes: 'I' },
        lang,
      );
      expect(result.matched).toEqual(['Article 1', 'CHAPTER IV', 'ANNEX I']);
      expect(result.missed).toEqual([]);
      expect(result.text).toContain('Body one.');
      expect(result.text).toContain('Body four.');
      expect(result.text).toContain('Annex body.');
      expect(result.text).not.toContain('Body two.');
    });
  });

  it('labels every language’s headings in the English form the selectors use', () => {
    const headings = parseActStructure(actHtml(AI_ACT_HEADINGS.HU), 'html', 'HU');
    expect(headings.map((h) => h.label)).toEqual([
      'Recital 1',
      'Recital 2',
      'CHAPTER I',
      'Section 1',
      'Article 1',
      'Article 2',
      'CHAPTER IV',
      'ANNEX I',
    ]);
  });

  it('reads headings in the served language only', () => {
    // Every language shares the `(N)` recital marker, but a recital alone is not
    // structure: another language's headings are not read at all.
    expect(parseActStructure(actHtml(AI_ACT_HEADINGS.DE), 'html', 'FR')).toEqual([]);
    expect(parseActStructure(actHtml(AI_ACT_HEADINGS.EN), 'html', 'DE')).toEqual([]);
    expect(parseActStructure(actHtml(AI_ACT_HEADINGS.FI), 'html', 'ET')).toEqual([]);
  });

  it('reads a selector written with the served language’s own kind words', () => {
    const de = actHtml(AI_ACT_HEADINGS.DE);
    const deHeadings = parseActStructure(de, 'html', 'DE');
    expect(
      extractSections(
        de,
        deHeadings,
        { articles: 'Artikel 1', chapters: 'kapitel IV', annexes: 'ANHANG I' },
        'DE',
      ),
    ).toMatchObject({
      requested: ['Article 1', 'CHAPTER IV', 'ANNEX I'],
      matched: ['Article 1', 'CHAPTER IV', 'ANNEX I'],
      missed: [],
    });
    // Number-first languages write the kind word after the number, often with a period.
    const hu = actHtml(AI_ACT_HEADINGS.HU);
    expect(
      extractSections(
        hu,
        parseActStructure(hu, 'html', 'HU'),
        { articles: '1. cikk', chapters: 'IV. FEJEZET' },
        'HU',
      ),
    ).toMatchObject({ requested: ['Article 1', 'CHAPTER IV'], missed: [] });
    // French writes the first article "premier".
    const fr = actHtml(AI_ACT_HEADINGS.FR);
    expect(
      extractSections(
        fr,
        parseActStructure(fr, 'html', 'FR'),
        { articles: 'Article premier' },
        'FR',
      ).matched,
    ).toEqual(['Article 1']);
    // English kind words are read in every language; another language's are not.
    expect(extractSections(de, deHeadings, { articles: 'Article 2' }, 'DE').matched).toEqual([
      'Article 2',
    ]);
    expect(extractSections(de, deHeadings, { articles: 'cikk 1' }, 'DE').missed).toEqual([
      'Article CIKK 1',
    ]);
  });

  it.each([
    [
      'one token with a whitespace run before a non-keyword',
      (n: number) => `1${' '.repeat(n - 2)}x`,
    ],
    [
      'one token with a whitespace run before a keyword',
      (n: number) => `1${' '.repeat(n - 5)}cikk`,
    ],
    ['kind-word tokens repeated', (n: number) => '1. cikk,'.repeat(Math.ceil(n / 8)).slice(0, n)],
  ])(
    'reads a caller-sized selector in linear time: %s',
    (_label, build) => {
      const hu = actHtml(AI_ACT_HEADINGS.HU);
      const headings = parseActStructure(hu, 'html', 'HU');
      // CPU time: the 80k/5k ratio under 64, and the 80k read under 40 ms.
      return expectLinearScaling((n) => {
        const articles = build(n);
        return () => extractSections(hu, headings, { articles }, 'HU');
      }, 40);
    },
    CPU_TIMED_TEST_TIMEOUT_MS,
  );

  it('reads Greek capital iota and chi as the Roman numerals they stand in for', () => {
    const html = [
      '<p class="oj-ti-section-1">ΚΕΦΑΛΑΙΟ ΙΧ</p>',
      '<p class="oj-ti-art">Άρθρο 1</p>',
      '<p class="oj-ti-section-1">ΚΕΦΑΛΑΙΟ ΧΙ</p>',
      '<p class="oj-doc-ti">ΠΑΡΑΡΤΗΜΑ ΙΙΙ</p>',
    ].join('\n');
    const headings = parseActStructure(html, 'html', 'EL');
    expect(headings.map((h) => h.label)).toEqual([
      'CHAPTER IX',
      'Article 1',
      'CHAPTER XI',
      'ANNEX III',
    ]);
    // A selector written with the Greek letters reaches the same chapter.
    expect(extractSections(html, headings, { chapters: 'ΧΙ' }, 'EL').matched).toEqual([
      'CHAPTER XI',
    ]);
    expect(extractSections(html, headings, { chapters: '9,3' }, 'EL')).toMatchObject({
      matched: ['CHAPTER IX'],
      missed: ['CHAPTER 3'],
    });
  });

  it('reads a trailing period and the Portuguese ordinal on any number', () => {
    const html = [
      '<p class="oj-ti-art">Članak 12.</p>',
      '<p class="oj-ti-section-1">POGLAVLJE XII.</p>',
      '<p class="oj-doc-ti">PRILOG IV.</p>',
    ].join('\n');
    expect(rows(parseActStructure(html, 'html', 'HR'))).toEqual([
      ['article', '12', undefined],
      ['chapter', 'XII', undefined],
      ['annex', 'IV', undefined],
    ]);
    const pt = '<p class="oj-ti-art">Artigo 10.<span class="oj-super">o</span></p>';
    expect(rows(parseActStructure(pt, 'html', 'PT'))).toEqual([['article', '10', undefined]]);
    expect(rows(parseActStructure(htmlToMarkdown(pt), 'markdown', 'PT'))).toEqual([
      ['article', '10', undefined],
    ]);
  });

  it('reads "premier" as article 1 only in French, and only as the article number', () => {
    const html = (heading: string) => `<p class="oj-ti-art">${heading}</p>`;
    expect(rows(parseActStructure(html('Article premier'), 'html', 'FR'))).toEqual([
      ['article', '1', undefined],
    ]);
    expect(parseActStructure(html('Article premier'), 'html', 'EN')).toEqual([]);
    expect(parseActStructure(html('CHAPITRE premier'), 'html', 'FR')).toEqual([]);
  });

  it('still rejects a heading keyword run on into prose', () => {
    const html = [
      '<p>Artikel 5 dieser Verordnung gilt.</p>',
      '<p>1. cikk szerinti eljárás</p>',
      '<p>I LUKU koskee</p>',
      '<p>1 artiklan mukaisesti</p>',
    ].join('\n');
    expect(parseActStructure(html, 'html', 'DE')).toEqual([]);
    expect(parseActStructure(html, 'html', 'HU')).toEqual([]);
    expect(parseActStructure(html, 'html', 'FI')).toEqual([]);
  });

  describe('Formex', () => {
    /** Trimmed from the French GDPR (32016R0679) Formex: chapter keywords italic, sections title-case. */
    const FR_FORMEX = [
      '<ACT><PREAMBLE><GR.CONSID><CONSID><NP><NO.P>(1)</NO.P><TXT>Considérant.</TXT></NP></CONSID></GR.CONSID></PREAMBLE>',
      '<ENACTING.TERMS><DIVISION><TITLE><TI><P><HT TYPE="ITALIC">CHAPITRE I</HT></P></TI><STI><P>Dispositions générales</P></STI></TITLE>',
      '<ARTICLE IDENTIFIER="001"><TI.ART>Article premier</TI.ART><STI.ART>Objet et objectifs</STI.ART><ALINEA>Un.</ALINEA></ARTICLE>',
      '<ARTICLE IDENTIFIER="002"><TI.ART>Article 2</TI.ART><STI.ART>Champ d’application</STI.ART><ALINEA>Deux.</ALINEA></ARTICLE>',
      '</DIVISION><DIVISION><TITLE><TI><P><HT TYPE="ITALIC">CHAPITRE III</HT></P></TI><STI><P>Droits</P></STI></TITLE>',
      '<DIVISION><TITLE><TI><P><HT TYPE="EXPANDED">Section 1</HT></P></TI><STI><P>Transparence</P></STI></TITLE>',
      '<ARTICLE IDENTIFIER="012"><TI.ART>Article 12</TI.ART><ALINEA>Douze.</ALINEA></ARTICLE>',
      '</DIVISION></DIVISION></ENACTING.TERMS></ACT>',
    ].join('');

    it('numbers an article from its IDENTIFIER, so "Article premier" is article 1', () => {
      const headings = parseActStructure(FR_FORMEX, 'xml', 'FR');
      expect(headings.map((h) => [h.kind, h.number, h.label])).toEqual([
        ['recital', '1', 'Recital 1'],
        ['chapter', 'I', 'CHAPTER I'],
        ['article', '1', 'Article 1'],
        ['article', '2', 'Article 2'],
        ['chapter', 'III', 'CHAPTER III'],
        ['section', '1', 'Section 1'],
        ['article', '12', 'Article 12'],
      ]);
      const result = extractSections(FR_FORMEX, headings, { articles: '1', chapters: 'I' }, 'FR');
      expect(result.matched).toEqual(['CHAPTER I', 'Article 1']);
      expect(result.text).toContain('Un.');
      expect(result.text).toContain('Deux.');
      expect(result.text).not.toContain('Douze.');
    });

    it('labels an article in English whatever its heading text, as html does', () => {
      // The Hungarian 32015R2120 Formex: numbered by IDENTIFIER, or from the text without one.
      const formex = [
        '<ARTICLE IDENTIFIER="004"><TI.ART>4. cikk</TI.ART><STI.ART>Átláthatóság</STI.ART><ALINEA>Négy.</ALINEA></ARTICLE>',
        '<ARTICLE><TI.ART>5. cikk</TI.ART><ALINEA>Öt.</ALINEA></ARTICLE>',
      ].join('');
      const headings = parseActStructure(formex, 'xml', 'HU');
      expect(headings.map((h) => [h.number, h.label, h.title])).toEqual([
        ['4', 'Article 4', 'Átláthatóság'],
        ['5', 'Article 5', undefined],
      ]);
      expect(extractSections(formex, headings, { articles: '4,5' }, 'HU')).toMatchObject({
        requested: ['Article 4', 'Article 5'],
        matched: ['Article 4', 'Article 5'],
        sections: [{ label: 'Article 4' }, { label: 'Article 5' }],
      });
    });

    it('reads number-first chapter and section titles (Hungarian)', () => {
      // The Hungarian GDPR writes `I. FEJEZET` and the section in lower case, `1. szakasz`.
      const formex = [
        '<DIVISION><TITLE><TI><P><HT TYPE="ITALIC">I. FEJEZET</HT></P></TI><STI><P>Általános rendelkezések</P></STI></TITLE>',
        '<DIVISION><TITLE><TI><P><HT TYPE="EXPANDED">1. szakasz</HT></P></TI><STI><P>Átláthatóság</P></STI></TITLE>',
        '<ARTICLE IDENTIFIER="001"><TI.ART>1. cikk</TI.ART></ARTICLE></DIVISION></DIVISION>',
        '<TI><P>2016/679 rendelet</P></TI><TI><P>I. FEJEZETBEN</P></TI>',
      ].join('');
      expect(rows(parseActStructure(formex, 'xml', 'HU'))).toEqual([
        ['chapter', 'I', 'Általános rendelkezések'],
        ['section', '1', 'Átláthatóság'],
        ['article', '1', undefined],
      ]);
    });

    it('reads Greek title-case keywords, whose lower case keeps the accent upper case drops', () => {
      // The Greek GDPR writes chapters `ΚΕΦΑΛΑΙΟ ΙΧ` and sections `Τμήμα 1`.
      const formex = [
        '<TI><P><HT TYPE="ITALIC">ΚΕΦΑΛΑΙΟ ΙΧ</HT></P></TI>',
        '<TI><P><HT TYPE="EXPANDED">Τμήμα 1</HT></P></TI>',
        '<TI><P>Κεφάλαιο ΧΙ</P></TI>',
      ].join('');
      expect(rows(parseActStructure(formex, 'xml', 'EL'))).toEqual([
        ['chapter', 'IX', undefined],
        ['section', '1', undefined],
        ['chapter', 'XI', undefined],
      ]);
    });

    it('normalizes an IDENTIFIER and falls back to the heading text without a usable one', () => {
      const formex = [
        '<ARTICLE IDENTIFIER="006A"><TI.ART><QUOT.START CODE="2018"/>Article 6a</TI.ART></ARTICLE>',
        '<ARTICLE IDENTIFIER="019">\n <TI.ART>Article 19</TI.ART></ARTICLE>',
        '<ARTICLE><TI.ART>Article 20</TI.ART></ARTICLE>',
        '<ARTICLE IDENTIFIER="A-1"><TI.ART>Article 21</TI.ART></ARTICLE>',
        '<ARTICLE IDENTIFIER="030"><ALINEA>No heading.</ALINEA></ARTICLE><TI.ART>Article 22</TI.ART>',
        '<ARTICLE IDENTIFIER="001"><TI.ART>Artikel eins</TI.ART></ARTICLE>',
      ].join('');
      expect(parseActStructure(formex, 'xml', 'EN').map((h) => [h.number, h.label])).toEqual([
        ['6A', 'Article 6A'],
        ['19', 'Article 19'],
        ['20', 'Article 20'],
        ['21', 'Article 21'],
        ['22', 'Article 22'],
        ['1', 'Article 1'],
      ]);
    });

    it('keys the chapter keyword by language, as the text path does', () => {
      expect(parseActStructure(FR_FORMEX, 'xml', 'EN').filter((h) => h.kind === 'chapter')).toEqual(
        [],
      );
    });
  });

  /** Build a string of exactly `n` characters by repeating `unit`. */
  const fill = (unit: string, n: number) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);

  const ADVERSARIAL: [
    string,
    (n: number) => string,
    'html' | 'xml',
    (typeof EURLEX_LANGUAGES)[number],
  ][] = [
    ['a number-first opener repeated on one line', (n) => fill('1. ', n), 'html', 'HU'],
    ['a number-first heading on every line', (n) => fill('1. cikk\n', n), 'html', 'HU'],
    ['a keyword repeated on one line', (n) => fill('Artikel ', n), 'html', 'DE'],
    ['an annex keyword and delimiter repeated', (n) => fill('LIITE I — ', n), 'html', 'FI'],
    ['Greek numerals with no keyword', (n) => `ΚΕΦΑΛΑΙΟ ${fill('ΙΧ', n - 9)}`, 'html', 'EL'],
    ['periods and escapes after a number', (n) => `Članak 1${fill('\\.', n - 8)}`, 'html', 'HR'],
    [
      'unclosed <ARTICLE IDENTIFIER openers',
      (n) => fill('<ARTICLE IDENTIFIER="001" ', n),
      'xml',
      'FR',
    ],
    [
      'one unclosed <ARTICLE tag repeating its IDENTIFIER',
      (n) => `<ARTICLE ${fill('IDENTIFIER="1" ', n - 9)}`,
      'xml',
      'FR',
    ],
    [
      'one <ARTICLE tag repeating an unclosed IDENTIFIER quote',
      (n) => `<ARTICLE ${fill('IDENTIFIER="', n - 10)}>`,
      'xml',
      'FR',
    ],
    [
      '<ARTICLE> openers with no <TI.ART>',
      (n) => fill('<ARTICLE IDENTIFIER="001">  ', n),
      'xml',
      'FR',
    ],
    [
      '<ARTICLE> openers before one <TI.ART>',
      (n) => `${fill('<ARTICLE IDENTIFIER="001">', n - 8)}<TI.ART>`,
      'xml',
      'FR',
    ],
    ['number-first <TI><P> openers with no keyword', (n) => fill('<TI><P>I. ', n), 'xml', 'HU'],
    [
      'nested <HT> before a number-first keyword',
      (n) => `<TI><P>${fill('<HT>', n - 20)}I. FEJEZET`,
      'xml',
      'HU',
    ],
    [
      'an unclosed number-first heading, repeated',
      (n) => fill('<TI><P>I. FEJEZET ', n),
      'xml',
      'HU',
    ],
  ];

  // CPU time: the 80k/5k ratio under 64, and the 80k parse under 40 ms.
  it.each(ADVERSARIAL)(
    'stays linear on %s',
    (_label, build, format, language) =>
      expectLinearScaling((n) => {
        const text = build(n);
        return () => parseActStructure(text, format, language);
      }, 40),
    CPU_TIMED_TEST_TIMEOUT_MS,
  );
});

describe('collapseRecitals (#118)', () => {
  const at = (kind: ActHeading['kind'], number: string, offset: number): ActHeading => ({
    kind,
    number,
    label: `${kind} ${number}`,
    offset,
  });

  it('collapses each run of consecutive recitals, keeping a lone one and everything else', () => {
    const headings = [
      at('recital', '1', 0),
      at('recital', '2', 10),
      at('recital', '3', 20),
      at('article', '1', 30),
      at('recital', '9', 40),
      at('chapter', 'II', 50),
      at('recital', '10', 60),
      at('recital', '11', 70),
    ];
    expect(collapseRecitals(headings)).toEqual([
      { kind: 'recital', number: '1–3', label: 'Recitals 1–3', offset: 0 },
      headings[3],
      headings[4],
      headings[5],
      { kind: 'recital', number: '10–11', label: 'Recitals 10–11', offset: 60 },
    ]);
  });

  it('returns an empty outline, and one without recitals, unchanged', () => {
    expect(collapseRecitals([])).toEqual([]);
    const outline = [at('chapter', 'I', 0), at('article', '1', 5)];
    expect(collapseRecitals(outline)).toEqual(outline);
  });

  it('collapses the recitals of a parsed act, in any language', () => {
    const headings = parseActStructure(actHtml(AI_ACT_HEADINGS.FI), 'html', 'FI');
    expect(collapseRecitals(headings).map((h) => h.label)).toEqual([
      'Recitals 1–2',
      'CHAPTER I',
      'Section 1',
      'Article 1',
      'Article 2',
      'CHAPTER IV',
      'ANNEX I',
    ]);
  });
});

describe('quoted amending text is not the act’s own structure (#106)', () => {
  const labels = (headings: readonly ActHeading[]) => headings.map((h) => h.label);
  const OWN = ['Recital 1', 'Recital 2', 'Article 1', 'Article 2', 'Article 3', 'ANNEX'];
  const AMENDING_MD = htmlToMarkdown(AMENDING_HTML);

  it('keeps the act’s own headings and its table-cell recitals', () => {
    // CONVEX lays every recital out as a numbering-table cell, so the table rule
    // must never reach a recital.
    expect(labels(parseActStructure(AMENDING_HTML, 'html', 'EN'))).toEqual(
      expect.arrayContaining(OWN),
    );
    // Formex annexes are not detected at all.
    expect(labels(parseActStructure(AMENDING_FORMEX, 'xml', 'EN'))).toEqual(
      expect.arrayContaining(OWN.filter((l) => l !== 'ANNEX')),
    );
  });

  it('html: skips heading lines inside a numbering table, nested ones included', () => {
    const headings = parseActStructure(AMENDING_HTML, 'html', 'EN');
    // Article 6b sits one table deep; SECTION 4, Article 19, and ANNEX II sit in
    // the outer cell after a nested table closes.
    expect(labels(headings)).toEqual(OWN);
    expect(headings.find((h) => h.label === 'Article 2')?.title).toBe(
      'Amendments to Regulation (EU) No 531/2012',
    );
  });

  it('xml: skips headings whose opener sits inside <QUOT.S>, nested ones included', () => {
    const headings = parseActStructure(AMENDING_FORMEX, 'xml', 'EN');
    // Section 4 and Article 19 follow a closed LEVEL="2" quote, still inside LEVEL="1".
    expect(labels(headings)).toEqual(OWN.filter((l) => l !== 'ANNEX'));
    expect(headings.map((h) => h.number)).toEqual(['1', '2', '1', '2', '3']);
  });

  it('markdown: keeps a heading only where the source HTML keeps the same one', () => {
    // The Markdown drops the tables, so without its HTML every quoted heading reads as own.
    expect(labels(parseActStructure(AMENDING_MD, 'markdown', 'EN'))).toContain('Article 6B');
    const headings = parseActStructure(AMENDING_MD, 'markdown', 'EN', AMENDING_HTML);
    expect(labels(headings)).toEqual(OWN);
    // Offsets stay native to the Markdown string (#12).
    const article3 = headings.find((h) => h.label === 'Article 3');
    expect(AMENDING_MD.slice(article3!.offset)).toMatch(/^Article 3\n/);
  });

  /**
   * Parse a Markdown body with and without its HTML; `expected` names what the
   * HTML's verdict leaves. Selecting Article 2 shows whether the amending article
   * spans its quoted text, which a quoted heading kept as own would cut short.
   */
  const alignedOutline = (html: string) => {
    const md = htmlToMarkdown(html);
    const headings = parseActStructure(md, 'markdown', 'EN', html);
    return { md, headings, article2: extractSections(md, headings, { articles: '2,19' }, 'EN') };
  };

  it('markdown: aligns past a quoted HTML heading whose mark sits on its own line', () => {
    // CONVEX writes some quoted headings with the opening ‘ on a line of its own:
    // the HTML reads SECTION 4 alone on its line, the Markdown joins it to the mark.
    const html = AMENDING_HTML.replace(
      '<span class="oj-italic">SECTION 4</span>',
      '‘\n<span class="oj-italic">SECTION 4</span>',
    );
    const { md, headings, article2 } = alignedOutline(html);
    expect(md).toContain('‘ SECTION 4');
    expect(labels(headings)).toEqual(OWN);
    expect(article2).toMatchObject({ matched: ['Article 2'], missed: ['Article 19'] });
    expect(article2.text).toContain('Amending article tail.');
  });

  it('markdown: aligns past HTML headings in a table the Markdown renders as a grid', () => {
    // A correlation table's cells are headings to the HTML line scan and a GFM row
    // ("| Article 1 | Article 7 |") to the Markdown.
    const html = AMENDING_HTML.replace(
      '<p class="oj-normal">Body one.</p>',
      [
        '<p class="oj-normal">Body one.</p>',
        '<table class="oj-table"><tbody><tr><td>',
        '<p class="oj-tbl-txt">Article 1</p>',
        '</td><td>',
        '<p class="oj-tbl-txt">Article 7</p>',
        '</td></tr></tbody></table>',
      ].join('\n'),
    );
    const { md, headings, article2 } = alignedOutline(html);
    expect(md).toMatch(/\| Article 1 +\| Article 7 +\|/);
    expect(labels(headings)).toEqual(OWN);
    expect(article2.text).toContain('Amending article tail.');
  });

  it('markdown: an amending act excerpt (32019R0876) outlines its own articles only', () => {
    const html = CRR2_EXCERPT_HTML;
    expect(labels(parseActStructure(html, 'html', 'EN'))).toEqual(['Article 1', 'Article 2']);
    const { md, headings } = alignedOutline(html);
    expect(md).toContain('‘ Section 3');
    expect(labels(headings)).toEqual(['Article 1', 'Article 2']);
    const own = extractSections(md, headings, { articles: '2' }, 'EN');
    expect(own.text).toMatch(/^Article\s2\s+Amendments to Regulation \(EU\) No 648\/2012/);
    expect(extractSections(md, headings, { articles: '274' }, 'EN').missed).toEqual([
      'Article 274',
    ]);
  });

  it.each([
    [
      'a Markdown heading has no HTML counterpart',
      AMENDING_HTML.replace('<p class="oj-doc-ti">ANNEX</p>\n', ''),
      AMENDING_MD,
    ],
    [
      'an HTML heading outside any table would be passed over',
      AMENDING_HTML,
      AMENDING_MD.replace(/^Article 3\n/m, ''),
    ],
    [
      'an HTML heading outside any table is left over',
      AMENDING_HTML,
      AMENDING_MD.replace(/^ANNEX\n/m, ''),
    ],
  ])('markdown: keeps every heading when %s', (_label, html, md) => {
    // The verdicts cannot be placed, and the ones that could be would drop the
    // quoted headings on a guess that leaves the act's own unaccounted for, so
    // nothing is dropped.
    expect(parseActStructure(html, 'html', 'EN').length).toBeGreaterThan(0);
    const headings = parseActStructure(md, 'markdown', 'EN', html);
    expect(labels(headings)).toEqual(labels(parseActStructure(md, 'markdown', 'EN')));
    expect(labels(headings)).toContain('Article 6B');
  });

  it.each([
    ['html', AMENDING_HTML, undefined],
    ['xml', AMENDING_FORMEX, undefined],
    ['markdown', AMENDING_MD, AMENDING_HTML],
  ] as const)(
    '%s: an amending article spans its quoted text; a quoted-only number misses',
    (format, content, html) => {
      const headings = parseActStructure(content, format, 'EN', html);
      const amending = extractSections(content, headings, { articles: '2' }, 'EN');
      expect(amending.matched).toEqual(['Article 2']);
      expect(amending.text).toContain('Quoted six a.');
      expect(amending.text).toContain('Quoted nineteen.');
      expect(amending.text).toContain('Amending article tail.');
      expect(amending.text).not.toContain('Body three.');

      const quoted = extractSections(content, headings, { articles: '6b,19', annexes: 'II' }, 'EN');
      expect(quoted).toMatchObject({
        matched: [],
        missed: ['Article 6B', 'Article 19', 'ANNEX II'],
      });
      expect(quoted.text).toBe('');
    },
  );

  /** Build a string of exactly `n` characters by repeating `unit`. */
  const fill = (unit: string, n: number) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);

  const ADVERSARIAL: [
    string,
    (n: number) => string,
    'html' | 'markdown' | 'xml',
    ((n: number) => string)?,
  ][] = [
    ['unclosed <table openers on one line', (n) => fill('<table ', n), 'html'],
    [
      'nested <table> openers, a heading inside each',
      (n) => fill('<table>\nArticle 1\n', n),
      'html',
    ],
    ['stray </table> closers before each heading', (n) => fill('</table>\nArticle 1\n', n), 'html'],
    [
      'a heading line led by unclosed tag openers',
      (n) => `${fill('<p <td ', n - 9)}Article 1`,
      'html',
    ],
    ['overlapping <tab<table prefixes', (n) => fill('<tab<table<tbody', n), 'html'],
    [
      'Markdown headings with their HTML in nested tables',
      (n) => fill('Article 1\n', n),
      'markdown',
      (n) => fill('<table><p>Article 1</p>\n', n),
    ],
    [
      'Markdown headings whose HTML sequence disagrees',
      (n) => fill('Article 1\n', n),
      'markdown',
      (n) => fill('<p>Article 2</p>\n', n),
    ],
    [
      'Markdown headings behind a run of in-table HTML headings',
      (n) => fill('Article 1\n', n),
      'markdown',
      (n) => `${fill('<table><p>Article 2</p>\n', n - 17)}<p>Article 1</p>\n`,
    ],
    [
      'Markdown headings aligned past an in-table HTML heading each',
      (n) => fill(`Article 1\n${' '.repeat(39)}`, n),
      'markdown',
      (n) => fill('<table><p>Article 2</p>\n</table><p>Article 1</p>\n', n),
    ],
    ['unclosed <QUOT.S openers', (n) => fill('<QUOT.S LEVEL="1" ', n), 'xml'],
    [
      'nested <QUOT.S> openers, an article inside each',
      (n) => fill('<QUOT.S><TI.ART>Article 1</TI.ART>', n),
      'xml',
    ],
    ['overlapping <QUOT.START / <QUOT.S prefixes', (n) => fill('<QUOT.START<QUOT.S', n), 'xml'],
    [
      'stray </QUOT.S> closers before each title',
      (n) => fill('</QUOT.S><TI><P>CHAPTER I</P></TI>', n),
      'xml',
    ],
  ];

  // CPU time: the 80k/5k ratio under 64, and the 80k parse under 40 ms. A Markdown
  // case parses its source HTML too, built at the same size.
  it.each(ADVERSARIAL)(
    'stays linear on %s',
    (_label, build, format, buildHtml) =>
      expectLinearScaling((n) => {
        const text = build(n);
        const html = buildHtml?.(n);
        return () => parseActStructure(text, format, 'EN', html);
      }, 40),
    CPU_TIMED_TEST_TIMEOUT_MS,
  );

  it('applies in the served language (#107): a German amending act', () => {
    const german = AMENDING_HTML.replaceAll('Article ', 'Artikel ')
      .replace('SECTION 4', 'ABSCHNITT 4')
      .replaceAll('ANNEX', 'ANHANG');
    const md = htmlToMarkdown(german);
    for (const headings of [
      parseActStructure(german, 'html', 'DE'),
      parseActStructure(md, 'markdown', 'DE', german),
    ]) {
      expect(labels(headings)).toEqual(OWN);
    }
  });
});

describe('html bodies written on one line (#126)', () => {
  const labels = (headings: readonly ActHeading[]) => headings.map((h) => h.label);
  const legacyMd = htmlToMarkdown(LEGACY_ACT_HTML);
  const LEGACY_LABELS = [
    'Recital 1',
    'Recital 2',
    'CHAPTER I',
    'Article 1',
    'Article 2',
    'Section I',
    'Article 6',
    'ANNEX',
  ];

  /** CONVEX layout: one tag per line, indented, as the OJ XHTML writes it. */
  const CONVEX_HTML = [
    '<html><body>',
    '   <table width="100%" border="0">',
    '      <tbody>',
    '         <tr>',
    '            <td valign="top">',
    '               <p class="oj-normal">(1)</p>',
    '            </td>',
    '            <td valign="top">',
    '               <p class="oj-normal">The protection of natural persons is a fundamental right.</p>',
    '            </td>',
    '         </tr>',
    '      </tbody>',
    '   </table>',
    '   <div class="eli-subdivision" id="cpt_I">',
    '      <p class="oj-ti-section-1">CHAPTER I</p>',
    '      <div class="eli-title"><p class="oj-ti-section-2">General provisions</p></div>',
    '      <div class="eli-subdivision" id="art_1">',
    '         <p id="d1e1384-1-1" class="oj-ti-art">Article 1</p>',
    '         <div class="eli-title">',
    '            <p class="oj-sti-art">Subject-matter and objectives</p>',
    '         </div>',
    '         <p class="oj-normal">This Regulation lays down rules.</p>',
    '      </div>',
    '   </div>',
    '</body></html>',
  ].join('\n');

  it('keeps CONVEX offsets at the start of each heading line', () => {
    const headings = parseActStructure(CONVEX_HTML, 'html', 'EN');
    expect(headings.map(({ label, offset, title }) => ({ label, offset, title }))).toEqual([
      {
        label: 'Recital 1',
        offset: CONVEX_HTML.indexOf('               <p class="oj-normal">(1)'),
      },
      {
        label: 'CHAPTER I',
        offset: CONVEX_HTML.indexOf('      <p class="oj-ti-section-1">'),
        title: 'General provisions',
      },
      {
        label: 'Article 1',
        offset: CONVEX_HTML.indexOf('         <p id="d1e1384-1-1"'),
        title: 'Subject-matter and objectives',
      },
    ]);
  });

  it('keeps the Markdown outline of a legacy body', () => {
    const headings = parseActStructure(legacyMd, 'markdown', 'EN', LEGACY_ACT_HTML);
    expect(labels(headings)).toEqual(LEGACY_LABELS);
    expect(headings.map((h) => h.title)).toEqual([
      undefined,
      undefined,
      'GENERAL PROVISIONS',
      'Object of the Directive',
      'Definitions',
      'PRINCIPLES RELATING TO DATA QUALITY',
      '"Mere conduit"',
      'For the purposes of Article 2 (a): the expression "specialist" indicates a qualification.',
    ]);
  });

  it('outlines a legacy body in html as its Markdown rendering does', () => {
    const html = parseActStructure(LEGACY_ACT_HTML, 'html', 'EN');
    const md = parseActStructure(legacyMd, 'markdown', 'EN', LEGACY_ACT_HTML);
    expect(labels(html)).toEqual(LEGACY_LABELS);
    expect(html.map((h) => h.title)).toEqual(md.map((h) => h.title));
  });

  it('addresses each html heading at its own tag in the served string', () => {
    const headings = parseActStructure(LEGACY_ACT_HTML, 'html', 'EN');
    for (const h of headings) {
      expect(LEGACY_ACT_HTML.slice(h.offset)).toMatch(
        /^<p>\s*(?:\(\d+\)|CHAPTER|Article|SECTION|ANNEX)/,
      );
    }
    expect(LEGACY_ACT_HTML.slice(headings[3]!.offset)).toMatch(/^<p>Article 1 <\/p>/);
  });

  it('selects an article of a legacy body in html, from its heading to the next', () => {
    const headings = parseActStructure(LEGACY_ACT_HTML, 'html', 'EN');
    const result = extractSections(LEGACY_ACT_HTML, headings, { articles: '2' }, 'EN');
    expect(result).toMatchObject({ matched: ['Article 2'], missed: [] });
    expect(result.text.startsWith('<p>Article 2 </p><p>Definitions</p>')).toBe(true);
    expect(result.text.endsWith('natural person;</p>')).toBe(true);
    expect(result.sections).toEqual([
      {
        label: 'Article 2',
        offset: LEGACY_ACT_HTML.indexOf('<p>Article 2 </p>'),
        chars:
          LEGACY_ACT_HTML.indexOf('<p> SECTION I</p>') -
          LEGACY_ACT_HTML.indexOf('<p>Article 2 </p>'),
      },
    ]);
  });

  it('reports a miss, not an error, for an article a legacy body lacks', () => {
    const headings = parseActStructure(LEGACY_ACT_HTML, 'html', 'EN');
    expect(extractSections(LEGACY_ACT_HTML, headings, { articles: '99' }, 'EN')).toMatchObject({
      matched: [],
      missed: ['Article 99'],
      text: '',
    });
  });

  it('decodes &quot; in heading titles', () => {
    const html = parseActStructure(LEGACY_ACT_HTML, 'html', 'EN');
    expect(html.find((h) => h.label === 'Article 6')?.title).toBe('"Mere conduit"');
  });

  it('still finds nothing in a one-line body with no headings', () => {
    expect(
      parseActStructure('<p>Judgment</p><p>(1) The Court</p><br><div>text</div>', 'html', 'EN'),
    ).toEqual([]);
    expect(parseActStructure('', 'html', 'EN')).toEqual([]);
  });

  it('aligns Markdown headings with a one-line source body, skipping its quoted ones (#106)', () => {
    const oneLine = AMENDING_HTML.replace(/\n/g, '');
    expect(labels(parseActStructure(oneLine, 'html', 'EN'))).toEqual(
      labels(parseActStructure(AMENDING_HTML, 'html', 'EN')),
    );
    const md = htmlToMarkdown(oneLine);
    expect(labels(parseActStructure(md, 'markdown', 'EN', oneLine))).toEqual([
      'Recital 1',
      'Recital 2',
      'Article 1',
      'Article 2',
      'Article 3',
      'ANNEX',
    ]);
  });

  const fill = (unit: string, n: number) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);

  it.each([
    ['block tags on one line', (n: number) => fill('<p>x</p>', n)],
    ['unclosed block tags on one line', (n: number) => fill('<p class="a" ', n)],
    [
      'a whitespace run before block tags',
      (n: number) => `${' '.repeat(n / 2)}${fill('<br>', n / 2)}`,
    ],
    ['heading paragraphs on one line', (n: number) => fill('<p>Article 1 </p><p>Title</p>', n)],
  ])(
    'splits a one-line html body in linear time: %s',
    // CPU time: the 80k/5k ratio under 64, and the 80k parse under 40 ms.
    (_label, build) =>
      expectLinearScaling((n) => {
        const text = build(n);
        return () => parseActStructure(text, 'html', 'EN');
      }, 40),
    CPU_TIMED_TEST_TIMEOUT_MS,
  );
});

describe('chapter and section headings with an inline title in capitals (#130)', () => {
  const html = LEGACY_TWO_CHAPTER_ACT_HTML;
  const md = htmlToMarkdown(html);
  const CHAPTER_II =
    '<p>CHAPTER II GENERAL RULES ON THE LAWFULNESS OF THE PROCESSING OF PERSONAL DATA </p>';
  const chapters = (headings: readonly ActHeading[]) =>
    headings.filter((h) => h.kind === 'chapter').map(({ label, title }) => [label, title]);

  it.each([
    ['html', html, undefined],
    ['markdown', md, html],
  ] as const)('%s: outlines each chapter with its inline title', (format, content, sourceHtml) => {
    const headings = parseActStructure(content, format, 'EN', sourceHtml);

    expect(headings.map((h) => h.label)).toEqual([
      'Recital 1',
      'Recital 2',
      'CHAPTER I',
      'Article 1',
      'Article 2',
      'Section I',
      'Article 6',
      'CHAPTER II',
      'Article 7',
      'ANNEX',
    ]);
    expect(chapters(headings)).toEqual([
      ['CHAPTER I', 'GENERAL PROVISIONS'],
      ['CHAPTER II', 'GENERAL RULES ON THE LAWFULNESS OF THE PROCESSING OF PERSONAL DATA'],
    ]);
  });

  it('addresses an html chapter at its own paragraph tag', () => {
    const headings = parseActStructure(html, 'html', 'EN');
    expect(headings.filter((h) => h.kind === 'chapter').map((h) => h.offset)).toEqual([
      html.indexOf('<p>CHAPTER I GENERAL PROVISIONS </p>'),
      html.indexOf(CHAPTER_II),
    ]);
  });

  it('selects chapter II from its heading to the annex, in html and Markdown', () => {
    const inHtml = extractSections(
      html,
      parseActStructure(html, 'html', 'EN'),
      { chapters: 'II' },
      'EN',
    );
    expect(inHtml).toMatchObject({ matched: ['CHAPTER II'], missed: [] });
    expect(inHtml.sections).toEqual([
      {
        label: 'CHAPTER II',
        offset: html.indexOf(CHAPTER_II),
        chars: html.indexOf('<p>ANNEX</p>') - html.indexOf(CHAPTER_II),
      },
    ]);
    expect(inHtml.text).toContain('<p>CHAPTER III Judicial remedies</p>');

    const inMd = extractSections(
      md,
      parseActStructure(md, 'markdown', 'EN', html),
      { chapters: '2' },
      'EN',
    );
    expect(inMd).toMatchObject({ matched: ['CHAPTER II'], missed: [] });
    expect(inMd.text.startsWith('CHAPTER II GENERAL RULES')).toBe(true);
    expect(inMd.text).not.toContain('ANNEX');
  });

  it('ends chapter I where chapter II begins, its cross-references inside', () => {
    const result = extractSections(
      html,
      parseActStructure(html, 'html', 'EN'),
      { chapters: 'I' },
      'EN',
    );
    expect(result.text.startsWith('<p>CHAPTER I GENERAL PROVISIONS </p>')).toBe(true);
    expect(result.text).toContain('<p>Chapter IV on the transfer');
    expect(result.sections[0]!.offset + result.sections[0]!.chars).toBe(html.indexOf(CHAPTER_II));
  });

  it.each<[EurLexLanguage, string, string, string]>([
    ['EN', 'CHAPTER VII COMMUNITY IMPLEMENTING MEASURES', 'VII', 'COMMUNITY IMPLEMENTING MEASURES'],
    [
      'EL',
      'ΚΕΦΑΛΑΙΟ II ΓΕΝΙΚΕΣ ΠΡΟΫΠΟΘΕΣΕΙΣ ΣΧΕΤΙΚΑ ΜΕ ΤΗ ΘΕΜΙΤΗ ΕΠΕΞΕΡΓΑΣΙΑ',
      'II',
      'ΓΕΝΙΚΕΣ ΠΡΟΫΠΟΘΕΣΕΙΣ ΣΧΕΤΙΚΑ ΜΕ ΤΗ ΘΕΜΙΤΗ ΕΠΕΞΕΡΓΑΣΙΑ',
    ],
    ['EL', 'ΚΕΦΑΛΑΙΟ ΙΧ ΕΙΔΙΚΕΣ ΔΙΑΤΑΞΕΙΣ', 'IX', 'ΕΙΔΙΚΕΣ ΔΙΑΤΑΞΕΙΣ'],
    ['BG', 'ГЛАВА III СРЕДСТВА ЗА ПРАВНА ЗАЩИТА', 'III', 'СРЕДСТВА ЗА ПРАВНА ЗАЩИТА'],
    [
      'FI',
      'IV LUKU HENKILÖTIETOJEN SIIRTO KOLMANSIIN MAIHIN',
      'IV',
      'HENKILÖTIETOJEN SIIRTO KOLMANSIIN MAIHIN',
    ],
    ['HU', 'I. FEJEZET ÁLTALÁNOS RENDELKEZÉSEK', 'I', 'ÁLTALÁNOS RENDELKEZÉSEK'],
    [
      'DE',
      'KAPITEL VII DURCHFÜHRUNGSMAßNAHMEN DER GEMEINSCHAFT',
      'VII',
      'DURCHFÜHRUNGSMAßNAHMEN DER GEMEINSCHAFT',
    ],
  ])('%s: reads "%s" as a chapter with its title', (language, line, number, title) => {
    for (const [format, body] of [
      ['html', `<p>${line} </p><p></p>`],
      ['markdown', `${line}\n\ntext`],
    ] as const) {
      expect(parseActStructure(body, format, language)).toEqual([
        { kind: 'chapter', number, label: `CHAPTER ${number}`, offset: 0, title },
      ]);
    }
  });

  it.each<[EurLexLanguage, string, string, string]>([
    [
      'FI',
      'I JAKSO TIETOJEN LAATUA KOSKEVAT PERIAATTEET',
      'I',
      'TIETOJEN LAATUA KOSKEVAT PERIAATTEET',
    ],
    ['EN', 'SECTION IX NOTIFICATION', 'IX', 'NOTIFICATION'],
    ['EL', 'ΤΜΗΜΑ 2 ΚΡΙΤΗΡΙΑ ΝΟΜΙΜΟΤΗΤΑΣ', '2', 'ΚΡΙΤΗΡΙΑ ΝΟΜΙΜΟΤΗΤΑΣ'],
  ])('%s: reads "%s" as a section with its title', (language, line, number, title) => {
    for (const [format, body] of [
      ['html', `<p>${line} </p><p></p>`],
      ['markdown', `${line}\n\ntext`],
    ] as const) {
      expect(parseActStructure(body, format, language)).toEqual([
        { kind: 'section', number, label: `Section ${number}`, offset: 0, title },
      ]);
    }
  });

  it.each<[EurLexLanguage, string]>([
    ['EN', 'Chapter V on the transfer of personal data to third countries'],
    ['EN', 'CHAPTER III Judicial remedies'],
    ['EN', 'CHAPTER III 1995'],
    ['EL', 'Κεφάλαιο IV σχετικά με τη διαβίβαση δεδομένων'],
    ['EL', 'ΚΕΦΑΛΑΙΟ IV της οδηγίας'],
    ['BG', 'Глава V относно предаването на лични данни'],
    ['FI', 'IV luku henkilötietojen siirrosta'],
    ['HU', 'I. FEJEZETBEN FOGLALTAK'],
    ['EN', 'Section 2 of Chapter IV shall apply'],
    ['FI', 'I jakson säännöksiä sovelletaan'],
  ])('%s: leaves "%s" unmatched', (language, line) => {
    expect(parseActStructure(`<p>${line}</p>`, 'html', language)).toEqual([]);
    expect(parseActStructure(line, 'markdown', language)).toEqual([]);
  });
});

describe('legacy recitals numbered N) and inflected article keywords (#131)', () => {
  const html = LEGACY_FINNISH_ACT_HTML;
  const md = htmlToMarkdown(html);
  const ARTICLE_34 = '<p>34 artiklan </p>';

  it.each([
    ['html', html, undefined],
    ['markdown', md, html],
  ] as const)(
    '%s: outlines every recital and article of the Finnish body',
    (format, content, sourceHtml) => {
      const headings = parseActStructure(content, format, 'FI', sourceHtml);

      expect(headings.map((h) => h.label)).toEqual([
        'Recital 1',
        'Recital 2',
        'CHAPTER I',
        'Article 1',
        'Article 33',
        'Article 34',
      ]);
      expect(headings.at(-1)).toMatchObject({
        number: '34',
        title: 'Tämä direktiivi on osoitettu kaikille jäsenvaltioille.',
      });
    },
  );

  it('addresses each html recital and Article 34 at its own paragraph tag', () => {
    const headings = parseActStructure(html, 'html', 'FI');
    expect(headings.filter((h) => h.kind === 'recital').map((h) => h.offset)).toEqual([
      html.indexOf('<p>1) perustamissopimuksessa'),
      html.indexOf('<p>2) tietojenkäsittelyjärjestelmät'),
    ]);
    expect(headings.at(-1)?.offset).toBe(html.indexOf(ARTICLE_34));
  });

  it('ends Article 33 where Article 34 begins, and selects Article 34 in html and Markdown', () => {
    const inHtml = extractSections(
      html,
      parseActStructure(html, 'html', 'FI'),
      { articles: '33,34' },
      'FI',
    );
    expect(inHtml).toMatchObject({ matched: ['Article 33', 'Article 34'], missed: [] });
    expect(inHtml.sections[0]!.offset + inHtml.sections[0]!.chars).toBe(html.indexOf(ARTICLE_34));

    const inMd = extractSections(
      md,
      parseActStructure(md, 'markdown', 'FI', html),
      { articles: '34 artikla' },
      'FI',
    );
    expect(inMd).toMatchObject({ matched: ['Article 34'], missed: [] });
    expect(inMd.text.startsWith('34 artiklan')).toBe(true);
  });

  it.each<[EurLexLanguage, string, string]>([
    ['EN', '(12) Whereas', '12'],
    ['FI', '12) jäsenvaltiot', '12'],
    ['SV', '72) Principen om allmänhetens tillgång', '72'],
  ])('%s: reads "%s" in the preamble as a recital', (language, line, number) => {
    const article = language === 'EN' ? 'Article 1' : language === 'FI' ? '1 artikla' : 'Artikel 1';
    const headings = parseActStructure(`<p>${line}</p><p>${article}</p>`, 'html', language);
    expect(headings.map((h) => [h.kind, h.number])).toEqual([
      ['recital', number],
      ['article', '1'],
    ]);
  });

  it.each<[EurLexLanguage, string]>([
    ['FI', '34 artiklan 1 kohta'],
    ['FI', '34 artiklassa tarkoitetut toimenpiteet'],
    ['FI', '34 Artiklan'],
    ['EN', 'Articles 12'],
  ])('%s: leaves "%s" unmatched', (language, line) => {
    expect(parseActStructure(`<p>${line}</p>`, 'html', language)).toEqual([]);
    expect(parseActStructure(line, 'markdown', language)).toEqual([]);
  });
});

/**
 * Ten reads per round keep the 5k sample above the clock's resolution. At 320k a
 * linear scan takes about 64 times as long and a quadratic one about 4096. Each
 * input gets its own test so unrelated scans never share a wall-clock deadline.
 */
async function expectLinearReads(setup: (n: number) => () => unknown) {
  const timed = (n: number) => {
    const read = setup(n);
    return () => {
      for (let round = 0; round < 10; round++) read();
    };
  };
  const tSmall = await bestCpuMs(timed(5_000));
  const tLarge = await bestCpuMs(timed(320_000));
  const timings = `${tLarge.toFixed(3)} ms at 320k, ${tSmall.toFixed(3)} ms at 5k`;
  expect(tLarge / tSmall, timings).toBeLessThan(256);
  expect(tLarge, timings).toBeLessThan(1_000);
}

describe('where an act’s sections stop (#153)', () => {
  const FINAL_PART = '<div class="eli-subdivision" id="fnp_1">';
  const NOTES_RULE = '<hr class="separator-short"/>';
  const GDPR: [EurLexLanguage, string, string][] = [
    ['EN', GDPR_ARTICLE_99_EN, 'This Regulation shall be binding'],
    ['DE', GDPR_ARTICLE_99_DE, 'Diese Verordnung ist in allen'],
    ['FI', GDPR_ARTICLE_99_FI, 'Tämä asetus on kaikilta'],
    ['ET', GDPR_ARTICLE_99_ET, 'Käesolev määrus on tervikuna'],
    ['LV', GDPR_ARTICLE_99_LV, 'Šī regula uzliek'],
  ];

  describe('readActStructure', () => {
    it('html: the final part’s div and the trailing notes’ rule', () => {
      expect(readActStructure(DIRECTIVE_OJ_HTML, 'html', 'EN').boundaries).toEqual([
        DIRECTIVE_OJ_HTML.indexOf(FINAL_PART),
      ]);
      expect(readActStructure(GDPR_CONSOLIDATED_HTML, 'html', 'EN').boundaries).toEqual([
        GDPR_CONSOLIDATED_HTML.indexOf(FINAL_PART),
        GDPR_CONSOLIDATED_HTML.indexOf(NOTES_RULE),
      ]);
      expect(readActStructure(WHISTLEBLOWER_CONSOLIDATED_HTML, 'html', 'EN').boundaries).toEqual([
        WHISTLEBLOWER_CONSOLIDATED_HTML.indexOf(NOTES_RULE),
      ]);
    });

    it.each(GDPR)('html %s: the same div in every language', (language, html) => {
      const { boundaries, headings } = readActStructure(html, 'html', language);
      expect(boundaries).toEqual([html.indexOf(FINAL_PART)]);
      expect(headings).toEqual(parseActStructure(html, 'html', language));
    });

    it('xml: each </ENACTING.TERMS>', () => {
      expect(readActStructure(DIRECTIVE_FORMEX, 'xml', 'EN').boundaries).toEqual([
        DIRECTIVE_FORMEX.indexOf('</ENACTING.TERMS>'),
      ]);
      const annexOnly =
        '<ANNEX><TITLE><TI><P>ANNEX</P></TI></TITLE><CONTENTS><P>Text.</P></CONTENTS></ANNEX>';
      expect(readActStructure(annexOnly, 'xml', 'EN').boundaries).toEqual([]);
    });

    it.each(GDPR)(
      'markdown %s: the line the source HTML opens its final part with',
      (language, html, bindingFormula) => {
        const md = htmlToMarkdown(html);
        const { boundaries, headings } = readActStructure(md, 'markdown', language, html);
        expect(boundaries).toEqual([md.indexOf(bindingFormula)]);
        expect(headings).toEqual(parseActStructure(md, 'markdown', language, html));
      },
    );

    it('markdown: a consolidated text’s final part and its first trailing note', () => {
      const md = htmlToMarkdown(GDPR_CONSOLIDATED_HTML);
      expect(readActStructure(md, 'markdown', 'EN', GDPR_CONSOLIDATED_HTML).boundaries).toEqual([
        md.indexOf('This Regulation shall be binding'),
        md.indexOf('( 1 ) Directive (EU) 2015/1535'),
      ]);
    });

    it('markdown: the notes after the last annex, past every heading', () => {
      const md = htmlToMarkdown(WHISTLEBLOWER_CONSOLIDATED_HTML);
      const { boundaries, headings } = readActStructure(
        md,
        'markdown',
        'EN',
        WHISTLEBLOWER_CONSOLIDATED_HTML,
      );
      expect(headings.at(-1)?.label).toBe('ANNEX');
      expect(boundaries).toEqual([md.indexOf('( 1 ) Directive 2008/52/EC')]);
    });

    it('markdown: no boundary without the source HTML, or where its words are not found', () => {
      const md = htmlToMarkdown(DIRECTIVE_OJ_HTML);
      expect(readActStructure(md, 'markdown', 'EN').boundaries).toEqual([]);
      const reworded = md.replace('Done at Strasbourg', 'Signed in Strasbourg');
      expect(readActStructure(reworded, 'markdown', 'EN', DIRECTIVE_OJ_HTML).boundaries).toEqual(
        [],
      );
    });

    it('markdown: only between the act’s own headings around the html boundary', () => {
      // The final part's words moved past the ANNEX heading, the next of the act's own
      // headings after the boundary, so they no longer stand where the final part does.
      const md = htmlToMarkdown(DIRECTIVE_OJ_HTML);
      const doneAt = md.split('\n').find((line) => line.startsWith('Done at Strasbourg')) ?? '';
      const moved = `${md.replace(doneAt, 'Signed.')}\n\n${doneAt}`;
      expect(moved.lastIndexOf(doneAt)).toBeGreaterThan(moved.indexOf('ANNEX'));
      expect(readActStructure(moved, 'markdown', 'EN', DIRECTIVE_OJ_HTML).boundaries).toEqual([]);
    });

    it('a body with no markup for either has none: legacy text/html and its Markdown', () => {
      expect(readActStructure(LEGACY_ACT_HTML, 'html', 'EN').boundaries).toEqual([]);
      const md = htmlToMarkdown(LEGACY_ACT_HTML);
      expect(readActStructure(md, 'markdown', 'EN', LEGACY_ACT_HTML).boundaries).toEqual([]);
      expect(readActStructure(STRUCTURED_HTML, 'html', 'EN').boundaries).toEqual([]);
    });

    it('a body with no act headings has none, whatever its markup', () => {
      const unstructured = `${UNSTRUCTURED_HTML}\n${FINAL_PART}<p>Done at Brussels.</p></div>`;
      expect(readActStructure(unstructured, 'html', 'EN')).toEqual({
        headings: [],
        boundaries: [],
      });
    });
  });

  describe('readDocumentStructure', () => {
    it('reads an act’s boundaries and none for case law', () => {
      expect(readDocumentStructure('32019L1937', DIRECTIVE_OJ_HTML, 'html', 'EN')).toEqual(
        readActStructure(DIRECTIVE_OJ_HTML, 'html', 'EN'),
      );
      const judgment = readDocumentStructure('62012CJ0131', DIRECTIVE_OJ_HTML, 'html', 'EN');
      expect(judgment.boundaries).toEqual([]);
    });
  });

  describe('extractSections with boundaries', () => {
    const select = (
      content: string,
      selectors: SectionSelectors,
      language: EurLexLanguage = 'EN',
    ) => {
      const { headings, boundaries } = readActStructure(content, 'html', language);
      return extractSections(content, headings, selectors, language, boundaries);
    };

    it('ends the last article and the chapter holding it at the same boundary, one slice (#88)', () => {
      const end = DIRECTIVE_OJ_HTML.indexOf(FINAL_PART);
      const result = select(DIRECTIVE_OJ_HTML, { chapters: 'VII', articles: '28,29' });
      expect(result.matched).toEqual(['CHAPTER VII', 'Article 28', 'Article 29']);
      const [chapter, article28, article29] = result.sections;
      expect((chapter?.offset ?? 0) + (chapter?.chars ?? 0)).toBe(end);
      expect((article29?.offset ?? 0) + (article29?.chars ?? 0)).toBe(end);
      // Article 28 still ends at Article 29, the next heading, before the boundary.
      expect((article28?.offset ?? 0) + (article28?.chars ?? 0)).toBe(article29?.offset);
      expect(outermostSections(result.sections)).toEqual([chapter]);
      expect(result.text).toBe(DIRECTIVE_OJ_HTML.slice(chapter?.offset, end).trim());
      expect(result.text).not.toContain('Done at Strasbourg');
    });

    it('leaves a section opening past the boundary to its next heading', () => {
      // The ANNEX opens after the final part; with no heading after it, it runs to the end.
      const numbered = DIRECTIVE_OJ_HTML.replace('>ANNEX</p>', '>ANNEX I</p>');
      const result = select(numbered, { annexes: 'I' });
      const [annex] = result.sections;
      expect((annex?.offset ?? 0) + (annex?.chars ?? 0)).toBe(numbered.length);
    });

    it('ends a consolidated text’s last annex at its trailing notes', () => {
      const numbered = WHISTLEBLOWER_CONSOLIDATED_HTML.replace('>ANNEX</p>', '>ANNEX I</p>');
      const result = select(numbered, { annexes: 'I', articles: '29' });
      const [article, annex] = result.sections;
      expect((article?.offset ?? 0) + (article?.chars ?? 0)).toBe(annex?.offset);
      expect((annex?.offset ?? 0) + (annex?.chars ?? 0)).toBe(numbered.indexOf(NOTES_RULE));
      expect(result.text).not.toContain('Directive 2008/52/EC');
    });

    it('takes the first boundary past the heading, and none leaves the old end', () => {
      const content = 'Article 1\nOne.\nX\nY\nArticle 2\nTwo.';
      const headings = parseActStructure(content, 'markdown', 'EN');
      const span = (boundaries: number[]) =>
        extractSections(content, headings, { articles: '1' }, 'EN', boundaries).sections[0];
      const x = content.indexOf('X');
      const y = content.indexOf('Y');
      expect(span([])?.chars).toBe(content.indexOf('Article 2'));
      expect(span([0, x, y])?.chars).toBe(x);
      expect(span([content.length - 1])?.chars).toBe(content.indexOf('Article 2'));
    });

    it.each(GDPR)('%s: Article 99 and CHAPTER XI end at the final part', (language, html) => {
      const result = select(html, { chapters: 'XI', articles: '99' }, language);
      for (const section of result.sections) {
        expect(section.offset + section.chars).toBe(html.indexOf(FINAL_PART));
      }
    });
  });

  const head = '<p>Article 1</p>\n';
  it.each<[string, (n: number) => [string, ContentFormat, string?]]>([
    ['unclosed final parts', (n) => [`${head}${'<div id="fnp_'.repeat(n / 13)}`, 'html']],
    ['unclosed notes rules', (n) => [`${head}${'<hr class="separator-'.repeat(n / 21)}`, 'html']],
    ['one unclosed div', (n) => [`${head}<div ${'a'.repeat(n)}`, 'html']],
    ['empty paragraphs', (n) => [`${head}<div id="fnp_1">${'<p><p></p>'.repeat(n / 10)}`, 'html']],
    [
      'Markdown without the final part’s words',
      (n) => [
        `Article 1\n\n${'Signed.\n'.repeat(n / 8)}`,
        'markdown',
        `${head}<div id="fnp_1"><p>Done at Brussels.</p></div>`,
      ],
    ],
    [
      'incomplete Formex end tags',
      (n) => ['<ENACTING.TERMS></ENACTING.TERMS'.repeat(n / 32), 'xml'],
    ],
  ])(
    'reads the boundaries in linear time on %s',
    (_label, body) =>
      expectLinearReads((n) => {
        const [content, format, source] = body(n);
        return () => readActStructure(content, format, 'EN', source);
      }),
    CPU_TIMED_TEST_TIMEOUT_MS,
  );
});

describe('headings inside an annex are not the act’s own (#157)', () => {
  const labels = (headings: readonly ActHeading[]) => headings.map((h) => h.label);

  describe('Formex', () => {
    it('skips the titles of an <ANNEX> part: "Section C" is not section 100', () => {
      expect(labels(parseActStructure(AI_ACT_FORMEX, 'xml', 'EN'))).toEqual([
        'CHAPTER XIII',
        'Article 113',
      ]);
    });

    it('skips the chapters of a consolidated appendix nested in its <CONS.ANNEX>', () => {
      expect(labels(parseActStructure(DRONES_CONSOLIDATED_FORMEX, 'xml', 'EN'))).toEqual([
        'Article 23',
      ]);
    });

    it('reads the depth past the first level: inside the outer annex after an inner one closes, and outside both', () => {
      const xml = [
        '<ACT><ENACTING.TERMS><ARTICLE IDENTIFIER="001"><TI.ART>Article 1</TI.ART><ALINEA>Text.</ALINEA></ARTICLE></ENACTING.TERMS></ACT>',
        '<CONS.ANNEX><TITLE><TI><P>ANNEX</P></TI></TITLE>',
        '<CONS.ANNEX><TITLE><TI><P>Appendix 1</P></TI></TITLE><CONTENTS><GR.SEQ LEVEL="1"><TITLE><TI><P>CHAPTER I</P></TI></TITLE></GR.SEQ></CONTENTS></CONS.ANNEX>',
        '<GR.SEQ LEVEL="1"><TITLE><TI><P>CHAPTER IX</P></TI></TITLE></GR.SEQ>',
        '<ARTICLE IDENTIFIER="002"><TI.ART>Article 2</TI.ART><ALINEA>An agreement’s article.</ALINEA></ARTICLE>',
        '</CONS.ANNEX>',
        '<ACT><ENACTING.TERMS><DIVISION><TITLE><TI><P>CHAPTER II</P></TI></TITLE><ARTICLE IDENTIFIER="003"><TI.ART>Article 3</TI.ART></ARTICLE></DIVISION></ENACTING.TERMS></ACT>',
      ].join('');
      expect(labels(parseActStructure(xml, 'xml', 'EN'))).toEqual([
        'Article 1',
        'CHAPTER II',
        'Article 3',
      ]);
    });

    it('leaves an act with no annex part unchanged', () => {
      expect(labels(parseActStructure(DIRECTIVE_FORMEX, 'xml', 'EN'))).toEqual([
        'CHAPTER VII',
        'Article 28',
        'Article 29',
      ]);
    });
  });

  describe('html and Markdown', () => {
    it.each([
      ['an OJ annex’s sections', AI_ACT_ANNEX_HTML, ['Article 113', 'ANNEX XI']],
      ['a consolidated appendix’s chapters', DRONES_CONSOLIDATED_HTML, ['Article 23', 'ANNEX']],
    ] as const)('skips %s past the annex container, in html and Markdown', (_, html, expected) => {
      expect(labels(parseActStructure(html, 'html', 'EN'))).toEqual(expected);
      const md = htmlToMarkdown(html);
      expect(labels(parseActStructure(md, 'markdown', 'EN', html))).toEqual(expected);
    });

    it('keeps them in Markdown read without its source HTML, which carries no container', () => {
      const md = htmlToMarkdown(DRONES_CONSOLIDATED_HTML);
      expect(labels(parseActStructure(md, 'markdown', 'EN'))).toEqual([
        'Article 23',
        'ANNEX',
        'CHAPTER I',
        'CHAPTER II',
      ]);
    });

    it('ends the annex span at the next annex, never at a heading inside it', () => {
      const html = DRONES_CONSOLIDATED_HTML.replace('>ANNEX</p>', '>ANNEX I</p>');
      const { headings, boundaries } = readActStructure(html, 'html', 'EN');
      const result = extractSections(html, headings, { annexes: 'I' }, 'EN', boundaries);
      expect(result.text).toContain('CHAPTER II');
      expect(result.sections[0]?.chars).toBe(
        html.indexOf('<hr class="separator-short"/>') - (result.sections[0]?.offset ?? 0),
      );
    });

    it('reads a link to an annex as no container', () => {
      const html = [
        '<p class="oj-ti-art">Article 1</p>',
        '<p>See <a href="#anx_I">Annex I</a>.</p>',
        '<p class="oj-ti-art">Article 2</p>',
        '<div class="eli-container" id="anx_I">',
        '<p class="oj-doc-ti">ANNEX I</p>',
        '<p class="oj-ti-grseq-1">CHAPTER I</p>',
        '</div>',
      ].join('\n');
      expect(labels(parseActStructure(html, 'html', 'EN'))).toEqual([
        'Article 1',
        'Article 2',
        'ANNEX I',
      ]);
    });

    it('leaves a body with no annex container unchanged: a legacy act keeps every heading', () => {
      // With no container to mark where the annexes start, a heading after ANNEX stays.
      const html = `${LEGACY_TWO_CHAPTER_ACT_HTML}<p>Section 1</p><p>Annex text.</p>`;
      expect(labels(parseActStructure(html, 'html', 'EN'))).toEqual([
        'Recital 1',
        'Recital 2',
        'CHAPTER I',
        'Article 1',
        'Article 2',
        'Section I',
        'Article 6',
        'CHAPTER II',
        'Article 7',
        'ANNEX',
        'Section 1',
      ]);
    });
  });

  const head = '<p>Article 1</p>\n';
  const article = '<TI.ART>Article 1</TI.ART>';
  it.each<[string, (n: number) => [string, ContentFormat]]>([
    ['unclosed annex divs', (n) => [`${head}${'<div id="anx'.repeat(n / 12)}`, 'html']],
    ['one unclosed div', (n) => [`${head}<div ${'a'.repeat(n)}`, 'html']],
    ['unclosed consolidated annexes', (n) => [`${article}${'<CONS.ANNEX '.repeat(n / 12)}`, 'xml']],
    ['nested annexes', (n) => ['<ANNEX><TI><P>CHAPTER I</P></TI>'.repeat(n / 31), 'xml']],
  ])(
    'finds the annex container and Formex annex parts in linear time on %s',
    (_label, body) =>
      expectLinearReads((n) => {
        const [content, format] = body(n);
        return () => parseActStructure(content, format, 'EN');
      }),
    CPU_TIMED_TEST_TIMEOUT_MS,
  );
});

describe('a lone unnumbered annex is selected as "ANNEX" (#156)', () => {
  const NOTES_RULE = '<hr class="separator-short"/>';
  const FINAL_PART = '<div class="eli-subdivision" id="fnp_1">';

  /** A one-article act in `language` with a single unnumbered annex headed `annex`. */
  const loneAnnexAct = (article: string, annex: string) =>
    [
      `<p class="oj-ti-art">${article}</p>`,
      '<p class="oj-normal">Article text.</p>',
      `<p class="oj-doc-ti">${annex}</p>`,
      '<p class="oj-normal">Annex text.</p>',
    ].join('\n');

  const select = (
    content: string,
    selectors: SectionSelectors,
    language: EurLexLanguage = 'EN',
  ) => {
    const { headings, boundaries } = readActStructure(content, 'html', language);
    return extractSections(content, headings, selectors, language, boundaries);
  };

  it.each(['ANNEX', 'annex', ' Annex '])(
    '%j selects the lone ANNEX of an OJ act, past its final part, to the end of the body',
    (annexes) => {
      const annex = parseActStructure(DIRECTIVE_OJ_HTML, 'html', 'EN').find(
        (h) => h.kind === 'annex',
      );
      expect(annex).toMatchObject({ number: '', label: 'ANNEX' });
      const offset = annex?.offset ?? -1;

      const result = select(DIRECTIVE_OJ_HTML, { annexes });
      expect(result).toMatchObject({ requested: ['ANNEX'], matched: ['ANNEX'], missed: [] });
      expect(result.sections).toEqual([
        { label: 'ANNEX', offset, chars: DIRECTIVE_OJ_HTML.length - offset },
      ]);
      expect(result.text).toBe(DIRECTIVE_OJ_HTML.slice(offset).trim());
      expect(result.text).toContain('Part I');
    },
  );

  it('selects it beside the last article, each ending at its own boundary, in two slices', () => {
    const result = select(DIRECTIVE_OJ_HTML, { articles: '29', annexes: 'ANNEX' });
    expect(result.matched).toEqual(['Article 29', 'ANNEX']);
    const [article, annex] = result.sections;
    expect((article?.offset ?? 0) + (article?.chars ?? 0)).toBe(
      DIRECTIVE_OJ_HTML.indexOf(FINAL_PART),
    );
    expect((annex?.offset ?? 0) + (annex?.chars ?? 0)).toBe(DIRECTIVE_OJ_HTML.length);
    expect(outermostSections(result.sections)).toEqual([article, annex]);
    expect(result.text).toContain('This Directive is addressed to the Member States.');
    expect(result.text).toContain('Part I');
    expect(result.text).not.toContain('Done at Strasbourg');
  });

  it('ends a consolidated text’s lone annex at its trailing notes, in html and Markdown', () => {
    const html = WHISTLEBLOWER_CONSOLIDATED_HTML;
    const inHtml = select(html, { annexes: 'annex' });
    expect(inHtml.matched).toEqual(['ANNEX']);
    const [htmlAnnex] = inHtml.sections;
    expect((htmlAnnex?.offset ?? 0) + (htmlAnnex?.chars ?? 0)).toBe(html.indexOf(NOTES_RULE));

    const md = htmlToMarkdown(html);
    const { headings, boundaries } = readActStructure(md, 'markdown', 'EN', html);
    const inMd = extractSections(md, headings, { annexes: 'ANNEX' }, 'EN', boundaries);
    expect(inMd.matched).toEqual(['ANNEX']);
    const [mdAnnex] = inMd.sections;
    expect((mdAnnex?.offset ?? 0) + (mdAnnex?.chars ?? 0)).toBe(
      md.indexOf('( 1 ) Directive 2008/52/EC'),
    );
    for (const result of [inHtml, inMd]) {
      expect(result.text).toContain('Part I');
      expect(result.text).not.toContain('Directive 2008/52/EC');
    }
  });

  it.each([
    ['DE', 'Artikel 1', 'ANHANG', 'Anhang'],
    ['FI', '1 artikla', 'LIITE', 'liite'],
    ['ET', 'Artikkel 1', 'LISA', 'Lisa'],
    ['EL', 'Άρθρο 1', 'ΠΑΡΑΡΤΗΜΑ', 'Παράρτημα'],
  ] as const)(
    '%s: the served language’s annex word selects it, in any case, as English "ANNEX" does',
    (language, article, heading, word) => {
      const html = loneAnnexAct(article, heading);
      const headings = parseActStructure(html, 'html', language);
      expect(headings.map((h) => [h.kind, h.number])).toEqual([
        ['article', '1'],
        ['annex', ''],
      ]);
      for (const annexes of [word, heading, 'ANNEX', 'annex']) {
        const result = extractSections(html, headings, { annexes }, language);
        expect(result).toMatchObject({ requested: ['ANNEX'], matched: ['ANNEX'], missed: [] });
        expect(result.text).toBe(html.slice(html.indexOf(`<p class="oj-doc-ti">`)).trim());
      }
      const md = htmlToMarkdown(html);
      const inMd = extractSections(
        md,
        parseActStructure(md, 'markdown', language),
        { annexes: word },
        language,
      );
      expect(inMd.matched).toEqual(['ANNEX']);
      expect(inMd.text).toContain('Annex text.');
      expect(inMd.text).not.toContain('Article text.');
    },
  );

  it('reads another language’s annex word as a number, which misses', () => {
    const html = loneAnnexAct('Artikel 1', 'ANHANG');
    const result = extractSections(
      html,
      parseActStructure(html, 'html', 'DE'),
      { annexes: 'LIITE' },
      'DE',
    );
    expect(result).toMatchObject({
      requested: ['ANNEX LIITE'],
      matched: [],
      missed: ['ANNEX LIITE'],
    });
  });

  it('misses "ANNEX" on an act whose annexes are numbered, reported as "ANNEX"', () => {
    const headings = parseActStructure(STRUCTURED_HTML, 'html', 'EN');
    expect(extractSections(STRUCTURED_HTML, headings, { annexes: 'ANNEX' }, 'EN')).toMatchObject({
      requested: ['ANNEX'],
      matched: [],
      missed: ['ANNEX'],
      text: '',
      sections: [],
    });
    expect(
      extractSections(STRUCTURED_HTML, headings, { annexes: 'annex, Annex I' }, 'EN'),
    ).toMatchObject({
      requested: ['ANNEX', 'ANNEX I'],
      matched: ['ANNEX I'],
      missed: ['ANNEX'],
    });
  });

  it('addresses the lone annex once however many times it is named, and still drops blank tokens', () => {
    const result = select(DIRECTIVE_OJ_HTML, { annexes: ' , ANNEX,annex, ,Annex' });
    expect(result.requested).toEqual(['ANNEX', 'ANNEX', 'ANNEX']);
    expect(result.sections).toHaveLength(1);
    expect(select(DIRECTIVE_OJ_HTML, { annexes: ' , ' }).requested).toEqual([]);
    expect(select(DIRECTIVE_OJ_HTML, { annexes: '.' }).requested).toEqual([]);
  });

  it.each<[string, (n: number) => string]>([
    ['leading whitespace', (n) => `${' '.repeat(n - 6)}anhang`],
    ['repeated keyword without separators', (n) => 'annex'.repeat(n / 5)],
    ['repeated tokens', (n) => 'annex,'.repeat(n / 6)],
  ])(
    'reads a caller-sized annexes selector in linear time with %s',
    (_label, build) => {
      const html = loneAnnexAct('Artikel 1', 'ANHANG');
      const headings = parseActStructure(html, 'html', 'DE');
      return expectLinearReads((n) => {
        const annexes = build(n);
        return () => extractSections(html, headings, { annexes }, 'DE');
      });
    },
    CPU_TIMED_TEST_TIMEOUT_MS,
  );
});

describe('headings beside superscripts, subscripts, and images (#254, #255)', () => {
  const up = (run: string) => `<span class="oj-super">${run}</span>`;
  const co2 = 'CO<span class="oj-sub">2</span>';
  const image = '<img class="oj-img" alt="Image 1" src="data:image/jpg;base64,/9j/"/>';
  const inBody = (lines: string[]) => `<html><body>\n${lines.join('\n')}\n</body></html>`;
  const markdownOutline = (html: string, language: EurLexLanguage = 'EN') => {
    const md = htmlToMarkdown(html);
    const { headings, boundaries } = readActStructure(md, 'markdown', language, html);
    const rows = headings.map((h) => [h.label, h.title]);
    return { md, headings, boundaries, rows };
  };

  const HTML = inBody([
    '<p class="oj-normal">(1) Whereas.</p>',
    `<p class="oj-ti-grseq-1">CHAPTER I ${co2} EMISSIONS</p>`,
    '<p class="oj-ti-art">Article 1</p>',
    `<p class="oj-sti-art">Real-world ${co2} emissions below 10${up('6')} g and W/m${up('2')}K</p>`,
    '<p class="oj-normal">First text.</p>',
    `<p class="oj-ti-art">Article 2 ${image}</p>`,
    `<p>${image}</p>`,
    '<p class="oj-sti-art">Test results</p>',
    '<p class="oj-normal">Second text.</p>',
    `<p class="oj-doc-ti">ANNEX I ${image}</p>`,
    `<p class="oj-doc-ti">Limits (${up('1')})</p>`,
    `<p>3 × 10${up('12')}</p>`,
  ]);

  it('reports the same outline, titles written flat and an image read past', () => {
    expect(markdownOutline(HTML).rows).toEqual([
      ['Recital 1', undefined],
      ['CHAPTER I', 'CO2 EMISSIONS'],
      ['Article 1', 'Real-world CO2 emissions below 106 g and W/m2K'],
      ['Article 2', 'Test results'],
      ['ANNEX I', 'Limits (1)'],
    ]);
  });

  it('selects the same sections, the marks kept in their text', () => {
    const { md, headings } = markdownOutline(HTML);
    const article = extractSections(md, headings, { articles: '1' }, 'EN');
    expect(article.matched).toEqual(['Article 1']);
    expect(article.text).toContain('Real-world CO\\_2 emissions below 10^6 g and W/m^{2}K');
    expect(article.text).not.toContain('Article 2');
    const annex = extractSections(md, headings, { annexes: 'I' }, 'EN');
    expect(annex.text).toBe('ANNEX I \\[Image 1: image not shown\\]\n\nLimits (1)\n\n3 × 10^12');
  });

  it.each<[EurLexLanguage, string, string]>([
    ['PT', `Artigo 1.${up('o')}`, `Artigo 2.${up('º')}`],
    // Consolidated Portuguese (02016R1628-20220717) leaves a space after the ordinal.
    ['PT', 'Artigo 1.<span class="superscript">o</span> ', `Artigo 2.${up('o')}`],
    ['ES', `Artículo 1.${up('o')}`, 'Artículo 2'],
  ])('%s: reads "%s" by its number', (language, first, second) => {
    const html = inBody([
      `<p class="oj-ti-art">${first}</p>`,
      '<p class="oj-sti-art">A</p>',
      `<p class="oj-ti-art">${second}</p>`,
      '<p class="oj-sti-art">B</p>',
    ]);
    expect(markdownOutline(html, language).rows).toEqual([
      ['Article 1', 'A'],
      ['Article 2', 'B'],
    ]);
  });

  it('does not read a raised character into an article number', () => {
    const html = inBody([
      '<p class="oj-ti-art">Article 5</p>',
      '<p class="oj-sti-art">Own</p>',
      `<p class="oj-normal">Article 2${up('1')}</p>`,
    ]);
    expect(markdownOutline(html).rows).toEqual([['Article 5', 'Own']]);
  });

  it.each([
    ['a raised note number', '<span class="superscript">1</span> OJ L 119, 4.5.2016, p. 1.'],
    ['an underscore of its own', '(1) See https://example.eu/a_b_c for the text.'],
    ['a lowered run between spaces', 'Table <sub>2</sub> gives the values.'],
    ['an image', `${image} OJ L 119, 4.5.2016, p. 1.`],
  ])('ends the last article at trailing notes that open with %s', (_name, note) => {
    const { md, boundaries } = markdownOutline(
      inBody([
        '<p class="title-article-norm">Article 1</p>',
        '<p class="stitle-article-norm">Scope</p>',
        '<p class="norm">The text.</p>',
        '<hr class="separator-short"/>',
        `<p class="note">${note}</p>`,
      ]),
    );
    expect(boundaries).toEqual([md.indexOf('The text.') + 'The text.\n\n'.length]);
  });

  // 02008R1126-20100727 describes its flow charts in alt texts that hold brackets.
  it('reads past an image whose alt text holds brackets, beside or below a heading', () => {
    const chart = '<img alt="Consolidate all [Paragraph 15]" src="data:image/jpg;base64,/9j/"/>';
    const html = inBody([
      `<p class="oj-ti-art">Article 1 ${chart}</p>`,
      '<p class="oj-sti-art">Scope</p>',
      '<p class="oj-ti-art">Article 2</p>',
      `<p>${chart}</p>`,
      '<p class="oj-sti-art">Definitions</p>',
    ]);
    expect(markdownOutline(html).rows).toEqual([
      ['Article 1', 'Scope'],
      ['Article 2', 'Definitions'],
    ]);
  });

  it('finds a case-law heading that holds a raised run or an image', () => {
    const html = inBody([
      '<h2>Grounds</h2>',
      '<p>1 First.</p>',
      `<h2>The limit of x <sup>2</sup> ${image}</h2>`,
      '<p>2 Second.</p>',
    ]);
    const md = htmlToMarkdown(html);
    const headings = readDocumentStructure('62012CC0061', md, 'markdown', 'EN', html).headings;
    expect(headings.map((h) => [h.label, md.slice(h.offset, h.offset + 5)])).toEqual([
      ['Grounds', '## Gr'],
      ['The limit of x 2', '## Th'],
    ]);
  });
});

describe('a select sent as one string (#195)', () => {
  it.each<[string, SectionSelectors]>([
    ['Article 4', { articles: '4' }],
    ['4 article', { articles: '4' }],
    ['ARTICLE 4', { articles: '4' }],
    ['Artikel 4', { articles: '4' }],
    ['5. cikk', { articles: '5.' }],
    ['Άρθρο 5', { articles: '5' }],
    ['член 5', { articles: '5' }],
    ['Chapter IV', { chapters: 'IV' }],
    ['IV LUKU', { chapters: 'IV' }],
    ['Recital 12', { recitals: '12' }],
    ['Heading 2', { headings: '2' }],
    ['Annex II', { annexes: 'II' }],
    ['Annex', { annexes: 'ANNEX' }],
    ['Anhang', { annexes: 'ANNEX' }],
    ['annex, Annex II', { annexes: 'ANNEX,II' }],
    ['Article 1, Article 5', { articles: '1,5' }],
    ['Article 1, 5', { articles: '1,5' }],
    ['1, Article 5', { articles: '1,5' }],
    ['  Article\t4 , , Artikel 17,', { articles: '4,17' }],
  ])('reads %j as %j', (text, selectors) => {
    expect(readSelectorString(text)).toEqual(selectors);
  });

  it.each([
    ['no kind word', '4'],
    ['numbers alone', '1, 5'],
    ['a section', 'Section 2'],
    ['a section in another language', 'ABSCHNITT 2'],
    ['two kinds', 'Article 4, Annex II'],
    ['two kind words in one token', 'Article Annex'],
    ['an abbreviation', 'Art. 4'],
    ['a plural', 'Articles 4'],
    ['a colon', 'article:50'],
    ['words after the number', 'Article 4 of the Regulation'],
    ['an article word with no number', 'Article'],
    ['a recital word with no number', 'Recital'],
    ['an empty string', ''],
    ['blank tokens', ' , '],
    ['the operative part', 'Operative part'],
  ])('has no reading for %s (%j)', (_label, text) => {
    expect(readSelectorString(text)).toBeUndefined();
  });

  /** Visible text of a fixture heading. */
  const visible = (markup: string) => markup.replace(/<[^<>]*>/g, '');

  it.each(EURLEX_LANGUAGES)('%s: each heading word names its own field', (lang) => {
    const { article2, chapter4, annex1, section1 } = AI_ACT_HEADINGS[lang];
    expect(Object.keys(readSelectorString(visible(article2)) ?? {})).toEqual(['articles']);
    expect(Object.keys(readSelectorString(visible(chapter4)) ?? {})).toEqual(['chapters']);
    expect(Object.keys(readSelectorString(visible(annex1)) ?? {})).toEqual(['annexes']);
    expect(readSelectorString(visible(section1))).toBeUndefined();
  });

  it.each(EURLEX_LANGUAGES)(
    '%s: its chapter and annex headings select those sections of the English body',
    (lang) => {
      const { chapter4, annex1 } = AI_ACT_HEADINGS[lang];
      const english = actHtml(AI_ACT_HEADINGS.EN);
      const headings = parseActStructure(english, 'html', 'EN');
      const select = (text: string) =>
        extractSections(english, headings, readSelectorString(visible(text)) ?? {}, 'EN');
      expect(select(chapter4)).toMatchObject({ matched: ['CHAPTER IV'], missed: [] });
      expect(select(annex1)).toMatchObject({ matched: ['ANNEX I'], missed: [] });
    },
  );

  it.each<[string, (n: number) => string]>([
    ['a line-broken run of words', (n) => `${'§1 x'.repeat(n / 4)}\ny`],
    ['a run of blank lines', (n) => '  \r\n'.repeat(n / 4)],
    ['one kind word behind a whitespace run', (n) => `${' '.repeat(n - 9)}Article 4`],
    ['one long word', (n) => 'article'.repeat(n / 7)],
    ['repeated tokens', (n) => 'Article 1,'.repeat(n / 10)],
  ])(
    'reads a caller-sized string in linear time on %s',
    async (label, build) => {
      const timed = (n: number) => {
        const text = build(n);
        return () => {
          for (let round = 0; round < 10; round++) readSelectorString(text);
        };
      };
      const base = await bestCpuMs(timed(5_000));
      for (let n = 10_000; n <= 320_000; n *= 2) {
        const t = await bestCpuMs(timed(n));
        const timings = `${label}: ${t.toFixed(3)} ms at ${n}, ${base.toFixed(3)} ms at 5000`;
        expect(t, timings).toBeLessThan(1_000);
        if (n === 320_000) expect(t / base, timings).toBeLessThan(256);
      }
    },
    CPU_TIMED_TEST_TIMEOUT_MS,
  );
});
