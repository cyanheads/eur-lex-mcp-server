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
import {
  bestCpuMs,
  expectLinearReads,
  expectLinearScaling,
  SYNC_CPU_TEST_TIMEOUT_MS,
} from '../helpers/cpu-time.js';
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
      SYNC_CPU_TEST_TIMEOUT_MS,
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
      SYNC_CPU_TEST_TIMEOUT_MS,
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
    SYNC_CPU_TEST_TIMEOUT_MS,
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
    SYNC_CPU_TEST_TIMEOUT_MS,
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
    // AMENDING_FORMEX carries no <ANNEX> part; its own enacting terms and recitals stay listed.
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
    SYNC_CPU_TEST_TIMEOUT_MS,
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
    SYNC_CPU_TEST_TIMEOUT_MS,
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
      expect(headings.find((h) => h.label === 'Article 1')?.title).toBe('Direktiivin tavoite');
      expect(headings.at(-1)).toMatchObject({ number: '34' });
      expect(headings.at(-1)?.title).toBeUndefined();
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
    SYNC_CPU_TEST_TIMEOUT_MS,
  );
});

describe('headings inside an annex are not the act’s own (#157)', () => {
  const labels = (headings: readonly ActHeading[]) => headings.map((h) => h.label);

  describe('Formex', () => {
    it('skips the titles of an <ANNEX> part: "Section C" is not section 100, while outlining the annexes themselves (#157, #273)', () => {
      expect(labels(parseActStructure(AI_ACT_FORMEX, 'xml', 'EN'))).toEqual([
        'CHAPTER XIII',
        'Article 113',
        'ANNEX VIII',
        'ANNEX XI',
      ]);
    });

    it('skips the chapters of a consolidated appendix nested in its <CONS.ANNEX>, keeping only the outer annex (#157, #273)', () => {
      expect(labels(parseActStructure(DRONES_CONSOLIDATED_FORMEX, 'xml', 'EN'))).toEqual([
        'Article 23',
        'ANNEX',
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
        'ANNEX',
        'CHAPTER II',
        'Article 3',
      ]);
    });

    it('leaves an act with no annex part unchanged', () => {
      const noAnnex = DIRECTIVE_FORMEX.slice(0, DIRECTIVE_FORMEX.indexOf('<ANNEX'));
      expect(labels(parseActStructure(noAnnex, 'xml', 'EN'))).toEqual([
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
    SYNC_CPU_TEST_TIMEOUT_MS,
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
    SYNC_CPU_TEST_TIMEOUT_MS,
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

describe('marked guidance (#309)', () => {
  const row = (n: string, text: string) =>
    `<table><tr><td/><td><p class="oj-normal">${n}</p></td><td><span>${text}</span></td></tr></table>`;

  it('keeps every concatenated Word body and stops each heading before its own notes', () => {
    const document = (name: string) => `<html><head><title>Chrome</title></head><body>
<p class="li Heading1">${name}</p>
<p>Text of ${name}.</p>
<dl id="footnotes"><dd id="footnote1"><span>(1)</span><p class="FootnoteText">Extra notes.</p></dd></dl>
</body></html>`;
    const html = document('Introduction') + document('Analysis');
    const md = htmlToMarkdown(html);
    expect(md).toContain('Text of Analysis.');
    expect(md).not.toContain('Chrome');
    expect(htmlToMarkdown('<p>First</p><p>Second</p>')).toBe('First\n\nSecond');
    expect(htmlToMarkdown('<html><body><p>Only</p></body></html>')).toBe('Only');
    for (const format of ['html', 'markdown'] as const) {
      const body = format === 'html' ? html : md;
      const s = readDocumentStructure('52021SC0084', body, format, 'EN', html);
      expect(s.headings.map((h) => h.label)).toEqual(['Introduction', 'Analysis']);
      const sel = extractSections(body, s.headings, { headings: '1-2' }, 'EN', s.boundaries);
      expect(sel.text).toContain('Text of Introduction.');
      expect(sel.text).toContain('Text of Analysis.');
      expect(sel.text).not.toContain('Extra notes.');
    }
  });

  it('anchors Markdown on the outer number even when a nested list repeats it', () => {
    const html = [
      '<p class="oj-ti-grseq-1">Introduction</p>',
      '<table><tr><td><p class="oj-normal">1.</p></td><td>',
      '<p>Outer point.</p>',
      row('1.', 'Nested point.'),
      '</td></tr></table>',
      row('2.', 'Second point.'),
    ].join('\n');
    const md = htmlToMarkdown(html);
    const s = readDocumentStructure('52024XC03014', md, 'markdown', 'EN', html);
    const sel = extractSections(
      md,
      s.headings,
      { paragraphs: '1' },
      'EN',
      s.boundaries,
      s.rankedBoundaries,
      s.paragraphs,
    );
    expect(sel.text).toContain('Outer point.');
    expect(sel.text).toContain('Nested point.');
    expect(sel.text).not.toContain('Second point.');
  });

  it('reads marked hierarchy past a contents copy, preserves addresses and excludes notes and annex interiors', () => {
    const html = [
      '<p><a href="#first">1. Rules</a></p>',
      '<p class="oj-ti-grseq-1" id="first">1. Rules</p>',
      '<p class="oj-ti-grseq-1">1.1. Scope</p>',
      '<p class="oj-ti-grseq-1">1.1.1. Detail</p>',
      row('1.', 'First point.'),
      row('2.', 'Second point.'),
      '<p class="oj-ti-grseq-1">2. Closing</p>',
      row('3.', 'Last point.'),
      '<hr class="oj-note"/><p class="oj-note">(1) Extra notes.</p>',
      '<div id="anx_I"><p class="oj-doc-ti">ANNEX I</p>',
      '<p class="oj-ti-grseq-1">Form</p></div>',
    ].join('\n');
    for (const format of ['html', 'markdown'] as const) {
      const body = format === 'html' ? html : htmlToMarkdown(html);
      const s = readDocumentStructure('52024XC03014', body, format, 'EN', html);
      expect(s.headings.map((h) => h.label)).toEqual([
        '1. Rules',
        '1.1. Scope',
        '1.1.1. Detail',
        '2. Closing',
        'ANNEX I',
      ]);
      const sel = extractSections(
        body,
        s.headings,
        { headings: '1 to 3', paragraphs: '1 and 2' },
        'EN',
        s.boundaries,
        s.rankedBoundaries,
        s.paragraphs,
      );
      expect(sel.sections).toHaveLength(5);
      expect(sel.sections[0]?.offset).toBeGreaterThan(0);
      expect(sel.text.match(/First point\./g)).toHaveLength(1);
      expect(sel.text).not.toContain('Closing');
      const last = extractSections(
        body,
        s.headings,
        { paragraphs: '3' },
        'EN',
        s.boundaries,
        s.rankedBoundaries,
        s.paragraphs,
      );
      expect(last.text).toContain('Last point.');
      expect(last.text).not.toContain('Extra notes.');
    }
  });

  /** Outline and selection of one body in both formats, which must agree. */
  const readBoth = (celex: string, html: string) =>
    (['html', 'markdown'] as const).map((format) => {
      const body = format === 'html' ? html : htmlToMarkdown(html);
      const s = readDocumentStructure(celex, body, format, 'EN', html);
      const select = (selectors: SectionSelectors) =>
        extractSections(
          body,
          s.headings,
          selectors,
          'EN',
          s.boundaries,
          s.rankedBoundaries,
          s.paragraphs,
        );
      return { labels: s.headings.map((h) => h.label), paragraphs: s.paragraphs, select };
    });

  it.each(['oj-', ''])('lists headings and numbered paragraphs marked %jti-grseq-1', (prefix) => {
    const point = (n: string, text: string) =>
      `<table width="100%" border="0"><tr><td valign="top"><p class="${prefix}normal">${n}</p></td><td valign="top"><p class="${prefix}normal">${text}</p></td></tr></table>`;
    const html = [
      `<p class="${prefix}doc-ti">Stellungnahme</p>`,
      `<table width="100%" class="${prefix}table"><tr><td class="${prefix}table"><p class="${prefix}normal">1.</p></td><td class="${prefix}table"><p class="${prefix}tbl-txt">Date</p></td></tr></table>`,
      `<p class="${prefix}ti-grseq-1" id="d1e95-19-1">1. <span class="bold">Conclusions</span></p>`,
      point('1.', 'First point.'),
      `<p class="${prefix}ti-grseq-1" id="d1e99-19-1">2. <span class="bold">Background</span></p>`,
      point('2.', 'Second point.'),
      `<hr class="${prefix}note"/>`,
      `<p class="${prefix}note">(1) A footnote.</p>`,
    ].join('\n');
    for (const { labels, select } of readBoth('52017AE5365', html)) {
      expect(labels).toEqual(['1. Conclusions', '2. Background']);
      expect(select({ paragraphs: '1' }).text).toContain('First point.');
      const last = select({ headings: '2' });
      expect(last.text).toContain('Second point.');
      expect(last.text).not.toContain('A footnote.');
    }
  });

  it('lists Word headings whatever the letter case of their class', () => {
    const html = [
      '<p class="li HEADING1">1. Inleiding</p>',
      '<p>Intro.</p>',
      '<p class="heading2">1.1. Doel</p>',
      '<p>Goal.</p>',
      '<p class="Heading10">Kop</p>',
      '<p class="Heading1Char">Teken</p>',
    ].join('\n');
    for (const { labels, select } of readBoth('52025JC0135', html)) {
      expect(labels).toEqual(['1. Inleiding', '1.1. Doel']);
      expect(select({ headings: '1' }).text).toContain('Goal.');
    }
  });

  it('reads past the annex names of a contents list to the headings and the annexes', () => {
    const html = [
      '<p class="normal"><span class="italic">ANNEX I</span></p>',
      '<p class="normal">Definitions</p>',
      '<p class="ti-grseq-1">1. Aid measures</p>',
      '<p class="normal">Aid text.</p>',
      '<p class="doc-ti">ANNEX I</p>',
      '<p class="ti-grseq-1">Definitions</p>',
      '<p class="normal">Annex text.</p>',
    ].join('\n');
    for (const { labels, select } of readBoth('52012XC0605(01)', html)) {
      expect(labels).toEqual(['1. Aid measures', 'ANNEX I']);
      expect(select({ headings: '1' }).text).not.toContain('Annex text.');
      const annex = select({ annexes: 'I' });
      expect(annex.text).toContain('Annex text.');
      expect(annex.duplicateMatches).toBeUndefined();
    }
  });

  it('lists marked headings after the notes and keeps the numbered run before them', () => {
    const html = [
      '<p class="oj-ti-grseq-1">Remarks</p>',
      row('1.', 'First remark.'),
      row('2.', 'Second remark.'),
      '<hr class="oj-note"/><p class="oj-note">(1) A footnote.</p>',
      '<hr class="oj-doc-sep"/><p class="oj-doc-ti">ANNEX TO THE RESOLUTION</p>',
      '<p class="oj-ti-grseq-1">Recommendation 1</p>',
      row('1.', 'Requested measure.'),
    ].join('\n');
    for (const { labels, paragraphs, select } of readBoth('52021IP0236', html)) {
      expect(labels).toEqual(['Remarks', 'Recommendation 1']);
      expect(paragraphs?.map((p) => p.number)).toEqual(['1', '2']);
      expect(select({ headings: '1' }).text).not.toContain('footnote');
      expect(select({ paragraphs: '2' }).text).not.toContain('footnote');
      expect(select({ headings: '2' }).text).toContain('Requested measure.');
    }
  });

  it.each([
    ['points', ''],
    ['points and notes', '<hr class="oj-note"/><p class="oj-note">(1) An annex footnote.</p>'],
  ])('serves the whole annex when its own %s number from (1)', (_label, notes) => {
    const html = [
      '<p class="oj-ti-grseq-1">Scope</p>',
      '<p class="oj-normal">Main text.</p>',
      '<p class="oj-ti-grseq-1">Amendments</p>',
      '<p class="oj-normal">The Annex is amended.</p>',
      '<hr class="oj-note"/><p class="oj-note">(1) A main-text footnote.</p>',
      '<div id="anx_1"><p class="oj-doc-ti">ANNEX</p>',
      '<p class="oj-normal">Changes:</p>',
      row('(1)', 'the first section is replaced:'),
      '<p class="oj-ti-grseq-1">Amendments</p>',
      '<p class="oj-normal">Replaced text.</p>',
      `${notes}</div>`,
    ].join('\n');
    for (const { labels, select } of readBoth('32025Y05111', html)) {
      expect(labels).toEqual(['Scope', 'Amendments', 'ANNEX']);
      const annex = select({ annexes: 'ANNEX' });
      expect(annex.matched).toEqual(['ANNEX']);
      expect(annex.text).toContain('the first section is replaced:');
      expect(annex.text).toContain('Replaced text.');
      if (notes) expect(annex.text).toContain('An annex footnote.');
      expect(annex.text).not.toContain('is amended');
      const last = select({ headings: '2' });
      expect(last.text).toContain('The Annex is amended.');
      expect(last.text).not.toContain('footnote');
      expect(last.text).not.toContain('Changes:');
    }
  });

  it('lists a heading broken over two lines, and no row of asterisks or circles', () => {
    const html = [
      '<p class="Heading1"><span>Annual report</span><br/><br/><span>on the Charter</span></p>',
      '<p>Text.</p>',
      ...['* *', 'o', 'o o'].map((mark) => `<p class="oj-ti-grseq-1">${mark}</p>`),
      '<p>Closing.</p>',
    ].join('\n');
    for (const { labels, select } of readBoth('52021DC0819', html)) {
      expect(labels).toEqual(['Annual report on the Charter']);
      expect(select({ headings: '1' }).text).toContain('Closing.');
    }
  });

  it('keeps the chapters of a body with marked headings and no articles', () => {
    const html = [
      '<p class="oj-ti-grseq-1">FOREWORD</p>',
      '<p class="oj-normal">Opening text.</p>',
      '<p class="oj-ti-grseq-1">CHAPTER 1</p>',
      '<p class="oj-ti-grseq-1">LIVE ANIMALS</p>',
      '<p class="oj-normal">Horses.</p>',
      '<p class="oj-ti-grseq-1">CHAPTER 2</p>',
      '<p class="oj-ti-grseq-1">MEAT</p>',
      '<p class="oj-normal">Offal.</p>',
    ].join('\n');
    for (const { labels, select } of readBoth('52019XC0329(02)', html)) {
      expect(labels).toEqual(['CHAPTER 1', 'CHAPTER 2']);
      const chapter = select({ chapters: '1' });
      expect(chapter.missed).toEqual([]);
      expect(chapter.text).toContain('Horses.');
      expect(chapter.text).not.toContain('Offal.');
    }
  });

  it('keeps Word objectives out of the marked recitals of a proposal (#320)', () => {
    const html = [
      '<p class="li Point1"><span class="num">(1)</span><span>improve governance</span></p>',
      '<p>Whereas:</p>',
      '<p class="li ManualConsidrant">',
      '<span class="num"><span>(1)</span></span><span>The Union is founded</span></p>',
      '<p class="li ManualConsidrant"><span class="num">(2)</span><span>A high level</span></p>',
      '<p>Article 1</p><p>Scope</p>',
    ].join('\n');
    for (const { labels, select } of readBoth('52022PC0071', html)) {
      expect(labels).toEqual(['Recital 1', 'Recital 2', 'Article 1']);
      const first = select({ recitals: '1' });
      expect(first.text).toContain('The Union is founded');
      expect(first.text).not.toContain('improve governance');
      expect(select({ recitals: '2' }).text).toContain('A high level');
    }
  });

  it.each(['Considrant', 'Considerant'])(
    'keeps report points outside %s recital layouts (#328)',
    (style) => {
      const html = [
        '<p class="Normal">(1) The report should present the main changes.</p>',
        '<p>Whereas:</p>',
        `<table><tr><td><p class="li ${style}"><span class="num">(1)</span>In the context of migration.</p>`,
        '<p class="Normal">(2) Second ground.</p></td></tr></table>',
        '<p>Article 1</p><p>Scope</p>',
      ].join('\n');
      for (const { labels, select } of readBoth('52018PC0473', html)) {
        expect(labels).toEqual(['Recital 1', 'Recital 2', 'Article 1']);
        expect(select({ recitals: '1' }).text).toContain('In the context of migration.');
        expect(select({ recitals: '1' }).text).not.toContain('The report');
        expect(select({ recitals: '2' }).text).toContain('Second ground.');
      }
    },
  );

  it('preserves marked recitals with a numbering gap and excludes later definitions (#328)', () => {
    const html = [
      '<p class="li Point1"><span class="num">(1)</span>Objective.</p>',
      '<p>Whereas:</p>',
      '<p class="li ManualConsidrant"><span class="num">(1)</span>First ground.</p>',
      '<p class="li ManualConsidrant"><span class="num">(3)</span>Third ground.</p>',
      '<p>Article 1</p><p>Definitions</p>',
      '<p class="li Point0"><span class="num">(2)</span>Economic operator.</p>',
    ].join('\n');
    for (const { labels, select } of readBoth('52022PC0454', html)) {
      expect(labels).toEqual(['Recital 1', 'Recital 3', 'Article 1']);
      expect(select({ recitals: '2' }).missed).toEqual(['Recital 2']);
      expect(select({ recitals: '1' }).text).toContain('First ground.');
      expect(select({ recitals: '3' }).text).not.toContain('Economic operator.');
    }
  });

  it('follows consecutive recital numbers across Word styles at either end and inside the run (#328)', () => {
    const html = [
      '<p class="li Point1"><span class="num">(1)</span>Objective.</p>',
      '<p>Whereas:</p>',
      '<p class="li Other"><span class="num">(1)</span>First ground.</p>',
      '<p class="li ManualConsidrant"><span class="num">(2)</span>Second ground.</p>',
      '<p class="Normal"><span>(3)</span><span> Third ground.</span></p>',
      '<p class="Normal"><span>(4)</span><span> Fourth ground.</span></p>',
      '<p class="li ManualConsidrant"><span class="num">(5)</span>Fifth ground.</p>',
      '<p class="li ManualNumPar1"><span class="num">(6)</span>Last ground.</p>',
      '<p>Article 1</p><p>Scope</p>',
    ].join('\n');
    for (const { labels, select } of readBoth('52020PC0113', html)) {
      expect(labels).toEqual([
        'Recital 1',
        'Recital 2',
        'Recital 3',
        'Recital 4',
        'Recital 5',
        'Recital 6',
        'Article 1',
      ]);
      const first = select({ recitals: '1' });
      expect(first.text).toContain('First ground.');
      expect(first.text).not.toContain('Objective.');
      expect(select({ recitals: '3' }).text).not.toContain('Fourth ground.');
      expect(select({ recitals: '6' }).text).toContain('Last ground.');
    }
  });

  it('keeps deleted recast numbers out of the recital run in both formats (#328)', () => {
    const html = [
      '<p class="li ManualConsidrant"><span class="num">(1)</span>First ground.</p>',
      '<p class="Normal"><span class="CRDeleted">(1)</span> Deleted ground.</p>',
      '<p class="li ManualConsidrant"><span class="num">(2)</span>Second ground.</p>',
      '<p>Article 1</p><p>Scope</p>',
    ].join('\n');
    for (const { labels, select } of readBoth('52018PC0144', html)) {
      expect(labels).toEqual(['Recital 1', 'Recital 2', 'Article 1']);
      expect(select({ recitals: '1' }).text).toContain('First ground.');
    }
  });

  it('ignores inline footnote numbers on continuation lines in marked recitals (#328)', () => {
    const html = [
      '<p class="li ManualConsidrant"><span class="num">(1)</span>First ground.',
      '<span class="FootnoteReference">(2)</span> Continuation.</p>',
      '<p class="li ManualConsidrant"><span class="num">(2)</span>Second ground.</p>',
      '<p>Article 1</p><p>Scope</p>',
    ].join('\n');
    for (const { labels, select } of readBoth('52026PC0198', html)) {
      expect(labels).toEqual(['Recital 1', 'Recital 2', 'Article 1']);
      expect(select({ recitals: '1' }).text).toContain('Continuation.');
      expect(select({ recitals: '2' }).text).toContain('Second ground.');
    }
  });

  it('keeps proposal recitals selectable through a single-column layout table (#328)', () => {
    const html = [
      '<p class="li ManualConsidrant"><span class="num">(1)</span>First ground.</p>',
      '<table><tr><td><p class="li ManualConsidrant"><span class="num">(2)</span>Second ground.</p>',
      '<p class="li ManualConsidrant"><span class="num">(3)</span>Third ground.</p></td></tr></table>',
      '<p>Article 1</p><p>Scope</p>',
    ].join('\n');
    for (const { labels, select } of readBoth('52024PC0301', html)) {
      expect(labels).toEqual(['Recital 1', 'Recital 2', 'Recital 3', 'Article 1']);
      expect(select({ recitals: '2' }).text).toContain('Second ground.');
      expect(select({ recitals: '2' }).text).not.toContain('Third ground.');
    }
  });

  it('keeps a marked recital with a revision on its number alone (#328)', () => {
    const html = [
      '<p class="li ManualConsidrant"><span class="num">(18)</span>Previous.</p>',
      '<p class="li ManualConsidrant"><span class="num"><span class="CRDeleted">(19)</span></span>Energy efficiency.</p>',
      '<p class="li ManualConsidrant"><span class="num">(20)</span>Next.</p>',
      '<p>Article 1</p><p>Scope</p>',
    ].join('\n');
    for (const { select } of readBoth('52021PC0558', html)) {
      expect(select({ recitals: '19' }).text).toContain('Energy efficiency.');
    }
  });

  it('does not extend a sparse run backwards across a separate preamble paragraph', () => {
    const html = [
      '<p class="Normal">(1) Objective.</p><p>Considérant ce qui suit:</p>',
      '<p class="ManualConsidrant">(2) Ground.</p><p class="ManualConsidrant">(3) Further ground.</p>',
      '<p>Article 1</p><p>Scope</p>',
    ].join('\n');
    for (const { labels } of readBoth('52022PC0071', html)) {
      expect(labels).toEqual(['Recital 2', 'Recital 3', 'Article 1']);
    }
  });

  it.each(['Normal', 'CRDeleted', 'CRRefonteDeleted', 'CRMinorChangeDeleted'])(
    'prefers the live marked recital over a duplicate in %s',
    (style) => {
      const html = [
        '<p class="ManualConsidrant">(1) One.</p>',
        `<p class="Normal"><span class="${style}">(2)</span> Aside.</p>`,
        '<p class="ManualConsidrant">(2) The live ground.</p>',
        `<p class="ManualConsidrant"><span class="num"><span class="CRRefonteDeleted">(3)</span></span> Old text.</p>`,
        '<p class="ManualConsidrant">(3) Three.</p>',
        '<p>Article 1</p><p>Scope</p>',
      ].join('\n');
      for (const { labels, select } of readBoth('52021PC0803', html)) {
        expect(labels).toEqual(['Recital 1', 'Recital 2', 'Recital 3', 'Article 1']);
        expect(select({ recitals: '2' }).text).toContain('The live ground.');
        expect(select({ recitals: '3' }).text).toContain('Three.');
      }
    },
  );

  it.each(['FootnoteReference', 'footnoteRef', 'footnotereference0', 'EndnoteReference'])(
    'excludes a standalone %s between marked paragraphs',
    (style) => {
      const html = [
        '<p class="ManualConsidrant">(1) One.</p>',
        `<p class="Normal"><span class="${style}">(2)</span> Note.</p>`,
        '<p class="ManualConsidrant">(3) Three.</p>',
        '<p>Article 1</p><p>Scope</p>',
      ].join('\n');
      for (const { labels } of readBoth('52026PC0198', html)) {
        expect(labels).toEqual(['Recital 1', 'Recital 3', 'Article 1']);
      }
    },
  );

  it('retains a differently styled recital isolated in a layout table', () => {
    const html = [
      '<p class="ManualConsidrant">(1) One.</p>',
      '<table><tr><td><p class="Normal">(2) Ground.</p></td></tr></table>',
      '<p class="ManualConsidrant">(3) Three.</p>',
      '<p>Article 1</p><p>Scope</p>',
    ].join('\n');
    for (const { labels, select } of readBoth('52024PC0060', html)) {
      expect(labels).toEqual(['Recital 1', 'Recital 2', 'Recital 3', 'Article 1']);
      expect(select({ recitals: '2' }).text).toContain('Ground.');
    }
  });

  it('keeps ordinary inline references out of both proposal outlines', () => {
    const html =
      '<p>Article 1 defines the scope.</p><p>Chapter V governs transfers.</p><p>Article 2</p><p>Definitions</p>';
    for (const { labels } of readBoth('52012PC0011', html)) {
      expect(labels).toEqual(['Article 2']);
    }
  });

  it('bounds a legacy proposal preamble between its memorandum and adoption (#331)', () => {
    const html = [
      '<p>(1) Objective.</p><p>Chapter I</p><p>Whereas:</p>',
      '<p>new</p><p>(1) First ground.</p><p>[68] [2002] ECR I-7325.</p><p>(3) Recast ground.</p>',
      '<p>HAVE ADOPTED THIS DIRECTIVE:</p><p>Article 1</p><p>(1) Definition.</p>',
    ].join('');
    for (const { labels, select } of readBoth('52008PC0810', html)) {
      expect(labels).toEqual(['Recital 1', 'Recital 3', 'Article 1']);
      expect(select({ recitals: '1' }).text).toContain('First ground.');
      expect(select({ recitals: '3' }).text).not.toContain('ADOPTED');
    }
  });

  it('reads a decision ending its marked preamble with a Sole Article (#331)', () => {
    const html = [
      '<p class="ManualConsidrant">(1) Ground.</p>',
      '<p class="Formuledadoption">HAS ADOPTED THIS DECISION:</p>',
      '<p class="Titrearticle">Sole Article</p><p>(1) Doc. 14137/13</p>',
    ].join('');
    for (const { labels, select } of readBoth('52015PC0398', html)) {
      expect(labels).toContain('Recital 1');
      expect(select({ recitals: '1' }).text).toContain('Ground.');
      expect(select({ recitals: '1' }).text).not.toContain('ADOPTED');
    }
  });

  it('aligns joined titles with operative paragraphs, excluding wrapped references (#332)', () => {
    const html = [
      '<p>Article 21\nclarifies the empowerment.</p><p>Whereas:</p><p>(1) Ground.</p>',
      '<p>HAVE ADOPTED THIS REGULATION:</p><p>Article 1: Scope</p>',
      '<p>CHAPTER I\nGeneral provisions</p><p>Article 1 \nScope</p>',
      '<p>1. Subject to\nArticle 21.</p><p>Article 21\nnotwithstanding, this rule applies.</p>',
      '<p>Article 21\nRestrictions</p><p>1. Actual text.</p>',
    ].join('');
    for (const { labels, select } of readBoth('52012PC0011', html)) {
      expect(labels).toEqual(['Recital 1', 'CHAPTER I', 'Article 1', 'Article 21']);
      const article = select({ articles: '21' });
      expect(article.text).toContain('Restrictions');
      expect(article.text).toContain('Actual text.');
      expect(select({ articles: '1' }).text).toContain('notwithstanding');
    }
  });

  it('does not restart a preamble at a list after an unpunctuated formula (#331)', () => {
    const html = [
      '<p>Whereas:</p><p>(1) First ground.</p><p>HAVE ADOPTED THIS REGULATION</p>',
      '<p>Article 1 Scope</p><p>The following definitions apply:</p><p>(1) Definition.</p>',
      '<p>DG REGIO:</p>',
    ].join('');
    for (const { labels, select } of readBoth('52013PC0246', html)) {
      expect(labels).toEqual(['Recital 1', 'Article 1']);
      expect(select({ recitals: '1' }).text).toContain('First ground.');
    }
  });

  it('keeps trailing numbered notes outside an unnumbered preamble (#331)', () => {
    const html = [
      '<p>Whereas this measure is necessary,</p><p>HAS ADOPTED THIS DIRECTIVE:</p>',
      '<p>Article 1</p><p>Scope</p><p>(1) OJ L 178, 8.7.1988, p. 5.</p>',
      '<p>ADOPT THE FOLLOWING DECISION:</p><p>Article 2</p>',
    ].join('');
    for (const { labels } of readBoth('51998PC0295', html)) {
      expect(labels).toEqual(['Article 1', 'Article 2']);
    }
  });

  it('keeps the proposal’s own annex ahead of an attached draft preamble (#331)', () => {
    const html = [
      '<p>HAS DECIDED AS FOLLOWS:</p><p>Sole Article</p><p>ANNEX</p>',
      '<p>Whereas:</p><p>(1) Annex ground.</p><p>HAS DECIDED AS FOLLOWS:</p>',
      '<p>Article 1</p>',
    ].join('');
    for (const { labels } of readBoth('52004PC0169', html)) {
      expect(labels[0]).toBe('ANNEX');
    }
  });

  it('keeps long joined article titles and excludes quoted insertions (#332)', () => {
    const html = [
      '<p>Whereas:</p><p>(1) Ground.</p><p>HAVE ADOPTED THIS REGULATION:</p>',
      `<p>Article 1\nAmendment of Regulation ${'on the management of resources '.repeat(7)}</p>`,
      '<p>"Article 301a Exercise of the delegation</p>',
      '<p>Article 301b Revocation of the delegation</p><p>Inserted text."</p>',
      '<p>Article 2 Entry into force</p>',
    ].join('');
    for (const { labels, select } of readBoth('52011PC0008', html)) {
      expect(labels).toEqual(['Recital 1', 'Article 1', 'Article 2']);
      expect(select({ articles: '1' }).text).toContain('Inserted text.');
    }
  });

  it('reads period-numbered proposal recitals without taking the article’s amendments (#331)', () => {
    const html = [
      '<p>1. Objective.</p><p>Whereas:</p><p>1. First ground.</p><p>2. Second ground.</p>',
      '<p>HAS ADOPTED THIS DECISION:</p><p>Article 1 Amendments</p>',
      '<p>(1) The title is replaced.</p>',
    ].join('');
    for (const { labels, select } of readBoth('52011PC0036', html)) {
      expect(labels).toEqual(['Recital 1', 'Recital 2', 'Article 1']);
      expect(select({ recitals: '1-2' }).text).toContain('Second ground.');
      expect(select({ recitals: '2' }).text).not.toContain('ADOPTED');
    }
  });

  it('reads a title touching the number without swallowing an article suffix (#332)', () => {
    const html = [
      '<p>Article 2</p><p>Summary.</p><p>Whereas:</p><p>1. Ground.</p>',
      '<p>HAVE ADOPTED THIS REGULATION</p><p>Article 2Tasks and activities</p>',
      '<p>Article 2a Entry into force</p>',
    ].join('');
    for (const { labels, select } of readBoth('52011PC0288', html)) {
      expect(labels).toEqual(['Recital 1', 'Article 2', 'Article 2A']);
      expect(select({ articles: '2' }).text).toContain('Tasks and activities');
    }
  });

  it('recognizes a French proposal with a wrapped number and title (#332)', () => {
    const html = [
      '<p>considérant ce qui suit:</p><p>(1) Motif.</p>',
      '<p>ONT ADOPTÉ LE PRÉSENT RÈGLEMENT:</p>',
      '<p>Article\n91\nEntrée en vigueur et application</p><p>Le présent règlement entre en vigueur.</p>',
    ].join('');
    for (const format of ['html', 'markdown'] as const) {
      const body = format === 'html' ? html : htmlToMarkdown(html);
      const { headings } = readDocumentStructure('52012PC0011', body, format, 'FR', html);
      expect(headings).toEqual([
        expect.objectContaining({ label: 'Recital 1' }),
        expect.objectContaining({ label: 'Article 91', title: 'Entrée en vigueur et application' }),
      ]);
    }
  });

  it('uses the Word adoption formula to separate objectives, unstyled recitals and amendments', () => {
    const html = [
      '<p class="ManualHeading2">1) Explanatory text.</p><p>Whereas:</p>',
      '<p class="li Point0number">(1) Legal ground.</p><p class="li Point0number">(2) Another ground.</p>',
      '<p class="Formuledadoption">HAS ADOPTED THIS DIRECTIVE:</p>',
      '<p class="Normal">(1) Article 2 is amended as follows.</p>',
      '<p>Article 11</p><p>Entry into force</p>',
    ].join('\n');
    for (const { labels, select } of readBoth('52023PC0242', html)) {
      expect(labels).toEqual(['Recital 1', 'Recital 2', 'Article 11']);
      expect(select({ recitals: '1' }).text).toContain('Legal ground.');
      expect(select({ recitals: '2' }).text).not.toContain('Article 2 is amended');
    }
  });

  it('reads marked proposal recitals after chapter summaries in the memorandum', () => {
    const html = [
      '<p>(1) Objective.</p><p>Chapter I</p><p>Summary</p>',
      '<p>Whereas:</p><p class="li ManualConsidrant">(1) First ground.</p>',
      '<p class="Formuledadoption">HAVE ADOPTED THIS REGULATION:</p>',
      '<p>Article 1</p><p>Scope</p>',
    ].join('\n');
    for (const { select } of readBoth('52022PC0150', html)) {
      expect(select({ recitals: '1' }).text).toContain('First ground.');
      expect(select({ recitals: '1' }).text).not.toContain('Objective.');
    }
  });

  it('keeps earlier Markdown recitals when a numbered row stays inside a data table', () => {
    const html = [
      '<p class="ManualConsidrant">(1) First ground.</p>',
      '<table border="1"><tr><td><p>(2) Price.</p></td><td>EUR</td></tr></table>',
      '<p class="ManualConsidrant">(3) Third ground.</p><p>Article 1</p>',
    ].join('\n');
    for (const { labels } of readBoth('52024PC0060', html)) {
      expect(labels).toEqual(['Recital 1', 'Recital 3', 'Article 1']);
    }
  });

  it('keeps the Markdown alignment when a deleted number is split between spans', () => {
    const html = [
      '<p class="ManualConsidrant">(65) Fully effective separation.</p>',
      '<p class="ManualConsidrant">(66) Next ground.</p>',
      '<p class="ManualConsidrant"><span class="num"><span>(</span><span class="CRDeleted">65)</span></span> Previous text.</p>',
      '<p class="ManualConsidrant">(67) Final ground.</p>',
      '<p>Article 1</p><p>Scope</p>',
    ].join('\n');
    for (const { labels, select } of readBoth('52021PC0803', html)) {
      expect(labels).toEqual(['Recital 65', 'Recital 66', 'Recital 67', 'Article 1']);
      expect(select({ recitals: '65' }).text).toContain('Fully effective separation.');
    }
  });

  it('excludes notes before and after headings without a paragraph landmark (#321)', () => {
    const html = [
      '<hr class="oj-note"/><p class="oj-note">(1) A footnote.</p>',
      '<p class="oj-ti-grseq-1">Recommendation 1</p>',
      '<p class="oj-normal">Measure.</p>',
      '<hr class="oj-note"/><p class="oj-note">(1) Another footnote.</p>',
    ].join('\n');
    for (const { labels, select } of readBoth('32012B0570', html)) {
      expect(labels).toEqual(['Recommendation 1']);
      expect(select({ recitals: '1' }).missed).toEqual(['Recital 1']);
      expect(select({ headings: '1' }).text).not.toContain('footnote');
    }
  });

  it('reads no recital from notes that stand before the first marked heading', () => {
    const html = [
      row('1.', 'First remark.'),
      '<hr class="oj-note"/><p class="oj-note">(1) A footnote.</p>',
      '<p class="oj-ti-grseq-1">Recommendation 1</p>',
      '<p class="oj-normal">Measure.</p>',
    ].join('\n');
    for (const { labels, paragraphs } of readBoth('52021IP0489', html)) {
      expect(labels).toEqual(['Recommendation 1']);
      expect(paragraphs).toHaveLength(1);
    }
  });

  it.each<[string, (n: number) => string]>([
    ['recital markers', (n) => `${'<p>(1)</p>\n'.repeat(n / 11)}<p class="ti-grseq-1">A1</p>`],
    ['contents annexes', (n) => `${'<p>ANNEX I</p>\n'.repeat(n / 15)}<p class="ti-grseq-1">A1</p>`],
    ['line breaks in one heading', (n) => `<p class="Heading1">A1${'<br/>b'.repeat(n / 6)}</p>`],
    ['circles in one heading', (n) => `<p class="ti-grseq-1">${'o '.repeat(n / 2)}x</p>`],
    [
      'headings and notes',
      (n) => '<p class="note">(1)</p>\n<p class="ti-grseq-1">A1</p>\n'.repeat(n / 53),
    ],
  ])(
    'outlines marked guidance in time linear in its length: %s',
    async (_label, build) => {
      for (const format of ['html', 'markdown'] as const)
        await expectLinearScaling((n) => {
          const html = build(n);
          const body = format === 'html' ? html : htmlToMarkdown(html);
          return () => readDocumentStructure('52012XC0605(01)', body, format, 'EN', html);
        }, 2_000);
    },
    SYNC_CPU_TEST_TIMEOUT_MS,
  );

  describe('recitals of a recommendation with marked headings', () => {
    const preamble = ['<p class="oj-normal">Whereas:</p>', row('(1)', 'First ground.')];
    const section = '<p class="oj-ti-grseq-1">SECTION 1</p>';

    it('lists and selects the run that ends before the first heading', () => {
      const html = [
        ...preamble,
        row('(2)', 'Second ground.'),
        '<p class="oj-normal">HAS ADOPTED THIS RECOMMENDATION:</p>',
        section,
        row('1.', 'First point.'),
        '<div id="anx_I"><p class="oj-doc-ti">ANNEX I</p><p>Form.</p></div>',
      ].join('\n');
      for (const { labels, paragraphs, select } of readBoth('32020Y0720(01)', html)) {
        expect(labels).toEqual(['Recital 1', 'Recital 2', 'SECTION 1', 'ANNEX I']);
        expect(paragraphs).toBeUndefined();
        const selected = select({ recitals: '1-2' });
        expect(selected.matched).toEqual(['Recital 1', 'Recital 2']);
        expect(selected.text).toContain('Second ground.');
        expect(selected.text).not.toContain('First point.');
      }
    });

    it('offers no paragraphs when the only numbered cells are recitals', () => {
      const html = [...preamble, section, '<p class="oj-normal">Text.</p>'].join('\n');
      for (const { labels, paragraphs } of readBoth('32026Y00548', html)) {
        expect(labels).toEqual(['Recital 1', 'SECTION 1']);
        expect(paragraphs).toBeUndefined();
      }
    });

    it.each([
      ['a gap in the run', [row('(3)', 'Third ground.'), section]],
      ['a run the sections continue', [section, row('(2)', 'Second point.')]],
    ])('lists no recital on %s', (_label, rest) => {
      const html = [...preamble, ...rest].join('\n');
      for (const { labels } of readBoth('52021SC0084', html)) {
        expect(labels).toEqual(['SECTION 1']);
      }
    });
  });

  it.each(['1.', '(1)', '3.'])('withholds discontinuous and restarted runs ending in %s', (end) => {
    const html = `<p class="oj-ti-grseq-1">Scope</p>${row('(1)', 'Recital')}${row(end, 'Point')}`;
    expect(readDocumentStructure('32023H2829', html, 'html', 'EN').paragraphs).toBeUndefined();
  });
});

describe('selector combinations (#305)', () => {
  const body = 'Article 5\nFive\nArticle 6\nSix\nArticle 7\nSeven\nANNEX III\nForm';
  const h = parseActStructure(body, 'markdown', 'EN');
  it.each(EURLEX_LANGUAGES)('checks both orders of field keywords in %s (#319)', (language) => {
    const forms = AI_ACT_HEADINGS[language];
    const html = actHtml(forms);
    const headings = parseActStructure(html, 'html', language);
    const read = (selectors: SectionSelectors) =>
      extractSections(html, headings, selectors, language);
    expect(read({ articles: forms.annex1 }).matched).toEqual([]);
    expect(read({ articles: forms.annex1 }).fieldHints?.[0]).toContain('select.annexes');
    expect(read({ annexes: forms.article1 }).fieldHints?.[0]).toContain('select.articles');
    expect(read({ articles: forms.section1 }).fieldHints?.[0]).toContain('enclosing chapter');
    expect(read({ annexes: forms.annex1 }).matched).toEqual(['ANNEX I']);
  });

  it.each(['chapters', 'recitals', 'annexes', 'headings', 'paragraphs'] as const)(
    'directs Article 6 out of %s (#319)',
    (field) => {
      const result = extractSections(body, h, { [field]: 'Article 6' }, 'EN');
      expect(result.missed).toEqual([`select.${field}: Article 6`]);
      expect(result.fieldHints?.[0]).toContain('select.articles');
    },
  );
  it.each([
    '6(2) and Annex III',
    '6, Annex III',
    '6, Annex 5–7',
    '6, 5 to Annex 7',
    '6, 5 to Annex 7(2)',
  ])('rejects the conflicting citation in %s without dropping its sibling (#319)', (articles) => {
    const result = extractSections(body, h, { articles }, 'EN');
    expect(result.matched).toEqual(['Article 6']);
    expect(result.missed).toHaveLength(1);
    expect(result.missed[0]).toContain('Annex');
    expect(result.fieldHints?.[0]).toContain('select.annexes');
  });
  it('keeps a paragraph attached to its article and an annex in its own field (#319)', () => {
    const selected = extractSections(
      body,
      h,
      { articles: 'Article 6, Paragraph 1', annexes: 'Annex III' },
      'EN',
    );
    expect(selected.matched).toEqual(['Article 6', 'ANNEX III']);
    expect(selected.pinpoints).toEqual(['For "6 Paragraph 1", selected the whole Article 6.']);
  });
  it('combines aliases, repeated kind words, wrapped endpoints, and nested points', () => {
    const select = readSelectorString('Art. 5 to Article 7 and 6(1)(f)');
    expect(select).toBeDefined();
    expect(extractSections(body, h, select ?? {}, 'EN').sections.map((s) => s.label)).toEqual([
      'Article 5',
      'Article 6',
      'Article 7',
    ]);
    const recitals = readSelectorString('Recitals (47) to (49)');
    expect(extractSections(body, h, recitals ?? {}, 'EN').requested).toEqual([
      'Recital 47',
      'Recital 48',
      'Recital 49',
    ]);
    const r = extractSections(body, h, { annexes: 'III, point 4(a)' }, 'EN');
    expect(r.missed).toEqual([]);
    expect(r.pinpoints?.[0]).toContain('point 4(a)');
    expect(readSelectorString('Article 6 and Annex III')).toBeUndefined();
    expect(readSelectorString('Article 6, Paragraph 1')).toEqual({ articles: '6 Paragraph 1' });
  });
  it('keeps pinpoint evidence, serves parent offsets once, and never guesses from malformed tails', () => {
    const r = extractSections(
      body,
      h,
      { articles: 'Arts. 5–7 and 6(1)(f),6.1,6(bad),6(1', annexes: 'III, point 4' },
      'EN',
    );
    expect(r.sections.map((s) => s.label)).toEqual([
      'Article 5',
      'Article 6',
      'Article 7',
      'ANNEX III',
    ]);
    expect(r.missed).toEqual(['Article 6(BAD)', 'Article 6(1']);
    expect(r.pinpoints?.join(' ')).toContain('III point 4');
    expect(r.text.match(/Six/g)).toHaveLength(1);
    expect(readSelectorString('Annex III, point 4')).toEqual({ annexes: 'III point 4' });
  });
  it('bounds ranges across fields and leaves individual siblings selectable', () => {
    const r = extractSections(
      body,
      h,
      { articles: '1-500,7-5,9007199254740993-9007199254740994', annexes: 'I-III,III' },
      'EN',
    );
    expect(r.invalidRanges).toEqual(['7-5', '9007199254740993-9007199254740994', 'I-III']);
    expect(r.matched).toEqual(['Article 5', 'Article 6', 'Article 7', 'ANNEX III']);
    expect(r.requested).toHaveLength(504);
  });

  /** Read `text` on every path that takes a selector: the string, and each field of the object. */
  const readEverywhere = (text: string) => {
    readSelectorString(`Article ${text}`);
    readSelectorString(`Annex ${text}`);
    for (const field of ['articles', 'chapters', 'recitals', 'annexes', 'headings', 'paragraphs'])
      extractSections(body, h, { [field]: text }, 'EN');
  };

  it('reads a citation of 24 sub-units with a malformed tail in under 50 ms', async () => {
    const token = `6${'(i)'.repeat(24)}x`;
    expect(await bestCpuMs(() => readEverywhere(token), 1)).toBeLessThan(50);
  });

  it.each<[string, (n: number) => string]>([
    ['sub-units before a malformed tail', (n) => `6${'(i)'.repeat(n / 3)}x`],
    ['ranges of sub-units', (n) => `6${'(1)-(3)'.repeat(n / 7)}x`],
    ['named sub-units', (n) => `6${' point (f)'.repeat(n / 10)} x`],
    ['positions with no name', (n) => `6${' first'.repeat(n / 6)} x`],
    ['decimal levels', (n) => `6${'.1'.repeat(n / 2)}x`],
    ['an unclosed Roman label', (n) => `6(${'i'.repeat(n)}`],
    ['a list of points', (n) => `III, points 4${' and 5'.repeat(n / 6)}`],
    ['sub-units of one provision', (n) => `6(1)${', (2)'.repeat(n / 5)}`],
    ['pinpointed provisions', (n) => '6(1) and 7,'.repeat(n / 11)],
    ['ranges past the budget', (n) => '1-400,'.repeat(n / 6)],
    ['descending ranges', (n) => '7-5,'.repeat(n / 4)],
    ['ranges naming both ends', (n) => '5 to Article 7,'.repeat(n / 15)],
    ['a Roman range', (n) => `${'I'.repeat(n / 2)}-${'V'.repeat(n / 2)}`],
    ['hyphens', (n) => `6${'-'.repeat(n)}`],
    ['whitespace', (n) => `6${' '.repeat(n)}(1)`],
    ['kind words', (n) => 'annex '.repeat(n / 6)],
    ['numbers the act lacks', (n) => '9999a,'.repeat(n / 6)],
  ])(
    'reads a selector in time linear in its length: %s',
    (_label, build) =>
      expectLinearScaling((n) => {
        const text = build(n);
        return () => readEverywhere(text);
      }, 2_000),
    SYNC_CPU_TEST_TIMEOUT_MS,
  );

  it.each<[string, (n: number) => string]>([
    ['a conflicting prefix and a long number', (n) => `Annex ${'1'.repeat(n)}`],
    ['a conflicting suffix after a line break', (n) => `${'§1 x'.repeat(n / 4)}\nAnnex`],
    ['a conflicting prefix beside blank lines', (n) => `Annex${'  \r\n'.repeat(n / 4)}1`],
  ])(
    'checks selector field conflicts in linear CPU time (#319): %s',
    (_label, build) =>
      expectLinearReads((n) => {
        const articles = build(n);
        return () => extractSections(body, h, { articles }, 'EN');
      }),
    SYNC_CPU_TEST_TIMEOUT_MS,
  );

  describe('citation forms', () => {
    const act = [
      ...['I', 'II', 'III', 'IIIa', 'IV', 'V'].flatMap((n) => [
        `CHAPTER ${n}`,
        `Chapter ${n} text.`,
      ]),
      ...['1', '2', '4', '5', '5a', '6', '7', '21', '21a', '21b', '22', '23', '23a'].flatMap(
        (n) => [`Article ${n}`, `Article ${n} text.`],
      ),
      ...['I', 'II', 'III', 'IIIa', 'IV', 'V', 'XI'].flatMap((n) => [
        `ANNEX ${n}`,
        `Annex ${n} text.`,
      ]),
    ].join('\n');
    const outline = parseActStructure(act, 'markdown', 'EN');
    const read = (selector: string | SectionSelectors) => {
      const selectors = typeof selector === 'string' ? readSelectorString(selector) : selector;
      if (!selectors) return 'no reading';
      const r = extractSections(act, outline, selectors, 'EN');
      return {
        sections: r.sections.map((s) => s.label),
        missed: r.missed,
        notes: r.pinpoints ?? [],
      };
    };
    const whole = (citation: string, label: string) =>
      `For "${citation}", selected the whole ${label}.`;

    it.each<[string | SectionSelectors, string]>([
      ['Article 21-C', 'Article 21C'],
      ['Article 21-D', 'Article 21D'],
      ['Article 5-I', 'Article 5I'],
      ['Article 5-M', 'Article 5M'],
      ['Article I-V', 'Article I-V'],
      [{ recitals: 'I-V' }, 'Recital I-V'],
      [{ headings: 'I-V' }, 'Heading I-V'],
      [{ articles: '5-C' }, 'Article 5C'],
      [{ chapters: '1-C' }, 'CHAPTER 1C'],
      [{ chapters: 'I-C' }, 'CHAPTER IC'],
      [{ chapters: 'II-D' }, 'CHAPTER IID'],
      [{ chapters: 'III-5' }, 'CHAPTER III-5'],
      [{ annexes: 'I-L' }, 'ANNEX IL'],
      [{ annexes: 'II-M' }, 'ANNEX IIM'],
    ])('reads %j as one label, never a range', (selector, missed) => {
      expect(read(selector)).toEqual({ sections: [], missed: [missed], notes: [] });
    });

    it.each<[string, string[], string[]]>([
      ['Article 6(1), point (f)', ['6'], ['6(1) point (f)']],
      ['Article 6(1) point (f)', ['6'], ['6(1) point (f)']],
      ['Article 6 point (f)', ['6'], ['6 point (f)']],
      ['Article 6 paragraph 1 point (f)', ['6'], ['6 paragraph 1 point (f)']],
      ['Article 6, paragraph 1', ['6'], ['6 paragraph 1']],
      ['Article 6(1), points (a) and (f)', ['6'], ['6(1) points (a) and (f)']],
      ['Article 6(1) and (2)', ['6'], ['6(1) and (2)']],
      ['Article 6(1), (2) and (3)', ['6'], ['6(1), (2) and (3)']],
      ['Article 6(1)-(3)', ['6'], ['6(1)-(3)']],
      ['Article 6(1) to (3)', ['6'], ['6(1)-(3)']],
      ['Article 6(1)(a) to (f)', ['6'], ['6(1)(a)-(f)']],
      ['Article 6(1), first subparagraph, point (f)', ['6'], ['6(1) first subparagraph point (f)']],
      [
        'Article 6(1), first and second subparagraphs',
        ['6'],
        ['6(1) first and second subparagraphs'],
      ],
      ['Article 6, second sentence', ['6'], ['6 second sentence']],
      ['Article 6(1), introductory wording', ['6'], ['6(1) introductory wording']],
      ['Article 6(1)(aa)', ['6'], ['6(1)(aa)']],
      ['Article 6(1)(i)(i)', ['6'], ['6(1)(i)(i)']],
      ['Article 6, points 4(a) and 5(b)', ['6'], ['6 points 4(a) and 5(b)']],
      ['Article 6(1) and 7', ['6', '7'], ['6(1)']],
      ['Article 6(1), points (a) and (f), 7', ['6', '7'], ['6(1) points (a) and (f)']],
      ['Article 6, points 1 and 2, 7', ['6', '7'], ['6 points 1 and 2']],
      ['Article 6(1), Article 7', ['6', '7'], ['6(1)']],
      ['Articles 5(1) and 7(2)', ['5', '7'], ['5(1)', '7(2)']],
      ['Articles 4(1) to 6(2)', ['4', '5', '5A', '6'], ['4(1)', '6(2)']],
      ['Articles 6(1) to 6(3)', ['6'], ['6(1)-6(3)']],
      ['Art 6', ['6'], []],
      ['Arts 6 and 7', ['6', '7'], []],
      ['Article 21a(1)', ['21A'], ['21a(1)']],
      ['Article 21-A(1)', ['21A'], ['21-A(1)']],
    ])('reads %j as the provisions it names', (selector, articles, notes) => {
      const labels = articles.map((n) => `Article ${n}`);
      const expected = {
        sections: labels,
        missed: [],
        notes: notes.map((note) =>
          whole(
            note,
            `Article ${/^\d+-?[a-z]?/i.exec(note)?.[0].replaceAll('-', '').toUpperCase()}`,
          ),
        ),
      };
      expect(read(selector)).toEqual(expected);
      expect(read({ articles: selector.replace(/^\w+ /, '') })).toEqual(expected);
    });

    it.each<[string | SectionSelectors, string[], string[]]>([
      ['Chapter III Section 2', ['CHAPTER III'], ['III Section 2']],
      ['Chapter III, Section 2', ['CHAPTER III'], ['III Section 2']],
      [{ chapters: 'III, Section 2' }, ['CHAPTER III'], ['III Section 2']],
      [{ chapters: 'III, Sections 1 to 3' }, ['CHAPTER III'], ['III Sections 1-3']],
      ['Chapter III, Section 2 and Chapter V', ['CHAPTER III', 'CHAPTER V'], ['III Section 2']],
      ['Annex XI, Section 1, point 2', ['ANNEX XI'], ['XI Section 1 point 2']],
      [{ annexes: 'XI, Section 1, point 2' }, ['ANNEX XI'], ['XI Section 1 point 2']],
      [{ annexes: 'I, Section A' }, ['ANNEX I'], ['I Section A']],
      [{ annexes: 'III, points 4 and 5' }, ['ANNEX III'], ['III points 4 and 5']],
      [{ annexes: 'III, points 4, 5 and 6' }, ['ANNEX III'], ['III points 4, 5 and 6']],
      [{ annexes: 'III, point 4 and 5' }, ['ANNEX III'], ['III point 4 and 5']],
      ['Annex III point 4 and 5', ['ANNEX III'], ['III point 4 and 5']],
      [{ annexes: 'III, point 4, V' }, ['ANNEX III', 'ANNEX V'], ['III point 4']],
      ['Annex III, point 4, Annex 5', ['ANNEX III', 'ANNEX V'], ['III point 4']],
      [{ annexes: 'III, 5' }, ['ANNEX III', 'ANNEX V'], []],
      ['Annex V, Appendix 2', ['ANNEX V'], ['V Appendix 2']],
    ])('reads %j as pinpoints of the enclosing division', (selector, sections, notes) => {
      expect(read(selector)).toEqual({
        sections,
        missed: [],
        notes: notes.map((note) => whole(note, sections[0] ?? '')),
      });
    });

    it('reads a point below a lone annex named by its kind word', () => {
      const body = 'Article 1\nOne.\nANNEX\nPoints.';
      const headings = parseActStructure(body, 'markdown', 'EN');
      for (const select of ['Annex, point 4', 'Annex point 4'].flatMap((annexes) => [
        readSelectorString(annexes) ?? {},
        { annexes },
      ])) {
        const r = extractSections(body, headings, select, 'EN');
        expect(r.matched).toEqual(['ANNEX']);
        expect(r.pinpoints).toHaveLength(1);
      }
    });

    it('attaches a sub-unit to a provision number only, never to an item that is none', () => {
      expect(read({ articles: 'foo, 6, 7' })).toMatchObject({
        sections: ['Article 6', 'Article 7'],
      });
      expect(read({ chapters: 'Section (9), V, 4' })).toMatchObject({
        sections: ['CHAPTER IV', 'CHAPTER V'],
        notes: [],
      });
    });

    it.each<[SectionSelectors, string[]]>([
      [{ articles: '4-6' }, ['Article 4', 'Article 5', 'Article 5A', 'Article 6']],
      [
        { articles: '21-23' },
        ['Article 21', 'Article 21A', 'Article 21B', 'Article 22', 'Article 23'],
      ],
      [{ articles: '5a-7' }, ['Article 5A', 'Article 6', 'Article 7']],
      [{ articles: '21-21b' }, ['Article 21', 'Article 21A', 'Article 21B']],
      [{ articles: '21 a to 21 b' }, ['Article 21A', 'Article 21B']],
      [{ chapters: 'III-V' }, ['CHAPTER III', 'CHAPTER IIIA', 'CHAPTER IV', 'CHAPTER V']],
      [{ chapters: '3-4' }, ['CHAPTER III', 'CHAPTER IIIA', 'CHAPTER IV']],
      [{ annexes: 'II-III' }, ['ANNEX II', 'ANNEX III']],
      [{ annexes: 'II to V' }, ['ANNEX II', 'ANNEX III', 'ANNEX IIIA', 'ANNEX IV', 'ANNEX V']],
    ])('expands %j to every provision between its ends', (selector, sections) => {
      expect(read(selector)).toEqual({ sections, missed: [], notes: [] });
    });

    it('names the inserted end a range lacks and serves the provisions up to it', () => {
      expect(read({ articles: '22-23b' })).toEqual({
        sections: ['Article 22', 'Article 23', 'Article 23A'],
        missed: ['Article 23B'],
        notes: [],
      });
      expect(read({ articles: '4a-6' })).toEqual({
        sections: ['Article 5', 'Article 5A', 'Article 6'],
        missed: ['Article 4A'],
        notes: [],
      });
    });

    it.each(['21b-21a', '21a-21', '6-5a'])('does not expand %s, whose ends descend', (articles) => {
      const r = extractSections(act, outline, { articles }, 'EN');
      expect(r).toMatchObject({ invalidRanges: [articles], sections: [] });
    });

    it('serves a range whose ends the body prints in another order', () => {
      const body = 'CHAPTER 2\nTwo.\nCHAPTER 1\nOne.';
      const headings = parseActStructure(body, 'markdown', 'EN');
      const r = extractSections(body, headings, { chapters: '1-2' }, 'EN');
      expect(r.matched).toEqual(['CHAPTER 2', 'CHAPTER 1']);
    });

    it('leaves out an inserted chapter standing outside the run its range names', () => {
      const titles = ['1', '2', '3', '1', '1a', '2'].map((n, i) => `CHAPTER ${n}\nRun ${i}.`);
      const body = titles.join('\n');
      const headings = parseActStructure(body, 'markdown', 'EN');
      const matched = (chapters: string) =>
        extractSections(body, headings, { chapters }, 'EN').matched;
      expect(matched('1-3')).toEqual(['CHAPTER 1', 'CHAPTER 2', 'CHAPTER 3']);
      expect(matched('1a')).toEqual(['CHAPTER 1A']);
    });

    it('counts inserted provisions toward the 500 entries a call expands', () => {
      const expand = (articles: string) => extractSections(act, outline, { articles }, 'EN');
      expect(expand('1-496').requested).toHaveLength(500);
      expect(expand('1-497')).toMatchObject({ invalidRanges: ['1-497'], sections: [] });
    });

    it.each([
      ['Article 6/7', 'Article 6/7'],
      ['Article 6 GDPR', 'Article 6 GDPR'],
      ['Article 6 of', 'Article 6 OF'],
      ['Article 5 and', 'Article 5 AND'],
      ['5 to Article', 'Article 5 TO'],
      ['Article 6(1', 'Article 6(1'],
      ['Article 6(bad)', 'Article 6(BAD)'],
      ['Article 9;', 'Article 9;'],
      ['Article 5..7', 'Article 5..7'],
      ['Article 9, §2', 'Article 9'],
    ])('reports %j as a miss, not an unreadable selector', (selector, missed) => {
      const result = read(selector);
      expect(result).toMatchObject({ sections: [], notes: [] });
      expect((result as { missed: string[] }).missed[0]).toBe(missed);
    });
  });
});

describe('a select sent as one string (#195)', () => {
  it.each<[string, SectionSelectors]>([
    ['Article 4', { articles: '4' }],
    ['Art. 4', { articles: '4' }],
    ['Articles 4', { articles: '4' }],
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
    (_label, build) =>
      expectLinearReads((n) => {
        const text = build(n);
        return () => readSelectorString(text);
      }),
    SYNC_CPU_TEST_TIMEOUT_MS,
  );
});

describe('heading title extraction: tables, amendment markers, untitled articles, and quoted classes (#263, #266, #274)', () => {
  const inBody = (lines: string[]) => `<html><body>\n${lines.join('\n')}\n</body></html>`;
  const outline = (html: string, language: EurLexLanguage = 'EN') => {
    const md = htmlToMarkdown(html);
    return {
      md,
      htmlHeadings: parseActStructure(html, 'html', language),
      mdHeadings: parseActStructure(md, 'markdown', language, html),
      mdStandalone: parseActStructure(md, 'markdown', language),
    };
  };

  describe('annex opening directly with a table (#263)', () => {
    // Mirrors 32008R0323 and 32026R2265: <p class="oj-doc-ti">ANNEX</p> followed directly by <table>.
    const TABLE_ANNEX_HTML = inBody([
      '<p class="oj-ti-art">Article 1</p>',
      '<p class="oj-normal">The goods described in column 1 of the table set out in the Annex shall be classified.</p>',
      '<p class="oj-doc-ti" id="d1e32-4-1">ANNEX</p>',
      '<table width="100%" class="oj-table">',
      '  <tbody>',
      '    <tr class="oj-table">',
      '      <td><p class="oj-tbl-hdr">Description of the goods</p></td>',
      '      <td><p class="oj-tbl-hdr">Classification (CN code)</p></td>',
      '      <td><p class="oj-tbl-hdr">Reasons</p></td>',
      '    </tr>',
      '    <tr class="oj-table">',
      '      <td><p class="oj-tbl-txt">An optical apparatus.</p></td>',
      '      <td><p class="oj-tbl-txt">9013 80 90</p></td>',
      '      <td><p class="oj-tbl-txt">Classification is determined by General Rules 1 and 6.</p></td>',
      '    </tr>',
      '  </tbody>',
      '</table>',
    ]);

    // Mirrors 32019R0631 Annex V: title paragraph sits above the table.
    const TITLED_TABLE_ANNEX_HTML = inBody([
      '<p class="oj-ti-art">Article 1</p>',
      '<p class="oj-sti-art">Subject matter</p>',
      '<p class="oj-normal">Body.</p>',
      '<p class="oj-doc-ti" id="d1e32-50-1">ANNEX V</p>',
      '<p id="d1e38-50-1" class="oj-ti-grseq-1">',
      '  <span class="oj-bold">CORRELATION TABLE</span>',
      '</p>',
      '<table width="100%" class="oj-table">',
      '  <tbody>',
      '    <tr><td><p class="oj-tbl-hdr">Old</p></td><td><p class="oj-tbl-hdr">New</p></td></tr>',
      '  </tbody>',
      '</table>',
    ]);

    it('leaves an annex opening directly with a table untitled in html, aligned Markdown, and standalone Markdown', () => {
      const { md, htmlHeadings, mdHeadings, mdStandalone } = outline(TABLE_ANNEX_HTML);
      for (const headings of [htmlHeadings, mdHeadings, mdStandalone]) {
        const annex = headings.find((h) => h.kind === 'annex');
        expect(annex).toMatchObject({ kind: 'annex', number: '', label: 'ANNEX' });
        expect(annex?.title).toBeUndefined();
      }
      // Offsets and selection stay intact.
      const htmlAnnex = htmlHeadings.find((h) => h.kind === 'annex')!;
      expect(htmlAnnex.offset).toBe(TABLE_ANNEX_HTML.indexOf('<p class="oj-doc-ti"'));
      expect(
        extractSections(TABLE_ANNEX_HTML, htmlHeadings, { annexes: 'ANNEX' }, 'EN').text,
      ).toContain('Description of the goods');
      expect(extractSections(md, mdHeadings, { annexes: 'ANNEX' }, 'EN').text).toContain(
        'Description of the goods',
      );
    });

    it('keeps the title of an annex whose title sits above its table', () => {
      const { htmlHeadings, mdHeadings, mdStandalone } = outline(TITLED_TABLE_ANNEX_HTML);
      for (const headings of [htmlHeadings, mdHeadings, mdStandalone]) {
        expect(headings.find((h) => h.kind === 'annex')).toMatchObject({
          label: 'ANNEX V',
          title: 'CORRELATION TABLE',
        });
      }
    });

    it('skips a leading modref before rejecting a table that immediately follows it (#266 + #263)', () => {
      const html = inBody([
        '<p class="title-annex-1">ANNEX</p>',
        '<p class="modref">',
        '  <a href="http://publications.europa.eu/resource/celex/32020R0001"',
        '     onclick="window.open(this.href,\'_blank\'); return false;"',
        '     title="32020R0001: REPLACED"',
        '     >▼M3</a>',
        '</p>',
        '<table class="oj-table"><tbody><tr><td><p>Col A</p></td><td><p>Col B</p></td></tr></tbody></table>',
      ]);
      const { htmlHeadings, mdHeadings, mdStandalone } = outline(html);
      for (const headings of [htmlHeadings, mdHeadings, mdStandalone]) {
        expect(headings).toHaveLength(1);
        expect(headings[0]?.label).toBe('ANNEX');
        expect(headings[0]?.title).toBeUndefined();
      }
    });
  });

  describe('amendment markers above heading titles (#266)', () => {
    const modref = (celex: string, label: string, action = 'REPLACED', tail = '') => [
      '<p class="modref">',
      `  <a href="http://publications.europa.eu/resource/celex/${celex}"`,
      '     onclick="window.open(this.href,\'_blank\'); return false;"',
      `     title="${celex}: ${action}"`,
      `     >${label}</a>${tail}`,
      '</p>',
    ];

    const LONG_TITLE =
      'Requirements for assessing the effect of unfunded credit protection for exposures to central governments and central banks, exposures to regional governments, local authorities and public sector entities, and exposures to corporates, where own estimates of LGD are used and for retail exposures';

    const MODREF_HTML = inBody([
      '<p class="title-division-1">CHAPTER 6</p>',
      ...modref('32019R0876', '▼M8'),
      '<p class="title-division-2">General requirements for own funds and eligible liabilities</p>',
      '<p class="title-division-1">Section 5</p>',
      ...modref('32010L0045', '▼M9'),
      '<p class="title-division-2">Paper invoices and electronic invoices</p>',
      '<p class="title-article-norm">Article 73</p>',
      ...modref('32019R0876', '▼M8'),
      '<div class="eli-title" id="art_73.tit_1">',
      '  <p class="stitle-article-norm">Distributions on instruments</p>',
      '</div>',
      '<p class="norm">Article 73 body.</p>',
      '<p class="title-article-norm">Article 183</p>',
      ...modref('32024R1623', '▼M17'),
      '<div class="eli-title" id="art_183.tit_1">',
      `  <p class="stitle-article-norm">${LONG_TITLE}</p>`,
      '</div>',
      '<p class="norm">Article 183 body.</p>',
      '<p class="title-article-norm">Article 15</p>',
      ...modref('32009L0162', '▼M7'),
      '<div class="norm"><span class="no-parag">1.</span><div class="norm inline-element">Electricity shall be treated as tangible property.</div></div>',
      '<p class="title-article-norm">Article 16</p>',
      ...modref('32019R2033', '▼M9', 'DELETED', ' —————'),
      '<p class="title-article-norm">Article 17</p>',
      ...modref('32013R0575R%2802%29', '▼C2', 'REPLACED'),
      ...modref('32024R1623', '►M17', 'INSERTED'),
      '<p class="stitle-article-norm">Consecutive markers skipped</p>',
      '<p class="title-annex-1">ANNEX III</p>',
      ...modref('32022L0542', '▼M28 M32'),
      '<p class="title-annex-2">LIST OF SUPPLIES OF GOODS AND SERVICES</p>',
      '<p class="title-annex-1">ANNEX X</p>',
      ...modref('12012J%2FACT', '▼A1'),
      '<p class="title-annex-2">LIST OF TRANSACTIONS COVERED BY THE DEROGATIONS</p>',
    ]);

    it('skips multi-line modref blocks across all four heading kinds, preserving >200-char untitled and untitled articles', () => {
      const { md, htmlHeadings, mdHeadings, mdStandalone } = outline(MODREF_HTML);
      const expected = [
        ['CHAPTER 6', 'General requirements for own funds and eligible liabilities'],
        ['Section 5', 'Paper invoices and electronic invoices'],
        ['Article 73', 'Distributions on instruments'],
        ['Article 183', undefined],
        ['Article 15', undefined],
        ['Article 16', undefined],
        ['Article 17', 'Consecutive markers skipped'],
        ['ANNEX III', 'LIST OF SUPPLIES OF GOODS AND SERVICES'],
        ['ANNEX X', 'LIST OF TRANSACTIONS COVERED BY THE DEROGATIONS'],
      ];
      expect(htmlHeadings.map((h) => [h.label, h.title])).toEqual(expected);
      expect(mdHeadings.map((h) => [h.label, h.title])).toEqual(expected);
      expect(mdStandalone.map((h) => [h.label, h.title])).toEqual(expected);
      // Offsets and selection remain exact.
      expect(extractSections(MODREF_HTML, htmlHeadings, { articles: '73' }, 'EN').text).toContain(
        'Article 73 body.',
      );
      expect(extractSections(md, mdHeadings, { articles: '73' }, 'EN').text).toContain(
        'Article 73 body.',
      );
    });

    it('skips bare unlinked amendment markers in standalone Markdown', () => {
      const md = [
        'CHAPTER 6',
        '',
        '▼M28 M32',
        '',
        'Special schemes',
        '',
        'Article 1',
        '',
        '►M8',
        '',
        'Scope',
        '',
        'ANNEX X',
        '',
        '▼A1',
        '',
        'Derogations',
      ].join('\n');
      expect(parseActStructure(md, 'markdown', 'EN').map((h) => [h.label, h.title])).toEqual([
        ['CHAPTER 6', 'Special schemes'],
        ['Article 1', 'Scope'],
        ['ANNEX X', 'Derogations'],
      ]);
    });
  });

  describe('articles without subtitles and treaty parenthesized subtitles (#274)', () => {
    it('classed headings take title only from subtitle classes and keep digit-leading classed subtitles', () => {
      const html = inBody([
        '<p class="title-article-norm">Article 1</p>',
        '<div class="norm"><span class="no-parag">1.</span><div class="norm inline-element">This Directive establishes VAT.</div></div>',
        '<p class="oj-ti-art">Article 2</p>',
        '<p class="oj-normal">Definitions</p>',
        // Multi-line ti-art as in 31993L0013
        '<p id="d1e196-29-1" class="ti-art">',
        '  <span class="italic">Article 3</span>',
        '</p>',
        '<p class="normal">For the purposes of this Directive:</p>',
        // Multi-line stitle-article-norm as in 02013R0575-20260101
        '<p class="title-article-norm">Article 4</p>',
        '<p class="stitle-article-norm">',
        '  <span class="italics">De minimis</span> and weighting for foreign exchange risk</p>',
        // Digit-leading classed subtitle as in 02013R0575-20260101 (35 real ones)
        '<p class="title-article-norm">Article 5</p>',
        '<div class="eli-title"><p class="stitle-article-norm">0 % available stable funding factor</p></div>',
        '<p class="norm">Body.</p>',
        '<p class="oj-ti-art">Article 6</p>',
        '<p class="oj-sti-art">100 % available stable funding factor</p>',
      ]);
      const { htmlHeadings, mdHeadings } = outline(html);
      const expected = [
        ['Article 1', undefined],
        ['Article 2', undefined],
        ['Article 3', undefined],
        ['Article 4', 'De minimis and weighting for foreign exchange risk'],
        ['Article 5', '0 % available stable funding factor'],
        ['Article 6', '100 % available stable funding factor'],
      ];
      expect(htmlHeadings.map((h) => [h.label, h.title])).toEqual(expected);
      expect(mdHeadings.map((h) => [h.label, h.title])).toEqual(expected);
    });

    it('drops parenthesized article subtitles in every language while keeping real subtitles and non-article parens', () => {
      const enHtml = inBody([
        '<p class="ti-art">Article 8</p>',
        '<p class="sti-art">',
        '  <span class="sp-normal">(ex Article 3(2) TEC)</span>',
        '</p>',
        '<p class="normal">In all its activities, the Union shall aim to eliminate inequalities.</p>',
        '<p class="ti-art">Article 1</p>',
        '<p class="sti-art">The European System of Central Banks</p>',
        '<p class="oj-doc-ti">ANNEX I</p>',
        '<p class="oj-ti-grseq-1">(Consolidated list)</p>',
      ]);
      const { htmlHeadings, mdHeadings, mdStandalone } = outline(enHtml);
      const expected = [
        ['Article 8', undefined],
        ['Article 1', 'The European System of Central Banks'],
        ['ANNEX I', '(Consolidated list)'],
      ];
      expect(htmlHeadings.map((h) => [h.label, h.title])).toEqual(expected);
      expect(mdHeadings.map((h) => [h.label, h.title])).toEqual(expected);
      expect(mdStandalone.map((h) => [h.label, h.title])).toEqual(expected);

      const deHtml = inBody([
        '<p class="ti-art">Artikel 8</p>',
        '<p class="sti-art">(ex-Artikel 3 Absatz 2 EGV)</p>',
        '<p class="ti-art">Artikel 1</p>',
        '<p class="sti-art">Das Europäische System der Zentralbanken</p>',
      ]);
      expect(outline(deHtml, 'DE').htmlHeadings.map((h) => [h.label, h.title])).toEqual([
        ['Article 8', undefined],
        ['Article 1', 'Das Europäische System der Zentralbanken'],
      ]);
    });

    it('aligns Markdown title verdicts past a TOC table whose cells repeat real heading numbers (12016E/TXT DE)', () => {
      const deHtml = inBody([
        '<table><tbody>',
        '  <tr><td><p>Kapitel 1</p></td><td><p>Die Organe</p></td></tr>',
        '  <tr><td><p>Artikel 236</p></td><td><p>153</p></td></tr>',
        '</tbody></table>',
        '<p class="ti-section-1">KAPITEL 1</p>',
        '<p class="ti-section-2">DIE ORGANE</p>',
        '<p id="d1e7709-1-1" class="ti-art">Artikel 236</p>',
        '<p class="normal">Der Europäische Rat erlässt mit qualifizierter Mehrheit</p>',
        '<table><tbody><tr><td><p>a)</p></td><td><p>einen Beschluss;</p></td></tr></tbody></table>',
      ]);
      const { htmlHeadings, mdHeadings } = outline(deHtml, 'DE');
      const expected = [
        ['CHAPTER 1', 'DIE ORGANE'],
        ['Article 236', undefined],
      ];
      expect(htmlHeadings.map((h) => [h.label, h.title])).toEqual(expected);
      expect(mdHeadings.map((h) => [h.label, h.title])).toEqual(expected);
    });

    it('unclassed article headings keep real subtitles and reject body lines (leading digit/( or trailing . : ; ,)', () => {
      const html = inBody([
        '<p>Article 1</p>',
        '<p>Scope and aim</p>',
        '<p>1. Body text.</p>',
        '<p class="normal">Article 2</p>',
        '<p class="normal">For the purposes of this Directive:</p>',
        '<p>Article 3</p>',
        '<p>1. Member States shall ensure</p>',
        '<p>Article 4</p>',
        '<p>(ex Article 6 TEC)</p>',
        '<p>Article 5</p>',
        '<p>This Directive is addressed to the Member States.</p>',
        '<p>Article 6</p>',
        '<p>The following rules apply;</p>',
        '<p>Article 7</p>',
        '<p>Without prejudice to national law,</p>',
        '<p>Article 8</p>',
        '<p>&quot;Mere conduit&quot;</p>',
      ]);
      const { htmlHeadings, mdHeadings, mdStandalone } = outline(html);
      const expected = [
        ['Article 1', 'Scope and aim'],
        ['Article 2', undefined],
        ['Article 3', undefined],
        ['Article 4', undefined],
        ['Article 5', undefined],
        ['Article 6', undefined],
        ['Article 7', undefined],
        ['Article 8', '"Mere conduit"'],
      ];
      expect(htmlHeadings.map((h) => [h.label, h.title])).toEqual(expected);
      expect(mdHeadings.map((h) => [h.label, h.title])).toEqual(expected);
      expect(mdStandalone.map((h) => [h.label, h.title])).toEqual(expected);
    });

    it('leaves Formex XML article subtitles unchanged', () => {
      const xml =
        '<ACT><ENACTING.TERMS><ARTICLE IDENTIFIER="001"><TI.ART>Article 1</TI.ART><STI.ART>(ex Article 6 TEC)</STI.ART></ARTICLE><ARTICLE IDENTIFIER="002"><TI.ART>Article 2</TI.ART><ALINEA>Body.</ALINEA></ARTICLE></ENACTING.TERMS></ACT>';
      expect(parseActStructure(xml, 'xml', 'EN').map((h) => [h.label, h.title])).toEqual([
        ['Article 1', '(ex Article 6 TEC)'],
        ['Article 2', undefined],
      ]);
    });
  });

  describe('quoted articles outside tables (title-article-quoted)', () => {
    // Mirrors 02013R0575-20260101 Articles 50a–50d placed in div.grid-list-column-2 outside <table>.
    const QUOTED_HTML = inBody([
      '<p class="title-article-norm">Article 520</p>',
      '<div class="eli-title"><p class="stitle-article-norm">Amendment of Regulation (EU) No 648/2012</p></div>',
      '<div class="grid-list-column-2">',
      '  <p class="norm">the following Chapter is added in Title IV:</p>',
      '  <p class="title-article-quoted">Article 50a</p>',
      '  <p class="stitle-article-quoted">Calculation of K<span class="subscript">CCP</span></p>',
      '  <p class="norm">Quoted 50a body.</p>',
      '  <p class="title-article-quoted">',
      '    <span>Article 50b</span>',
      '  </p>',
      '  <p class="stitle-article-quoted">General rules</p>',
      '  <p class="norm">Quoted 50b body.</p>',
      '</div>',
      '<p class="norm">Own Article 520 tail.</p>',
      '<p class="title-article-norm">Article 521</p>',
      '<div class="eli-title"><p class="stitle-article-norm">Entry into force</p></div>',
      '<p class="norm">Body 521.</p>',
    ]);

    it('excludes title-article-quoted from html and aligned Markdown outlines, keeping enclosing article spans whole', () => {
      const { md, htmlHeadings, mdHeadings } = outline(QUOTED_HTML);
      const expected = [
        ['Article 520', 'Amendment of Regulation (EU) No 648/2012'],
        ['Article 521', 'Entry into force'],
      ];
      expect(htmlHeadings.map((h) => [h.label, h.title])).toEqual(expected);
      expect(mdHeadings.map((h) => [h.label, h.title])).toEqual(expected);

      for (const [content, headings] of [
        [QUOTED_HTML, htmlHeadings],
        [md, mdHeadings],
      ] as const) {
        const own = extractSections(content, headings, { articles: '520' }, 'EN');
        expect(own.matched).toEqual(['Article 520']);
        expect(own.text).toContain('Quoted 50a body.');
        expect(own.text).toContain('Own Article 520 tail.');
        expect(own.text).not.toContain('Body 521.');
        expect(extractSections(content, headings, { articles: '50a,50b' }, 'EN').missed).toEqual([
          'Article 50A',
          'Article 50B',
        ]);
      }
    });
  });

  describe('linear-time bounds on new paragraph and modref scanners', () => {
    const fill = (unit: string, n: number) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);

    it.each<[string, (n: number) => [string, ContentFormat]]>([
      [
        'unclosed <p class="modref openers',
        (n) => [`<p>Article 1</p>\n${fill('<p class="modref ', n)}`, 'html'],
      ],
      [
        'repeated modref paragraphs',
        (n) => [`<p>Article 1</p>\n${fill('<p class="modref">▼M8</p>\n', n)}<p>Title</p>`, 'html'],
      ],
      [
        'one unclosed <p with repeated class=',
        (n) => [`<p>Article 1</p>\n<p ${fill('class= ', n)}`, 'html'],
      ],
      [
        'one long line ending in newline (html)',
        (n) => [`<p>Article 1</p>\n<p>${'a'.repeat(n)}\n</p>`, 'html'],
      ],
      [
        'repeated CRLF blank lines (html)',
        (n) => [`<p>Article 1</p>\n${fill('  \r\n', n)}<p>Title</p>`, 'html'],
      ],
      ['unclosed Markdown modref link', (n) => [`Article 1\n\n[▼M8](${'a'.repeat(n)}`, 'markdown']],
      ['repeated Markdown modref tokens', (n) => [`Article 1\n\n▼${fill('M1 ', n)}!`, 'markdown']],
      [
        'repeated CRLF blank lines (markdown)',
        (n) => [`Article 1\n\n${fill('  \r\n', n)}Title`, 'markdown'],
      ],
      [
        'one long line ending in newline (markdown)',
        (n) => [`Article 1\n\n${'a'.repeat(n)}\n`, 'markdown'],
      ],
    ])(
      'stays linear on %s',
      (_label, build) =>
        expectLinearReads((n) => {
          const [content, format] = build(n);
          return () => parseActStructure(content, format, 'EN');
        }),
      SYNC_CPU_TEST_TIMEOUT_MS,
    );
  });
});

describe('subdivision IDs, inserted articles, lettered divisions, and two-line headings (#270, #271, #272)', () => {
  const inBody = (lines: string[]) => `<html><body>\n${lines.join('\n')}\n</body></html>`;
  const outline = (html: string, language: EurLexLanguage = 'EN') => {
    const md = htmlToMarkdown(html);
    return {
      md,
      htmlHeadings: parseActStructure(html, 'html', language),
      mdHeadings: parseActStructure(md, 'markdown', language, html),
      mdStandalone: parseActStructure(md, 'markdown', language),
    };
  };

  describe('inserted articles and HTML subdivision IDs (#270)', () => {
    // Mirrors 02013R0575-20260626 (CRR) two-letter articles and 02006L0112-20250414 (VAT) 369za–369zc.
    const TWO_LETTER_HTML = inBody([
      '<div class="eli-subdivision" id="art_325z">',
      '  <p class="title-article-norm">Article 325z</p>',
      '  <div class="eli-title" id="art_325z.tit_1"><p class="stitle-article-norm">Jump-to-default amounts</p></div>',
      '  <p class="norm">Body 325z.</p>',
      '</div>',
      '<div class="eli-subdivision" id="art_325aa">',
      '  <p class="title-article-norm">Article 325aa</p>',
      '  <div class="eli-title" id="art_325aa.tit_1"><p class="stitle-article-norm">Calculation of the own funds requirement</p></div>',
      '  <p class="norm">Body 325aa.</p>',
      '</div>',
      '<div id="prt_III.tis_IV.cpt_1A.sct_5.sbs_3">',
      '  <p class="title-division-1"><span class="expanded">Subsection 3</span></p>',
      '  <div class="eli-subdivision" id="art_325az">',
      '    <p class="title-article-norm">Article 325az</p>',
      '    <div class="eli-title" id="art_325az.tit_1"><p class="stitle-article-norm">Internal model approach</p></div>',
      '    <p class="norm">Body 325az.</p>',
      '  </div>',
      '</div>',
      '<div class="eli-subdivision" id="art_369za">',
      '  <p class="title-article-norm">Article 369za</p>',
      '  <p class="norm">By way of derogation from Article 94(2), Member States may provide.</p>',
      '</div>',
    ]);

    const TWO_LETTER_XML = [
      '<ACT><ENACTING.TERMS>',
      '<ARTICLE IDENTIFIER="325Z"><TI.ART>Article 325z</TI.ART><STI.ART>Jump-to-default amounts</STI.ART><ALINEA>Body 325z.</ALINEA></ARTICLE>',
      '<ARTICLE IDENTIFIER="325AA"><TI.ART>Article 325aa</TI.ART><STI.ART>Calculation of the own funds requirement</STI.ART><ALINEA>Body 325aa.</ALINEA></ARTICLE>',
      '<ARTICLE IDENTIFIER="325AZ"><TI.ART>Article 325az</TI.ART><STI.ART>Internal model approach</STI.ART><ALINEA>Body 325az.</ALINEA></ARTICLE>',
      '<ARTICLE><TI.ART>Article 369za</TI.ART><ALINEA>Body 369za.</ALINEA></ARTICLE>',
      '</ENACTING.TERMS></ACT>',
    ].join('');

    it('outlines and selects two-letter articles in html, aligned Markdown, standalone Markdown, and xml', () => {
      const { md, htmlHeadings, mdHeadings, mdStandalone } = outline(TWO_LETTER_HTML);
      const expected = [
        ['Article 325Z', 'Jump-to-default amounts'],
        ['Article 325AA', 'Calculation of the own funds requirement'],
        ['Article 325AZ', 'Internal model approach'],
        ['Article 369ZA', undefined],
      ];
      expect(htmlHeadings.map((h) => [h.label, h.title])).toEqual(expected);
      expect(mdHeadings.map((h) => [h.label, h.title])).toEqual(expected);
      expect(mdStandalone.map((h) => [h.label, h.title])).toEqual(expected);

      const xmlHeadings = parseActStructure(TWO_LETTER_XML, 'xml', 'EN');
      expect(xmlHeadings.map((h) => [h.label, h.title])).toEqual(expected);

      for (const [content, headings] of [
        [TWO_LETTER_HTML, htmlHeadings],
        [md, mdHeadings],
        [TWO_LETTER_XML, xmlHeadings],
      ] as const) {
        const z = extractSections(content, headings, { articles: '325z' }, 'EN');
        expect(z.matched).toEqual(['Article 325Z']);
        expect(z.text).toContain('Body 325z.');
        expect(z.text).not.toContain('Body 325aa.');

        const az = extractSections(content, headings, { articles: '325az,369za' }, 'EN');
        expect(az).toMatchObject({
          matched: ['Article 325AZ', 'Article 369ZA'],
          missed: [],
        });
        expect(az.text).toContain('Body 325az.');
      }
    });

    it.each<[EurLexLanguage, string, string, string[], string[]]>([
      [
        'FR',
        '<p class="title-article-norm">Article 21</p>',
        '<p class="title-article-norm">Article\u00a021\u00a0<span class="norm">bis</span>\n</p>',
        ['21a', '21 bis', '21bis', 'Article 21 bis', '21  BIS'],
        ['21'],
      ],
      [
        'ES',
        '<p class="title-article-norm">Artículo 21</p>',
        '<p class="title-article-norm">Artículo 21 <span class="norm">bis</span>\n</p>',
        ['21a', '21 bis', 'Artículo 21 bis'],
        ['21'],
      ],
      [
        'IT',
        '<p class="title-article-norm">Articolo 21</p>',
        '<p class="title-article-norm">Articolo 21\u00a0<span class="norm">bis</span>\n</p>',
        ['21a', '21 bis', 'Articolo 21 bis'],
        ['21'],
      ],
      [
        'NL',
        '<p class="title-article-norm">Artikel 21</p>',
        '<p class="title-article-norm">Artikel\u00a021\u00a0bis</p>',
        ['21a', '21 bis', 'Artikel 21 bis'],
        ['21'],
      ],
      [
        'PT',
        '<p class="title-article-norm">Artigo 21.<span class="superscript">o</span>\n</p>',
        '<p class="title-article-norm">Artigo 21.<span class="superscript">o</span>-A</p>',
        ['21a', '21.o-A', '21.º-A', 'Artigo 21.o-A'],
        ['21'],
      ],
      [
        'HR',
        '<p class="title-article-norm">Članak 21.</p>',
        '<p class="title-article-norm">Članak\u00a021.a</p>',
        ['21a', '21.a', 'Članak 21.a'],
        ['21'],
      ],
      [
        'FI',
        '<p class="title-article-norm">21 artikla</p>',
        '<p class="title-article-norm">21\u00a0a artikla</p>',
        ['21a', '21 a', '21 a artikla'],
        ['21'],
      ],
      [
        'LV',
        '<p class="title-article-norm">21. pants</p>',
        '<p class="title-article-norm">21.a\u00a0pants</p>',
        ['21a', '21.a', '21.a pants'],
        ['21'],
      ],
      [
        'EL',
        '<p class="title-article-norm">Άρθρο 21</p>',
        '<p class="title-article-norm">Άρθρο 21α</p>',
        ['21a', '21α', 'Άρθρο 21α'],
        ['21'],
      ],
      [
        'BG',
        '<p class="title-article-norm">Член 21</p>',
        '<p class="title-article-norm">Член 21а</p>',
        ['21a', '21а', 'Член 21а'],
        ['21'],
      ],
    ])(
      '%s: outlines inserted article via subdivision ID and selects by neutral or printed number in html and aligned Markdown',
      (language, p21, p21a, selectorsFor21a, selectorsFor21) => {
        const html = inBody([
          '<div class="eli-subdivision" id="art_21">',
          `  ${p21}`,
          '  <div class="eli-title" id="art_21.tit_1"><p class="stitle-article-norm">Base title</p></div>',
          '  <p class="norm">Body twenty-one.</p>',
          '</div>',
          '<div class="eli-subdivision" id="art_21a">',
          `  ${p21a}`,
          '  <div class="eli-title" id="art_21a.tit_1"><p class="stitle-article-norm">Inserted title</p></div>',
          '  <p class="norm">Body twenty-one-a.</p>',
          '</div>',
        ]);
        const { md, htmlHeadings, mdHeadings } = outline(html, language);
        const expected = [
          ['Article 21', 'Base title'],
          ['Article 21A', 'Inserted title'],
        ];
        expect(htmlHeadings.map((h) => [h.label, h.title])).toEqual(expected);
        expect(mdHeadings.map((h) => [h.label, h.title])).toEqual(expected);

        for (const [content, headings] of [
          [html, htmlHeadings],
          [md, mdHeadings],
        ] as const) {
          for (const sel of selectorsFor21) {
            const base = extractSections(content, headings, { articles: sel }, language);
            expect(base.matched).toEqual(['Article 21']);
            expect(base.text).toContain('Body twenty-one.');
            expect(base.text).not.toContain('Body twenty-one-a.');
          }
          for (const sel of selectorsFor21a) {
            const ins = extractSections(content, headings, { articles: sel }, language);
            expect(ins.matched).toEqual(['Article 21A']);
            expect(ins.missed).toEqual([]);
            expect(ins.text).toContain('Body twenty-one-a.');
            expect(ins.text).not.toContain('Body twenty-one.');
          }
        }
      },
    );

    it('PT: handles multi-line Artigo 8.o / A without duplicating Article 8 or capturing "A" as title', () => {
      const html = inBody([
        '<div class="eli-subdivision" id="art_8">',
        '  <p class="title-article-norm">Artigo 8.<span class="superscript">o</span></p>',
        '  <div class="eli-title" id="art_8.tit_1"><p class="stitle-article-norm">Autorização</p></div>',
        '  <p class="norm">Body eight.</p>',
        '</div>',
        '<div class="eli-subdivision" id="art_8a">',
        '  <p class="title-article-norm">Artigo 8.<span class="superscript">o</span>',
        '     <span class="italics">A</span>',
        '  </p>',
        '  <div class="eli-title" id="art_8a.tit_1"><p class="stitle-article-norm">Requisitos específicos</p></div>',
        '  <p class="norm">Body eight-a.</p>',
        '</div>',
      ]);
      const { md, htmlHeadings, mdHeadings } = outline(html, 'PT');
      const expected = [
        ['Article 8', 'Autorização'],
        ['Article 8A', 'Requisitos específicos'],
      ];
      expect(htmlHeadings.map((h) => [h.label, h.title])).toEqual(expected);
      expect(mdHeadings.map((h) => [h.label, h.title])).toEqual(expected);

      for (const [content, headings] of [
        [html, htmlHeadings],
        [md, mdHeadings],
      ] as const) {
        expect(extractSections(content, headings, { articles: '8.o A' }, 'PT').matched).toEqual([
          'Article 8A',
        ]);
        expect(extractSections(content, headings, { articles: '8a' }, 'PT').matched).toEqual([
          'Article 8A',
        ]);
      }
    });

    it('GA: outlines mixed "Airteagal" and "Article" headings in Irish consolidated texts via subdivision IDs', () => {
      const html = inBody([
        '<div class="eli-subdivision" id="art_1">',
        '  <p class="title-article-norm">Airteagal 1</p>',
        '  <div class="eli-title" id="art_1.tit_1"><p class="stitle-article-norm">Ábhar</p></div>',
        '  <p class="norm">Body one.</p>',
        '</div>',
        '<div class="eli-subdivision" id="art_2">',
        '  <p class="title-article-norm">Article 2</p>',
        '  <div class="eli-title" id="art_2.tit_1"><p class="stitle-article-norm">Scope</p></div>',
        '  <p class="norm">Body two.</p>',
        '</div>',
        '<div class="eli-subdivision" id="art_21a">',
        '  <p class="title-article-norm">Airteagal 21a</p>',
        '  <div class="eli-title" id="art_21a.tit_1"><p class="stitle-article-norm">Formheas</p></div>',
        '  <p class="norm">Body 21a.</p>',
        '</div>',
      ]);
      const { htmlHeadings, mdHeadings } = outline(html, 'GA');
      const expected = [
        ['Article 1', 'Ábhar'],
        ['Article 2', 'Scope'],
        ['Article 21A', 'Formheas'],
      ];
      expect(htmlHeadings.map((h) => [h.label, h.title])).toEqual(expected);
      expect(mdHeadings.map((h) => [h.label, h.title])).toEqual(expected);
    });

    it('xml: selects FR inserted article by neutral "21a" and printed "21 bis" / "21 ter"', () => {
      const xml = [
        '<ACT><ENACTING.TERMS>',
        '<ARTICLE IDENTIFIER="021"><TI.ART>Article 21</TI.ART><ALINEA>Base 21.</ALINEA></ARTICLE>',
        '<ARTICLE IDENTIFIER="021A"><TI.ART>Article\u00a021\u00a0<HT TYPE="NORMAL">bis</HT></TI.ART><STI.ART>Approbation</STI.ART><ALINEA>Inserted 21a.</ALINEA></ARTICLE>',
        '<ARTICLE IDENTIFIER="021B"><TI.ART>Article\u00a021\u00a0<HT TYPE="NORMAL">ter</HT></TI.ART><ALINEA>Inserted 21b.</ALINEA></ARTICLE>',
        '</ENACTING.TERMS></ACT>',
      ].join('');
      const headings = parseActStructure(xml, 'xml', 'FR');
      expect(headings.map((h) => [h.label, h.title])).toEqual([
        ['Article 21', undefined],
        ['Article 21A', 'Approbation'],
        ['Article 21B', undefined],
      ]);
      expect(extractSections(xml, headings, { articles: '21a' }, 'FR').matched).toEqual([
        'Article 21A',
      ]);
      expect(extractSections(xml, headings, { articles: '21 bis, 21 ter' }, 'FR')).toMatchObject({
        matched: ['Article 21A', 'Article 21B'],
        missed: [],
      });
      const only21 = extractSections(xml, headings, { articles: '21' }, 'FR');
      expect(only21.text).toContain('Base 21.');
      expect(only21.text).not.toContain('Inserted 21a.');
    });

    it('HTML subdivision IDs: normalizes Greek Ι/Χ, preserves duplicate IDs, ignores sub-divs, tables, and annex interiors', () => {
      const html = inBody([
        '<div id="cpt_ΙV">',
        '  <p class="oj-ti-section-1">ΚΕΦΑΛΑΙΟ ΙV</p>',
        '  <div id="tis_VII.cpt_3.sct_I"><p class="title-division-1">Τμήμα I</p><p class="title-division-2">First</p></div>',
        '  <div id="tis_VII.cpt_3.sct_I"><p class="title-division-1">Τμήμα I</p><p class="title-division-2">Second</p></div>',
        '  <div class="eli-subdivision" id="art_1">',
        '    <p class="title-article-norm">Άρθρο 1</p>',
        '    <div class="eli-title" id="art_1.tit_1"><p class="stitle-article-norm">Scope</p></div>',
        '    <div id="art_1.par_1"><p class="norm">Paragraph 1.</p></div>',
        '    <table><tr><td><div id="art_99"><p class="title-article-norm">Άρθρο 99</p></div></td></tr></table>',
        '  </div>',
        '</div>',
        '<div id="cpt_ΧΙ"><p class="oj-ti-section-1">ΚΕΦΑΛΑΙΟ ΧΙ</p></div>',
        '<div id="anx_I"><p class="oj-doc-ti">ΠΑΡΑΡΤΗΜΑ Ι</p><div id="art_50"><p class="title-article-norm">Άρθρο 50</p></div></div>',
      ]);
      const { htmlHeadings, mdHeadings } = outline(html, 'EL');
      const expected = [
        ['CHAPTER IV', undefined],
        ['Section I', 'First'],
        ['Section I', 'Second'],
        ['Article 1', 'Scope'],
        ['CHAPTER XI', undefined],
        ['ANNEX I', undefined],
      ];
      expect(htmlHeadings.map((h) => [h.label, h.title])).toEqual(expected);
      expect(mdHeadings.map((h) => [h.label, h.title])).toEqual(expected);
    });

    it.each<[string, SectionSelectors]>([
      ['Article 21 bis', { articles: '21 bis' }],
      ['Article 21, 21 bis', { articles: '21,21 bis' }],
      ['21 bis, Article 21 ter', { articles: '21 bis,21 ter' }],
      ['21 a artikla', { articles: '21 a' }],
      ['Artigo 8.o A', { articles: '8.o A' }],
      ['CHAPITRE 1 BIS', { chapters: '1 BIS' }],
      ['Annex III A', { annexes: 'III A' }],
    ])('readSelectorString reads multi-word number %j as %j', (text, expected) => {
      expect(readSelectorString(text)).toEqual(expected);
    });

    it.each([
      ['kindless multi-word number', '21 bis'],
      ['kindless lettered number', '21 a'],
      ['kindless list with multi-word number', '1, 21 bis'],
      ['trailing prose', 'Article 4 of the Regulation'],
      ['three number words', 'Article 21 bis ter'],
      ['two bare numbers without comma', 'Article 1 2'],
      ['kind word in middle', '21 Article bis'],
      ['non-numeric multi-word tail', 'Article 21, of the'],
      ['colon before title', 'Article 32: Security'],
    ])('readSelectorString still rejects %s (%j)', (_label, text) => {
      expect(readSelectorString(text)).toBeUndefined();
    });
  });

  describe('lettered chapters, sections, and annexes (#271)', () => {
    // Mirrors 32006R1013 EN with nested anx_III.anx_IIIA / anx_III.anx_IIIB / anx_IV.anx_IVA.
    const WASTE_ANNEXES_EN = inBody([
      '<div class="eli-subdivision" id="art_1"><p class="oj-ti-art">Article 1</p><p class="oj-normal">Body.</p></div>',
      '<div class="eli-container" id="anx_IA"><p class="oj-doc-ti">ANNEX\u00a0IA</p><p class="oj-normal">Form IA.</p></div>',
      '<div class="eli-container" id="anx_IB"><p class="oj-doc-ti">ANNEX\u00a0IB</p><p class="oj-normal">Form IB.</p></div>',
      '<div class="eli-container" id="anx_IC"><p class="oj-doc-ti">ANNEX\u00a0IC</p><p class="oj-doc-ti">SPECIFIC INSTRUCTIONS</p></div>',
      '<div class="eli-container" id="anx_II"><p class="oj-doc-ti">ANNEX\u00a0II</p><p class="oj-normal">Annex II.</p></div>',
      '<div class="eli-container" id="anx_III">',
      '  <p class="oj-doc-ti">ANNEX\u00a0III</p>',
      '  <p class="oj-doc-ti">LIST OF WASTES</p>',
      '  <p class="oj-normal">Green listed waste body.</p>',
      '  <div class="eli-container" id="anx_III.anx_IIIA">',
      '    <p class="oj-doc-ti">ANNEX\u00a0IIIA</p>',
      '    <p class="oj-doc-ti">MIXTURES OF WASTES</p>',
      '    <p class="oj-normal">Mixtures body.</p>',
      '  </div>',
      '  <div class="eli-container" id="anx_III.anx_IIIB">',
      '    <p class="oj-doc-ti">ANNEX\u00a0IIIB</p>',
      '    <p class="oj-doc-ti">ADDITIONAL GREEN LISTED WASTE</p>',
      '  </div>',
      '</div>',
      '<div class="eli-container" id="anx_IV">',
      '  <p class="oj-doc-ti">ANNEX\u00a0IV</p>',
      '  <p class="oj-normal">Amber list.</p>',
      '  <div class="eli-container" id="anx_IV.anx_IVA">',
      '    <p class="oj-doc-ti">ANNEX\u00a0IVA</p>',
      '    <p class="oj-doc-ti">WASTE LISTED IN ANNEX III</p>',
      '  </div>',
      '</div>',
      '<div class="eli-container" id="anx_V"><p class="oj-doc-ti">ANNEX V</p></div>',
    ]);

    it('outlines nested lettered annexes and stops ANNEX III where ANNEX IIIA opens', () => {
      const { md, htmlHeadings, mdHeadings, mdStandalone } = outline(WASTE_ANNEXES_EN);
      const expectedAnnexes = [
        'ANNEX IA',
        'ANNEX IB',
        'ANNEX IC',
        'ANNEX II',
        'ANNEX III',
        'ANNEX IIIA',
        'ANNEX IIIB',
        'ANNEX IV',
        'ANNEX IVA',
        'ANNEX V',
      ];
      for (const headings of [htmlHeadings, mdHeadings, mdStandalone]) {
        expect(headings.filter((h) => h.kind === 'annex').map((h) => h.label)).toEqual(
          expectedAnnexes,
        );
      }
      for (const [content, headings] of [
        [WASTE_ANNEXES_EN, htmlHeadings],
        [md, mdHeadings],
      ] as const) {
        const a3 = extractSections(content, headings, { annexes: 'III' }, 'EN');
        expect(a3.matched).toEqual(['ANNEX III']);
        expect(a3.text).toContain('Green listed waste body.');
        expect(a3.text).not.toContain('ANNEX\u00a0IIIA');
        expect(a3.text).not.toContain('Mixtures body.');

        const a3a = extractSections(content, headings, { annexes: 'IIIA' }, 'EN');
        expect(a3a.matched).toEqual(['ANNEX IIIA']);
        expect(a3a.text).toContain('Mixtures body.');
        expect(a3a.text).not.toContain('ADDITIONAL GREEN LISTED WASTE');
      }
    });

    it('EL text fallback (0 anx_ IDs): detects all 14 Greek 32006R1013 lettered annexes', () => {
      const elHtml = inBody([
        '<p class="oj-ti-art">Άρθρο 1</p>',
        '<p class="oj-doc-ti">ΠΑΡΑΡΤΗΜΑ ΙΑ</p>',
        '<p class="oj-doc-ti">ΠΑΡΑΡΤΗΜΑ IB</p>',
        '<p class="oj-doc-ti">ΠΑΡΑΡΤΗΜΑ ΙΓ</p>',
        '<p class="oj-doc-ti">ΠΑΡΑΡΤΗΜΑ ΙΙ</p>',
        '<p class="oj-doc-ti">ΠΑΡΑΡΤΗΜΑ III</p>',
        '<p class="oj-doc-ti">ΠΑΡΑΡΤΗΜΑ IΙΙΑ</p>',
        '<p class="oj-doc-ti">ΠΑΡΑΡΤΗΜΑ ΙΙΙΒ</p>',
        '<p class="oj-doc-ti">ΠΑΡΑΡΤΗΜΑ IV</p>',
        '<p class="oj-doc-ti">ΠΑΡΑΡΤΗΜΑ IVA</p>',
        '<p class="oj-doc-ti">ΠΑΡΑΡΤΗΜΑ V</p>',
        '<p class="oj-doc-ti">ΠΑΡΑΡΤΗΜΑ VI</p>',
        '<p class="oj-doc-ti">ΠΑΡΑΡΤΗΜΑ VII</p>',
        '<p class="oj-doc-ti">ΠΑΡΑΡΤΗΜΑ VIII</p>',
        '<p class="oj-doc-ti">ΠΑΡΑΡΤΗΜΑ ΙΧ</p>',
      ]);
      const { htmlHeadings, mdHeadings, mdStandalone } = outline(elHtml, 'EL');
      for (const headings of [htmlHeadings, mdHeadings, mdStandalone]) {
        expect(headings.filter((h) => h.kind === 'annex')).toHaveLength(14);
      }
    });

    it('outlines lettered chapters (CHAPTER 5a, 1a, 1b) and stops CHAPTER 5 before 5a across html, Markdown, and xml', () => {
      const html = inBody([
        '<div id="cpt_5">',
        '  <p class="title-division-1">CHAPTER 5</p>',
        '  <p class="title-division-2">Own funds</p>',
        '  <p class="norm">Body chapter 5.</p>',
        '</div>',
        '<div id="cpt_5A">',
        '  <p class="title-division-1">CHAPTER 5a</p>',
        '  <p class="title-division-2">Eligible liabilities</p>',
        '  <p class="norm">Body chapter 5a.</p>',
        '</div>',
      ]);
      const xml = [
        '<ACT><ENACTING.TERMS>',
        '<DIVISION><TITLE><TI><P><HT TYPE="ITALIC">CHAPTER 5</HT></P></TI><STI><P>Own funds</P></STI></TITLE><ARTICLE IDENTIFIER="072"><TI.ART>Article 72</TI.ART><ALINEA>Body chapter 5.</ALINEA></ARTICLE></DIVISION>',
        '<DIVISION><TITLE><TI><P><HT TYPE="ITALIC">CHAPTER 5a</HT></P></TI><STI><P><HT TYPE="BOLD"><HT TYPE="ITALIC">Eligible liabilities</HT></HT></P></STI></TITLE><ARTICLE IDENTIFIER="072A"><TI.ART>Article 72a</TI.ART><ALINEA>Body chapter 5a.</ALINEA></ARTICLE></DIVISION>',
        '<DIVISION><TITLE><TI><P><HT TYPE="ITALIC">CHAPTER 1a</HT></P></TI><STI><P>Alternative standardised approach</P></STI></TITLE></DIVISION>',
        '<DIVISION><TITLE><TI><P><HT TYPE="ITALIC">CHAPTER 1b</HT></P></TI><STI><P>Alternative internal model approach</P></STI></TITLE></DIVISION>',
        '</ENACTING.TERMS></ACT>',
      ].join('');

      const { md, htmlHeadings, mdHeadings, mdStandalone } = outline(html);
      for (const headings of [htmlHeadings, mdHeadings, mdStandalone]) {
        expect(headings.map((h) => [h.label, h.title])).toEqual([
          ['CHAPTER 5', 'Own funds'],
          ['CHAPTER 5A', 'Eligible liabilities'],
        ]);
      }
      const xmlChapters = parseActStructure(xml, 'xml', 'EN').filter((h) => h.kind === 'chapter');
      expect(xmlChapters.map((h) => [h.label, h.title])).toEqual([
        ['CHAPTER 5', 'Own funds'],
        ['CHAPTER 5A', 'Eligible liabilities'],
        ['CHAPTER 1A', 'Alternative standardised approach'],
        ['CHAPTER 1B', 'Alternative internal model approach'],
      ]);

      for (const [content, headings] of [
        [html, htmlHeadings],
        [md, mdHeadings],
        [xml, parseActStructure(xml, 'xml', 'EN')],
      ] as const) {
        const c5 = extractSections(content, headings, { chapters: '5' }, 'EN');
        expect(c5.matched).toEqual(['CHAPTER 5']);
        expect(c5.text).toContain('Body chapter 5.');
        expect(c5.text).not.toContain('Body chapter 5a.');

        const c5a = extractSections(content, headings, { chapters: '5a' }, 'EN');
        expect(c5a.matched).toEqual(['CHAPTER 5A']);
        expect(c5a.text).toContain('Body chapter 5a.');
      }
    });

    it('outlines Section 2a while ignoring TOC table rows, and does not misparse FR CHAPITRE 1 BIS as CHAPTER 1 titled "BIS"', () => {
      const vatHtml = inBody([
        '<table><tr><td><p class="toc-item">Section 2a —</p></td><td><p class="toc-item">Exceptional situations</p></td></tr></table>',
        '<div id="tis_VIII.cpt_2.sct_2A">',
        '  <p class="title-division-1">Section 2a</p>',
        '  <p class="title-division-2">Exceptional situations</p>',
        '</div>',
        '<div id="tis_XI.cpt_4.sct_2A">',
        '  <p class="title-division-1">Section 2a</p>',
        '  <p class="title-division-2">General obligations</p>',
        '</div>',
      ]);
      const vat = outline(vatHtml);
      expect(vat.htmlHeadings.map((h) => [h.label, h.title])).toEqual([
        ['Section 2A', 'Exceptional situations'],
        ['Section 2A', 'General obligations'],
      ]);
      expect(vat.mdHeadings.map((h) => [h.label, h.title])).toEqual([
        ['Section 2A', 'Exceptional situations'],
        ['Section 2A', 'General obligations'],
      ]);

      const frHtml = inBody([
        '<div id="tis_XI.cpt_1"><p class="title-division-1"><span class="italics">CHAPITRE 1</span></p><p class="title-division-2">Dispositions</p></div>',
        '<div id="tis_XI.cpt_1BIS"><p class="title-division-1"><span class="italics">CHAPITRE 1</span> BIS</p><p class="title-division-2">Compagnies financières</p></div>',
      ]);
      const fr = outline(frHtml, 'FR');
      const frXml =
        '<ACT><ENACTING.TERMS><DIVISION><TITLE><TI><P><HT TYPE="ITALIC">CHAPITRE 1</HT></P></TI><STI><P>Dispositions</P></STI></TITLE></DIVISION><DIVISION><TITLE><TI><P><HT TYPE="ITALIC">CHAPITRE 1</HT> BIS</P></TI><STI><P>Compagnies financières</P></STI></TITLE></DIVISION></ENACTING.TERMS></ACT>';
      const expectedFr = [
        ['CHAPTER 1', 'Dispositions'],
        ['CHAPTER 1BIS', 'Compagnies financières'],
      ];
      expect(fr.htmlHeadings.map((h) => [h.label, h.title])).toEqual(expectedFr);
      expect(fr.mdHeadings.map((h) => [h.label, h.title])).toEqual(expectedFr);
      expect(fr.mdStandalone.map((h) => [h.label, h.title])).toEqual(expectedFr);
      expect(parseActStructure(frXml, 'xml', 'FR').map((h) => [h.label, h.title])).toEqual(
        expectedFr,
      );
      expect(extractSections(frHtml, fr.htmlHeadings, { chapters: '1 BIS' }, 'FR').matched).toEqual(
        ['CHAPTER 1BIS'],
      );
      expect(extractSections(fr.md, fr.mdHeadings, { chapters: '1bis' }, 'FR').matched).toEqual([
        'CHAPTER 1BIS',
      ]);
    });

    it('still rejects prose cross-references and lowercase prepositions after Chapter/Section', () => {
      const proseHtml = inBody([
        '<p>Chapter V on the transfer of personal data</p>',
        '<p>Chapter in the Regulation</p>',
        '<p>Section is applicable</p>',
        '<p>Section do not apply</p>',
      ]);
      expect(parseActStructure(proseHtml, 'html', 'EN')).toEqual([]);
      expect(parseActStructure(inBody(['<p>I. FEJEZETBEN</p>']), 'html', 'HU')).toEqual([]);
      expect(parseActStructure(inBody(['<p>Chapitre de la directive</p>']), 'html', 'FR')).toEqual(
        [],
      );
    });
  });

  describe('two-line HU/FI/ET/LV/LT chapters/sections and Formex <TITLE><TI><NP> (#272)', () => {
    it.each<[EurLexLanguage, string, string, string, string]>([
      ['HU', 'I.', 'FEJEZET', '1.', 'szakasz'],
      ['FI', 'I', 'LUKU', '1', 'jakso'],
      ['ET', 'I', 'PEATÜKK', '1.', 'jagu'],
      ['LV', 'I', 'NODAĻA', '1.', 'iedaļa'],
      ['LT', 'I', 'SKYRIUS', '1', 'skirsnis'],
    ])(
      '%s: outlines two-line chapter and section headings with real titles (with and without IDs)',
      (language, chNum, chWord, secNum, secWord) => {
        const withIds = inBody([
          '<div id="tis_II.cpt_I">',
          `  <p class="title-division-1"><span class="italics">${chNum}</span></p>`,
          `  <p class="title-division-2"><span class="italics">${chWord}</span></p>`,
          '  <p class="title-division-2"><span class="boldface">Chapter real title</span></p>',
          '  <div id="tis_II.cpt_I.sct_1">',
          `    <p class="title-division-1">${secNum}</p>`,
          `    <p class="title-division-2"><span class="expanded">${secWord}</span></p>`,
          '    <p class="title-division-2"><span class="boldface">Section real title</span></p>',
          '    <p class="norm">Section body.</p>',
          '  </div>',
          '</div>',
        ]);
        const withoutIds = inBody([
          `<p>${chNum}</p>`,
          `<p>${chWord}</p>`,
          '<p>Chapter real title</p>',
          `<p>${secNum}</p>`,
          `<p>${secWord}</p>`,
          '<p>Section real title</p>',
          '<p>Section body.</p>',
        ]);
        const expected = [
          ['CHAPTER I', 'Chapter real title'],
          ['Section 1', 'Section real title'],
        ];
        for (const html of [withIds, withoutIds]) {
          const { md, htmlHeadings, mdHeadings, mdStandalone } = outline(html, language);
          expect(htmlHeadings.map((h) => [h.label, h.title])).toEqual(expected);
          expect(mdHeadings.map((h) => [h.label, h.title])).toEqual(expected);
          expect(mdStandalone.map((h) => [h.label, h.title])).toEqual(expected);
          expect(extractSections(md, mdHeadings, { chapters: 'I' }, language).matched).toEqual([
            'CHAPTER I',
          ]);
        }
      },
    );

    it('leaves an untitled two-line chapter untitled when followed directly by an article', () => {
      const html = inBody([
        '<div id="tis_II.cpt_I">',
        '  <p class="title-division-1">I.</p>',
        '  <p class="title-division-2">FEJEZET</p>',
        '  <div class="eli-subdivision" id="art_1"><p class="title-article-norm">1. cikk</p></div>',
        '</div>',
      ]);
      const { htmlHeadings, mdHeadings } = outline(html, 'HU');
      expect(htmlHeadings.map((h) => [h.label, h.title])).toEqual([
        ['CHAPTER I', undefined],
        ['Article 1', undefined],
      ]);
      expect(mdHeadings.map((h) => [h.label, h.title])).toEqual([
        ['CHAPTER I', undefined],
        ['Article 1', undefined],
      ]);
    });

    it('xml: reads <TITLE><TI><NP> with nested <HT> inside <NO.P> and <TXT>, skipping CÍM, alszakasz, quotes, and annexes', () => {
      const xml = [
        '<ACT><ENACTING.TERMS>',
        '<DIVISION><TITLE><TI><NP><NO.P>I.</NO.P><TXT>CÍM</TXT></NP></TI><STI><P>Hatály</P></STI></TITLE>',
        '<DIVISION><TITLE><TI><NP><NO.P><HT TYPE="ITALIC">1.</HT></NO.P><TXT><HT TYPE="ITALIC">FEJEZET</HT></TXT></NP></TI><STI><P><HT TYPE="BOLD"><HT TYPE="ITALIC">Általános követelmények</HT></HT></P></STI></TITLE>',
        '<DIVISION><TITLE><TI><NP><NO.P><HT TYPE="EXPANDED">I.</HT></NO.P><TXT><HT TYPE="EXPANDED">szakasz</HT></TXT></NP></TI><STI><P>Első szakasz</P></STI></TITLE>',
        '<DIVISION><TITLE><TI><NP><NO.P><HT TYPE="EXPANDED">1.</HT></NO.P><TXT><HT TYPE="EXPANDED">alszakasz</HT></TXT></NP></TI><STI><P>Alszakasz</P></STI></TITLE></DIVISION>',
        '<ARTICLE IDENTIFIER="008"><TI.ART>8. cikk</TI.ART><STI.ART>Engedély</STI.ART><ALINEA><QUOT.S><TITLE><TI><NP><NO.P><HT TYPE="ITALIC">IIIA.</HT></NO.P><TXT><HT TYPE="ITALIC">FEJEZET</HT></TXT></NP></TI></QUOT.S></ALINEA></ARTICLE>',
        '</DIVISION></DIVISION>',
        '<DIVISION><TITLE><TI><P><HT TYPE="ITALIC">1a. FEJEZET</HT></P></TI><STI><P>Átmeneti rendelkezések</P></STI></TITLE></DIVISION>',
        '</DIVISION></ENACTING.TERMS>',
        '<CONS.ANNEX><TITLE><TI><NP><NO.P>A.</NO.P><TXT>SZAKASZ</TXT></NP></TI></TITLE></CONS.ANNEX>',
        '</ACT>',
      ].join('');
      expect(parseActStructure(xml, 'xml', 'HU').map((h) => [h.label, h.title])).toEqual([
        ['CHAPTER 1', 'Általános követelmények'],
        ['Section I', 'Első szakasz'],
        ['Article 8', 'Engedély'],
        ['CHAPTER 1A', 'Átmeneti rendelkezések'],
      ]);
    });
  });

  describe('linear-time bounds on subdivision-ID, two-line, and Formex <NP> scanners', () => {
    const fill = (unit: string, n: number) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);

    it.each<[string, (n: number) => [string, ContentFormat, EurLexLanguage]]>([
      [
        'unclosed <div id="art_ openers',
        (n) => [`<p>Article 1</p>\n${fill('<div id="art_1 ', n)}`, 'html', 'EN'],
      ],
      [
        'nested <div id="art_1"> without closers',
        (n) => [fill('<div id="art_1">', n), 'html', 'EN'],
      ],
      [
        'one unclosed <div with repeated id=',
        (n) => [`<p>Article 1</p>\n<div ${fill('id= ', n)}`, 'html', 'EN'],
      ],
      [
        'standalone number before blank lines (HU html)',
        (n) => [`<p>1.</p>\n${fill('\n', n)}<p>FEJEZET</p>`, 'html', 'HU'],
      ],
      [
        'repeated CRLF after standalone number (HU md)',
        (n) => [`1.\n${fill('  \r\n', n)}FEJEZET`, 'markdown', 'HU'],
      ],
      [
        'one long line ending in newline (HU md)',
        (n) => [`1.\n${'a'.repeat(n)}\n`, 'markdown', 'HU'],
      ],
      ['unclosed <TI><NP><NO.P> openers (xml)', (n) => [fill('<TI><NP><NO.P>1.', n), 'xml', 'HU']],
      [
        'nested <HT> inside <TI><NP> (xml)',
        (n) => [
          `<TI><NP><NO.P>${fill('<HT>', n - 30)}1.</NO.P><TXT>FEJEZET</TXT></NP></TI>`,
          'xml',
          'HU',
        ],
      ],
    ])(
      'stays linear on %s',
      (_label, build) =>
        expectLinearReads((n) => {
          const [content, format, lang] = build(n);
          return () => parseActStructure(content, format, lang);
        }),
      SYNC_CPU_TEST_TIMEOUT_MS,
    );
  });
});

describe('Formex DELETED spans, XML annexes, and duplicate select headings (#269, #273, #276)', () => {
  describe('Formex DELETED spans (#269)', () => {
    const CONSOLIDATED_DELETED_XML = [
      '<CONS.ACT><CONS.DOC><ENACTING.TERMS>',
      '<DIVISION><TITLE><TI><P>CHAPTER I</P></TI><STI><P>LIVE CHAPTER</P></STI></TITLE>',
      '<ARTICLE IDENTIFIER="027"><TI.ART>Article 27</TI.ART><STI.ART>Obligation to execute orders</STI.ART>',
      '<PARAG><ALINEA>Live paragraph 1.</ALINEA></PARAG>',
      '<?CLG.MDFO ID="O012001M005000" IDREF="C012001M005000" ACTION="DELETED" LEVEL="STRUCTURE" COMMAND="EXPLICIT" ACTIVE.DOC="32024L0790" ACTIVE.LOC="AR:1;PT:4;PT:a" MOD.LEVEL="1"?>',
      '<PARAG><ALINEA>Deleted paragraph 3.</ALINEA></PARAG>',
      '<?CLG.MDFC ID="C012001M005000" IDREF="O012001M005000"?>',
      '<?CLG.MDFO ID="O012001M007000" IDREF="C012001M007000" ACTION="DELETED" LEVEL="STRUCTURE" COMMAND="EXPLICIT" ACTIVE.DOC="32024L0790" ACTIVE.LOC="AR:1;PT:4;PT:c" MOD.LEVEL="1"?>',
      '<?CLG.MDFO ID="O009001M015000" IDREF="C009001M015000" ACTION="INSERTED" LEVEL="STRUCTURE" COMMAND="EXPLICIT" ACTIVE.DOC="32021L0338" ACTIVE.LOC="AR:1;PT:7" MOD.LEVEL="1"?>',
      '<PARAG><ALINEA>Previously inserted then deleted.</ALINEA></PARAG>',
      '<?CLG.MDFC ID="C009001M015000" IDREF="O009001M015000"?>',
      '<?CLG.MDFC ID="C012001M007000" IDREF="O012001M007000"?>',
      '</ARTICLE>',
      '<?CLG.MDFO ID="O012001M018000" IDREF="C012001M018000" ACTION="DELETED" LEVEL="STRUCTURE" COMMAND="EXPLICIT" ACTIVE.DOC="32024L0790" ACTIVE.LOC="AR:1;PT:9" MOD.LEVEL="1"?>',
      '<ARTICLE IDENTIFIER="050"><TI.ART>Article 50</TI.ART><STI.ART>Synchronisation of business clocks</STI.ART><ALINEA>Deleted 50.</ALINEA></ARTICLE>',
      '<?CLG.MDFC ID="C012001M018000" IDREF="O012001M018000"?>',
      '<?CLG.MDFO ID="O001" IDREF="C001" ACTION="REPLACED" ACTIVE.DOC="32020L0001"?>',
      '<?CLG.MDFO ID="O002" IDREF="C002" ACTION="INSERTED" ACTIVE.DOC="32021L0002"?>',
      '<?CLG.MDFO ID="O003" IDREF="C003" ACTION="REPLACED" ACTIVE.DOC="32022L0003"?>',
      '<?CLG.MDFO ID="O004" IDREF="C004" ACTION="REPLACED" ACTIVE.DOC="32023L0004"?>',
      '<ARTICLE IDENTIFIER="058"><TI.ART>Article 58</TI.ART><STI.ART>Position reporting</STI.ART><ALINEA>Live 58 text.</ALINEA></ARTICLE>',
      '<?CLG.MDFC ID="C004" IDREF="O004"?>',
      '<?CLG.MDFC ID="C003" IDREF="O003"?>',
      '<?CLG.MDFC ID="C002" IDREF="O002"?>',
      '<?CLG.MDFC ID="C001" IDREF="O001"?>',
      '<?CLG.MDFO ID="O008001M008000" IDREF="C008001M008000" ACTION="DELETED" LEVEL="STRUCTURE" COMMAND="EXPLICIT" ACTIVE.DOC="32019L2177" ACTIVE.LOC="AR:1;PT:5" MOD.LEVEL="1"?>',
      '<DIVISION><TITLE><TI><P>Section 1</P></TI><STI><P>Deleted section</P></STI></TITLE>',
      '<ARTICLE IDENTIFIER="059"><TI.ART>Article 59</TI.ART><STI.ART>Requirement for authorisation</STI.ART><ALINEA>Deleted 59.</ALINEA></ARTICLE>',
      '</DIVISION>',
      '<?CLG.MDFC ID="C008001M008000" IDREF="O008001M008000"?>',
      '</DIVISION>',
      '<DIVISION><TITLE><TI><P>CHAPTER II</P></TI><STI><P>NEXT CHAPTER</P></STI></TITLE>',
      '<ARTICLE IDENTIFIER="067"><TI.ART>Article 67</TI.ART><ALINEA>Live 67.</ALINEA></ARTICLE>',
      '</DIVISION>',
      '</ENACTING.TERMS>',
      '<CONS.ANNEX><TITLE><TI><P>ANNEX III</P></TI><STI><P>Live annex</P></STI></TITLE><CONTENTS><P>Annex III body.</P></CONTENTS></CONS.ANNEX>',
      '<?CLG.MDFO ID="O005001M016000" IDREF="C005001M016000" ACTION="DELETED" LEVEL="STRUCTURE" COMMAND="EXPLICIT" ACTIVE.DOC="32009L0047" ACTIVE.LOC="AR:1;PT:14" MOD.LEVEL="1"?>',
      '<CONS.ANNEX><TITLE><TI><P>ANNEX IV</P></TI><STI><P>LIST OF SERVICES</P></STI></TITLE><CONTENTS><P>Deleted annex IV.</P></CONTENTS></CONS.ANNEX>',
      '<?CLG.MDFC ID="C005001M016000" IDREF="O005001M016000"?>',
      '<CONS.ANNEX><TITLE><TI><P>ANNEX V</P></TI><STI><P>Next live annex</P></STI></TITLE><CONTENTS><P>Annex V body.</P></CONTENTS></CONS.ANNEX>',
      '</CONS.DOC></CONS.ACT>',
    ].join('');

    it('omits deleted articles, sections, and annexes from xml outline while keeping REPLACED/INSERTED headings', () => {
      const structure = readActStructure(CONSOLIDATED_DELETED_XML, 'xml', 'EN');
      expect(structure.headings.map((h) => h.label)).toEqual([
        'CHAPTER I',
        'Article 27',
        'Article 58',
        'CHAPTER II',
        'Article 67',
        'ANNEX III',
        'ANNEX V',
      ]);
    });

    it('ends a preceding live article at the opening DELETED CLG.MDFO without cutting an enclosing chapter', () => {
      const structure = readActStructure(CONSOLIDATED_DELETED_XML, 'xml', 'EN');
      const art58 = extractSections(
        CONSOLIDATED_DELETED_XML,
        structure.headings,
        { articles: '58' },
        'EN',
        structure.boundaries,
        structure.rankedBoundaries,
      );
      expect(art58.matched).toEqual(['Article 58']);
      expect(art58.text).toContain('Live 58 text.');
      expect(art58.text).not.toContain('Article 59');
      expect(art58.text).not.toContain('32019L2177');
      const del59Start = CONSOLIDATED_DELETED_XML.indexOf('<?CLG.MDFO ID="O008001M008000"');
      expect((art58.sections[0]?.offset ?? 0) + (art58.sections[0]?.chars ?? 0)).toBe(del59Start);

      // Enclosing CHAPTER I is NOT cut by deleted Article 50 or deleted Section 1.
      const ch1 = extractSections(
        CONSOLIDATED_DELETED_XML,
        structure.headings,
        { chapters: 'I' },
        'EN',
        structure.boundaries,
        structure.rankedBoundaries,
      );
      expect(ch1.text).toContain('Live 58 text.');
      expect(ch1.text).toContain('Article 50');
      expect(ch1.text).not.toContain('Article 67');

      // Deleted articles and deleted annexes miss selection.
      const missed = extractSections(
        CONSOLIDATED_DELETED_XML,
        structure.headings,
        { articles: '50,59', annexes: 'IV' },
        'EN',
        structure.boundaries,
        structure.rankedBoundaries,
      );
      expect(missed.matched).toEqual([]);
      expect(missed.missed).toEqual(['Article 50', 'Article 59', 'ANNEX IV']);
    });

    it('tracks DELETED spans paired by IDREF through nested PIs (including INSERTED inside DELETED)', () => {
      const structure = readActStructure(CONSOLIDATED_DELETED_XML, 'xml', 'EN');
      const spans = structure.deletedSpans ?? [];
      expect(spans).toHaveLength(5);
      expect(spans.map((s) => s.activeDoc)).toEqual([
        '32024L0790',
        '32024L0790',
        '32024L0790',
        '32019L2177',
        '32009L0047',
      ]);
      // Nested INSERTED closer (C009001M015000) must not close outer DELETED (O012001M007000).
      const nestedSpan = spans[1]!;
      expect(CONSOLIDATED_DELETED_XML.slice(nestedSpan.start, nestedSpan.end)).toContain(
        'Previously inserted then deleted.',
      );
      expect(CONSOLIDATED_DELETED_XML.slice(nestedSpan.start, nestedSpan.end)).toMatch(
        /IDREF="O012001M007000"\?>$/,
      );
    });

    it('uses the outermost DELETED opener for nested DELETED spans and cuts preceding chapter on deleted chapter', () => {
      const xml = [
        '<CONS.ACT><CONS.DOC><ENACTING.TERMS>',
        '<DIVISION><TITLE><TI><P>CHAPTER I</P></TI></TITLE>',
        '<ARTICLE IDENTIFIER="001"><TI.ART>Article 1</TI.ART><ALINEA>Live 1.</ALINEA></ARTICLE>',
        '</DIVISION>',
        '<?CLG.MDFO ID="OUTER" IDREF="COUTER" ACTION="DELETED" ACTIVE.DOC="32024L0001"?>',
        '<P>Outer wrapper.</P>',
        '<?CLG.MDFO ID="INNER" IDREF="CINNER" ACTION="DELETED" ACTIVE.DOC="32023L0001"?>',
        '<DIVISION><TITLE><TI><P>CHAPTER II</P></TI></TITLE>',
        '<ARTICLE IDENTIFIER="002"><TI.ART>Article 2</TI.ART><ALINEA>Deleted 2.</ALINEA></ARTICLE>',
        '</DIVISION>',
        '<?CLG.MDFC ID="CINNER" IDREF="INNER"?>',
        '<?CLG.MDFC ID="COUTER" IDREF="OUTER"?>',
        '<DIVISION><TITLE><TI><P>CHAPTER III</P></TI></TITLE>',
        '<ARTICLE IDENTIFIER="003"><TI.ART>Article 3</TI.ART><ALINEA>Live 3.</ALINEA></ARTICLE>',
        '</DIVISION>',
        '</ENACTING.TERMS></CONS.DOC></CONS.ACT>',
      ].join('');
      const s = readActStructure(xml, 'xml', 'EN');
      expect(s.headings.map((h) => h.label)).toEqual([
        'CHAPTER I',
        'Article 1',
        'CHAPTER III',
        'Article 3',
      ]);
      const outerStart = xml.indexOf('<?CLG.MDFO ID="OUTER"');
      const ch1 = extractSections(
        xml,
        s.headings,
        { chapters: 'I' },
        'EN',
        s.boundaries,
        s.rankedBoundaries,
      );
      const art1 = extractSections(
        xml,
        s.headings,
        { articles: '1' },
        'EN',
        s.boundaries,
        s.rankedBoundaries,
      );
      expect((ch1.sections[0]?.offset ?? 0) + (ch1.sections[0]?.chars ?? 0)).toBe(outerStart);
      expect((art1.sections[0]?.offset ?? 0) + (art1.sections[0]?.chars ?? 0)).toBe(outerStart);
      expect(ch1.text).not.toContain('Outer wrapper.');
    });
  });

  describe('Formex XML annexes (#273)', () => {
    const FORMEX_ANNEX_CASES = [
      '<formex-multipart parts="8">',
      '<ACT><ENACTING.TERMS><ARTICLE IDENTIFIER="001"><TI.ART>Article 1</TI.ART><ALINEA>Body.</ALINEA><QUOT.S><ANNEX><TITLE><TI><P>ANNEX IX</P></TI></TITLE><CONTENTS><P>Quoted annex.</P></CONTENTS></ANNEX></QUOT.S></ARTICLE></ENACTING.TERMS><FINAL><P>Done.</P></FINAL></ACT>',
      '<ANNEX><BIB.INSTANCE><DOCUMENT.REF FILE="L_01.xml"/></BIB.INSTANCE><TITLE><TI><P>ANNEXES</P></TI></TITLE><CONTENTS><NP><NO.P>I</NO.P><TXT>Index item</TXT></NP></CONTENTS></ANNEX>',
      '<ANNEX><TITLE><TI><P>ANNEX\u00a0I</P></TI></TITLE><CONTENTS><TOC><TOC.ITEM>Only TOC</TOC.ITEM></TOC></CONTENTS></ANNEX>',
      '<ANNEX><BIB.INSTANCE><DOCUMENT.REF FILE="L_02.xml"/></BIB.INSTANCE><TITLE><TI><P>ANNEX\u00a0IA</P></TI><STI><P>Form IA title</P></STI></TITLE><CONTENTS><P>Body IA.</P></CONTENTS></ANNEX>',
      '<ANNEX><TITLE><TI><P>ANNEX\u00a0X</P><P>Union legislative acts on large-scale IT systems</P></TI></TITLE><CONTENTS><GR.SEQ LEVEL="1"><TITLE><TI><P>1. First</P></TI></TITLE></GR.SEQ><GR.SEQ LEVEL="1"><TITLE><TI><P>2. Second</P></TI></TITLE></GR.SEQ></CONTENTS></ANNEX>',
      '<ANNEX><TITLE><TI><P>ANNEX\u00a0II</P></TI></TITLE><CONTENTS><GR.SEQ LEVEL="1"><TITLE><TI><P><HT TYPE="BOLD">GENERAL SAFETY AND PERFORMANCE REQUIREMENTS</HT></P></TI></TITLE><GR.SEQ LEVEL="2"><TITLE><TI><P>CHAPTER I</P></TI></TITLE></GR.SEQ></GR.SEQ></CONTENTS></ANNEX>',
      '<ANNEX><TITLE><TI><P>ANNEX\u00a0IIIA</P></TI></TITLE><CONTENTS><GR.SEQ LEVEL="1"><TITLE><TI><P>Part A</P></TI></TITLE></GR.SEQ><GR.SEQ LEVEL="1"><TITLE><TI><P>Part B</P></TI></TITLE></GR.SEQ></CONTENTS></ANNEX>',
      '<ANNEX><TITLE><TI><P>ANNEX\u00a0III</P></TI></TITLE><CONTENTS><TBL COLS="2"><TITLE><TI><P>Table title</P></TI></TITLE></TBL></CONTENTS></ANNEX>',
      '</formex-multipart>',
    ].join('\n');

    it('outlines valid outermost annexes with title fallback ladder and skips ANNEXES index, TOC-only, and quoted annexes', () => {
      const structure = readActStructure(FORMEX_ANNEX_CASES, 'xml', 'EN');
      expect(structure.headings.map((h) => [h.kind, h.number, h.label, h.title])).toEqual([
        ['article', '1', 'Article 1', undefined],
        ['annex', 'IA', 'ANNEX IA', 'Form IA title'],
        ['annex', 'X', 'ANNEX X', 'Union legislative acts on large-scale IT systems'],
        ['annex', 'II', 'ANNEX II', 'GENERAL SAFETY AND PERFORMANCE REQUIREMENTS'],
        ['annex', 'IIIA', 'ANNEX IIIA', undefined],
        ['annex', 'III', 'ANNEX III', undefined],
      ]);
    });

    it('select.annexes returns the complete <ANNEX>…</ANNEX> element without bleeding into trailing wrapper tags', () => {
      const structure = readActStructure(FORMEX_ANNEX_CASES, 'xml', 'EN');
      const res = extractSections(
        FORMEX_ANNEX_CASES,
        structure.headings,
        { annexes: 'IA,III' },
        'EN',
        structure.boundaries,
        structure.rankedBoundaries,
      );
      expect(res.matched).toEqual(['ANNEX IA', 'ANNEX III']);
      for (const s of res.sections) {
        const slice = FORMEX_ANNEX_CASES.slice(s.offset, s.offset + s.chars);
        expect(slice.startsWith('<ANNEX>')).toBe(true);
        expect(slice.endsWith('</ANNEX>')).toBe(true);
      }
      expect(res.text).not.toContain('</formex-multipart>');
    });

    it('outlines and selects HU number-first <CONS.ANNEX> and lone unnumbered ANNEX', () => {
      const huXml = [
        '<CONS.ACT><CONS.DOC><ENACTING.TERMS><ARTICLE IDENTIFIER="001"><TI.ART>1. cikk</TI.ART></ARTICLE></ENACTING.TERMS>',
        '<CONS.ANNEX><TITLE><TI><P>I. MELLÉKLET</P></TI><STI><P>Szolgáltatások</P></STI></TITLE><CONTENTS><P>Szöveg.</P></CONTENTS></CONS.ANNEX>',
        '<CONS.ANNEX><TITLE><TI><P>II. MELLÉKLET</P></TI></TITLE><CONTENTS><P>Második.</P></CONTENTS></CONS.ANNEX>',
        '</CONS.DOC></CONS.ACT>',
      ].join('');
      const hu = readActStructure(huXml, 'xml', 'HU');
      expect(hu.headings.map((h) => [h.label, h.title])).toEqual([
        ['Article 1', undefined],
        ['ANNEX I', 'Szolgáltatások'],
        ['ANNEX II', undefined],
      ]);
      const huSel = extractSections(
        huXml,
        hu.headings,
        { annexes: 'II' },
        'HU',
        hu.boundaries,
        hu.rankedBoundaries,
      );
      expect(huSel.text.startsWith('<CONS.ANNEX>')).toBe(true);
      expect(huSel.text.endsWith('</CONS.ANNEX>')).toBe(true);
      expect(huSel.text).not.toContain('</CONS.DOC>');

      const lone = readActStructure(DIRECTIVE_FORMEX, 'xml', 'EN');
      const loneSel = extractSections(
        DIRECTIVE_FORMEX,
        lone.headings,
        { annexes: 'ANNEX' },
        'EN',
        lone.boundaries,
        lone.rankedBoundaries,
      );
      expect(loneSel.matched).toEqual(['ANNEX']);
      expect(loneSel.text.startsWith('<ANNEX ')).toBe(true);
      expect(loneSel.text.endsWith('</ANNEX>')).toBe(true);
      // Article 29 still stops at </ENACTING.TERMS> (#153).
      const art29 = extractSections(
        DIRECTIVE_FORMEX,
        lone.headings,
        { articles: '29' },
        'EN',
        lone.boundaries,
        lone.rankedBoundaries,
      );
      expect(art29.text).not.toContain('<FINAL>');
      expect(art29.text).not.toContain('<ANNEX');
    });
  });

  describe('duplicate heading numbers in extractSections (#276)', () => {
    const DUPLICATE_MD = [
      'CHAPTER 1',
      'THE CUSTOMS UNION',
      'Article 1',
      'First article one.',
      'CHAPTER 1',
      'WORKERS',
      'Article 1',
      'Second article one.',
      'CHAPTER 1',
      'GENERAL PROVISIONS',
      'CHAPTER 1',
      'RULES ON COMPETITION',
      'CHAPTER 1',
      'ECONOMIC POLICY',
      'CHAPTER 1',
      'DEVELOPMENT COOPERATION',
      'CHAPTER I',
      'THE EUROPEAN SYSTEM OF CENTRAL BANKS',
    ].join('\n\n');

    it('reports duplicate matches under numbersEquivalent capped at first 5 others, deduplicating repeated tokens', () => {
      const headings = parseActStructure(DUPLICATE_MD, 'markdown', 'EN');
      const result = extractSections(
        DUPLICATE_MD,
        headings,
        { chapters: '1,1,I', articles: '1' },
        'EN',
      );
      expect(result.matched).toEqual(['CHAPTER 1', 'CHAPTER 1', 'CHAPTER 1', 'Article 1']);
      expect(result.duplicateMatches).toEqual([
        {
          label: 'CHAPTER 1',
          total: 7,
          others: [
            {
              label: 'CHAPTER 1',
              offset: DUPLICATE_MD.indexOf('CHAPTER 1\n\nWORKERS'),
              title: 'WORKERS',
            },
            {
              label: 'CHAPTER 1',
              offset: DUPLICATE_MD.indexOf('CHAPTER 1\n\nGENERAL'),
              title: 'GENERAL PROVISIONS',
            },
            {
              label: 'CHAPTER 1',
              offset: DUPLICATE_MD.indexOf('CHAPTER 1\n\nRULES'),
              title: 'RULES ON COMPETITION',
            },
            {
              label: 'CHAPTER 1',
              offset: DUPLICATE_MD.indexOf('CHAPTER 1\n\nECONOMIC'),
              title: 'ECONOMIC POLICY',
            },
            {
              label: 'CHAPTER 1',
              offset: DUPLICATE_MD.indexOf('CHAPTER 1\n\nDEVELOPMENT'),
              title: 'DEVELOPMENT COOPERATION',
            },
          ],
        },
        {
          label: 'Article 1',
          total: 2,
          others: [{ label: 'Article 1', offset: DUPLICATE_MD.lastIndexOf('Article 1') }],
        },
      ]);
    });

    it('omits duplicateMatches for single-match selections', () => {
      const headings = parseActStructure(STRUCTURED_HTML, 'html', 'EN');
      const result = extractSections(
        STRUCTURED_HTML,
        headings,
        { chapters: 'I', articles: '1' },
        'EN',
      );
      expect(result.duplicateMatches).toBeUndefined();
    });
  });

  describe('linear-time bounds on Formex DELETED and ANNEX scanners (#269, #273)', () => {
    const fill = (unit: string, n: number) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);

    it.each<[string, (n: number) => string]>([
      ['unclosed <?CLG.MDFO openers', (n) => fill('<?CLG.MDFO ID="O1" ACTION="DELETED" ', n)],
      ['repeated <?CLG.MDFO with question marks', (n) => `<?CLG.MDFO ${fill('a?b ', n)}`],
      ['long single PI attribute string', (n) => `<?CLG.MDFO ${'a'.repeat(n)}?>`],
      [
        'nested <ANNEX> openers without closers',
        (n) => fill('<ANNEX><TITLE><TI><P>ANNEX I</P></TI></TITLE>', n),
      ],
      [
        'repeated <GR.SEQ> openers inside <ANNEX>',
        (n) =>
          `<ANNEX><TITLE><TI><P>ANNEX I</P></TI></TITLE><CONTENTS>${fill('<GR.SEQ LEVEL="1">', n)}</CONTENTS></ANNEX>`,
      ],
      [
        'long line ending in newline in Formex',
        (n) => `<ACT><ENACTING.TERMS>${'a'.repeat(n)}\n</ENACTING.TERMS></ACT>`,
      ],
      [
        'repeated CRLF inside <ANNEX><CONTENTS>',
        (n) =>
          `<ANNEX><TITLE><TI><P>ANNEX I</P></TI></TITLE><CONTENTS>${fill('  \r\n', n)}</CONTENTS></ANNEX>`,
      ],
    ])(
      'stays linear on %s',
      (_label, build) =>
        expectLinearReads((n) => {
          const xml = build(n);
          return () => readActStructure(xml, 'xml', 'EN');
        }),
      SYNC_CPU_TEST_TIMEOUT_MS,
    );
  });
});

describe('HTML eli-title subtitles, multi-line inline tags, annex-index containers, and unclassed fallback articles (#287, #288, #289)', () => {
  const inBody = (lines: string[]) => `<html><body>\n${lines.join('\n')}\n</body></html>`;
  const outline = (html: string, language: EurLexLanguage = 'EN') => {
    const md = htmlToMarkdown(html);
    return {
      md,
      htmlHeadings: parseActStructure(html, 'html', language),
      mdHeadings: parseActStructure(md, 'markdown', language, html),
      mdStandalone: parseActStructure(md, 'markdown', language),
    };
  };

  describe('characterization of pre-existing HTML title, annex, and legacy unclassed behavior', () => {
    it('keeps #274 classed/unclassed title boundaries and legitimate anx_ divs intact', () => {
      const html = inBody([
        '<div class="eli-subdivision" id="art_1">',
        '  <p class="title-article-norm">Article 1</p>',
        '  <div class="eli-title" id="art_1.tit_1"><p class="stitle-article-norm">0 % stable funding factor</p></div>',
        '  <p class="norm">Body 1.</p>',
        '</div>',
        '<div class="eli-subdivision" id="art_2">',
        '  <p class="title-article-norm">Article 2</p>',
        '  <p class="norm">Definitions</p>',
        '</div>',
        '<div class="eli-container" id="anx_A"><p class="oj-doc-ti">ANNEX A</p><p class="oj-normal">Lettered.</p></div>',
        '<div class="eli-container" id="anx_1"><p class="title-annex-1">ANNEX</p><p class="norm">Unnumbered.</p></div>',
      ]);
      const { htmlHeadings, mdHeadings } = outline(html);
      const expected = [
        ['Article 1', '0 % stable funding factor'],
        ['Article 2', undefined],
        ['ANNEX A', 'Lettered.'],
        ['ANNEX', 'Unnumbered.'],
      ];
      expect(htmlHeadings.map((h) => [h.label, h.title])).toEqual(expected);
      expect(mdHeadings.map((h) => [h.label, h.title])).toEqual(expected);
    });

    it('keeps all articles and titles in legacy unclassed text/html acts without art_* or ARTICLE_HEADING_CLASSES', () => {
      const legacyHtml = inBody([
        '<p>Article 1</p>',
        '<p>Scope and aim</p>',
        '<p>1. This Directive harmonises provisions.</p>',
        '<p>Article 2</p>',
        '<p>Definitions</p>',
        '<p>Save as otherwise provided.</p>',
      ]);
      const { htmlHeadings, mdHeadings } = outline(legacyHtml);
      const expected = [
        ['Article 1', 'Scope and aim'],
        ['Article 2', 'Definitions'],
      ];
      expect(htmlHeadings.map((h) => [h.label, h.title])).toEqual(expected);
      expect(mdHeadings.map((h) => [h.label, h.title])).toEqual(expected);
    });
  });

  describe('article-scoped eli-title with <p class="norm"> (#287)', () => {
    const LONG_NORM_TITLE =
      'Stay of the right to benefits in kind in the Member State of residence for family members of a frontier worker who has become wholly unemployed in the Member State of last activity and who continues to reside in another Member State under Article 65';

    it('restores titles on amended art_* articles whose eli-title holds <p class="norm"> in both html and aligned markdown', () => {
      const html = inBody([
        '<div class="eli-subdivision" id="art_62">',
        '  <p class="title-article-norm" id="id-04f8bfd8">Article\u00a062</p>',
        '  <div class="eli-title" id="art_62.tit_1">',
        '    <p class="norm">Calculation of benefits</p>',
        '  </div>',
        '  <p class="norm">1. The competent institution shall calculate benefits.</p>',
        '</div>',
        '<div class="eli-subdivision" id="art_51a">',
        '  <p class="title-article-norm">Article\u00a051a</p>',
        '  <div class="eli-title" id="art_51a.tit_1">',
        '    <p class="norm">Specific conditions for the admission of shares to trading</p>',
        '  </div>',
        '  <p class="norm">Member States shall ensure.</p>',
        '</div>',
        '<div class="eli-subdivision" id="art_64a">',
        '  <p class="title-article-norm">Article 64a</p>',
        '  <p class="modref"><a href="http://publications.europa.eu/resource/celex/32026R2359" title="32026R2359: INSERTED">▼M8</a></p>',
        '  <div class="eli-title">',
        '    <p class="norm">Special rules for frontier workers</p>',
        '  </div>',
        '  <p class="norm">Body 64a.</p>',
        '</div>',
        '<div class="eli-subdivision" id="art_27">',
        '  <p class="title-article-norm">Article 27</p>',
        '  <div class="eli-title" id="art_27.tit_1">',
        `    <p class="norm">${LONG_NORM_TITLE}</p>`,
        '  </div>',
        '  <p class="norm">Body 27.</p>',
        '</div>',
      ]);
      const { htmlHeadings, mdHeadings } = outline(html);
      const expected = [
        ['Article 62', 'Calculation of benefits'],
        ['Article 51A', 'Specific conditions for the admission of shares to trading'],
        ['Article 64A', 'Special rules for frontier workers'],
        ['Article 27', undefined],
      ];
      expect(htmlHeadings.map((h) => [h.label, h.title])).toEqual(expected);
      expect(mdHeadings.map((h) => [h.label, h.title])).toEqual(expected);
    });

    it('rejects non-article eli-title, sibling eli-title after empty article, leading parens, tables, and plain <p class="norm">', () => {
      const html = inBody([
        '<div class="eli-subdivision" id="art_10">',
        '  <p class="title-article-norm">Article 10</p>',
        '</div>',
        '<div id="tis_II">',
        '  <div class="eli-title" id="tis_II.tit_1"><p class="norm">TITLE II HEADING</p></div>',
        '</div>',
        '<div class="eli-subdivision" id="art_11">',
        '  <p class="title-article-norm">Article 11</p>',
        '</div>',
        '<div class="eli-title"><p class="norm">Unscoped eli-title outside art</p></div>',
        '<div class="eli-subdivision" id="art_12">',
        '  <p class="title-article-norm">Article 12</p>',
        '  <div class="eli-title" id="art_12.tit_1"><p class="norm">(ex Article 5 TEC)</p></div>',
        '</div>',
        '<div class="eli-subdivision" id="art_13">',
        '  <p class="title-article-norm">Article 13</p>',
        '  <div class="eli-title" id="art_13.tit_1"><table><tr><td><p class="norm">Table cell</p></td></tr></table></div>',
        '</div>',
        '<div class="eli-subdivision" id="art_14">',
        '  <p class="title-article-norm">Article 14</p>',
        '  <div class="eli-title" id="cpt_1.tit_1"><p class="norm">Chapter id inside art</p></div>',
        '</div>',
        '<div class="eli-subdivision" id="art_15">',
        '  <p class="title-article-norm">Article 15</p>',
        '  <p class="norm">Definitions</p>',
        '</div>',
        '<div class="eli-subdivision" id="art_16">',
        '  <p class="title-article-norm">Article 16</p>',
        '  <div class="eli-title" id="art_16.tit_1"><p class="norm">Real title after all rejections</p></div>',
        '</div>',
      ]);
      const { htmlHeadings, mdHeadings } = outline(html);
      const expected = [
        ['Article 10', undefined],
        ['Article 11', undefined],
        ['Article 12', undefined],
        ['Article 13', undefined],
        ['Article 14', undefined],
        ['Article 15', undefined],
        ['Article 16', 'Real title after all rejections'],
      ];
      expect(htmlHeadings.map((h) => [h.label, h.title])).toEqual(expected);
      expect(mdHeadings.map((h) => [h.label, h.title])).toEqual(expected);
    });
  });

  describe('multi-line inline tags in HTML title paragraphs (Fold-in B)', () => {
    it('strips multi-line inline <a> tags cleanly in consolidated article and OJ annex titles', () => {
      const html = inBody([
        '<div class="eli-subdivision" id="art_15">',
        '  <p class="title-article-norm" id="id-4360">Article 15</p>',
        '  <div class="eli-title" id="art_15.tit_1">',
        '    <p class="stitle-article-norm">',
        '      <span>',
        '        <a href="http://publications.europa.eu/resource/celex/32009R0988"',
        '           onclick="window.open(this.href,\'_blank\'); return false;"',
        '           title="32009R0988: REPLACED">',
        '          <span class="boldface">►M1</span>',
        '        </a>',
        '      </span>\u00a0Contract staff<span class="boldface">\u00a0◄ </span> of the European Communities</p>',
        '  </div>',
        '  <p class="norm">Body 15.</p>',
        '</div>',
        '<div class="eli-subdivision" id="art_16">',
        '  <p class="title-article-norm">Article 16</p>',
        '  <p class="norm"><a id="empty-anchor"',
        '     name="empty-anchor"></a></p>',
        '  <div class="eli-title" id="art_16.tit_1">',
        '    <p class="stitle-article-norm">Title after empty multi-line anchor</p>',
        '  </div>',
        '</div>',
        '<div class="eli-container" id="anx_IV">',
        '  <p class="oj-doc-ti" id="d1e32-52-1">ANNEX\u00a0IV</p>',
        '  <p class="oj-doc-ti">LIST OF WASTES SUBJECT TO CONSENT (‘AMBER’ LISTED WASTE)\u00a0<a id="ntc1-L_2006190EN.01005201-E0001" href="#ntr1-L_2006190EN.01005201-E0001"',
        '        >(<span class="oj-super oj-note-tag">1</span>)</a>',
        '  </p>',
        '  <p class="oj-normal">Annex body.</p>',
        '</div>',
      ]);
      const htmlHeadings = parseActStructure(html, 'html', 'EN');
      expect(htmlHeadings.map((h) => [h.label, h.title])).toEqual([
        ['Article 15', '►M1 Contract staff ◄ of the European Communities'],
        ['Article 16', 'Title after empty multi-line anchor'],
        ['ANNEX IV', 'LIST OF WASTES SUBJECT TO CONSENT (‘AMBER’ LISTED WASTE) ( 1 )'],
      ]);
    });
  });

  describe('plural annex-index containers with anx_* IDs (#288)', () => {
    it.each<[EurLexLanguage, string, string, string]>([
      ['EN', 'anx_ES', 'ANNEXES', 'ANNEX I'],
      ['FR', 'anx_S', 'ANNEXES', 'ANNEXE I'],
      ['ES', 'anx_S', 'ANEXOS', 'ANEXO I'],
      ['NL', 'anx_N', 'BIJLAGEN', 'BIJLAGE I'],
    ])(
      '%s: omits plural annex-index container %s (%s) while keeping %s and last-article boundary',
      (language, indexId, pluralHeading, firstAnnexHeading) => {
        const html = inBody([
          '<div class="eli-subdivision" id="art_123">',
          '  <p class="oj-ti-art">Article 123</p>',
          '  <p class="oj-sti-art">Entry into force</p>',
          '  <p class="oj-normal">Last article body.</p>',
          '</div>',
          '<div class="eli-subdivision" id="fnp_1"><p class="oj-normal">Done at Strasbourg.</p></div>',
          `<div class="eli-container" id="${indexId}">`,
          `  <p class="oj-doc-ti">${pluralHeading}</p>`,
          '  <div class="oj-enumeration-spacing"><p style="display: inline;">I</p><p style="display: inline;"><span>General requirements</span></p></div>',
          '</div>',
          '<div class="eli-container" id="anx_I">',
          `  <p class="oj-doc-ti">${firstAnnexHeading}</p>`,
          '  <p class="oj-doc-ti">GENERAL SAFETY AND PERFORMANCE REQUIREMENTS</p>',
          '  <p class="oj-normal">Annex I body.</p>',
          '</div>',
        ]);
        const { md, htmlHeadings, mdHeadings } = outline(html, language);
        const annexesHtml = htmlHeadings.filter((h) => h.kind === 'annex');
        const annexesMd = mdHeadings.filter((h) => h.kind === 'annex');
        expect(annexesHtml.map((h) => [h.label, h.title])).toEqual([
          ['ANNEX I', 'GENERAL SAFETY AND PERFORMANCE REQUIREMENTS'],
        ]);
        expect(annexesMd.map((h) => [h.label, h.title])).toEqual([
          ['ANNEX I', 'GENERAL SAFETY AND PERFORMANCE REQUIREMENTS'],
        ]);
        const htmlStruct = readActStructure(html, 'html', language);
        const art123 = extractSections(
          html,
          htmlStruct.headings,
          { articles: '123' },
          language,
          htmlStruct.boundaries,
        );
        expect(art123.text).toContain('Last article body.');
        expect(art123.text).not.toContain('Done at Strasbourg.');
        expect(art123.text).not.toContain(pluralHeading);
        const mdStruct = readActStructure(md, 'markdown', language, html);
        const art123Md = extractSections(
          md,
          mdStruct.headings,
          { articles: '123' },
          language,
          mdStruct.boundaries,
        );
        expect(art123Md.text).toContain('Last article body.');
        expect(art123Md.text).not.toContain('Done at Strasbourg.');
      },
    );

    it('keeps legitimate single-letter, unnumbered, mixed-case, and untranslated English anx_ divs while rejecting lowercase prose', () => {
      const html = inBody([
        '<div class="eli-container" id="anx_A"><p class="oj-doc-ti">ANNEX A</p><p class="oj-doc-ti">Letter A</p></div>',
        '<div class="eli-container" id="anx_S"><p class="oj-doc-ti">ANNEX S</p><p class="oj-doc-ti">Real letter S</p></div>',
        '<div class="eli-container" id="anx_1"><p class="title-annex-1">ANNEX</p><p class="title-annex-2">Unnumbered</p></div>',
        '<div class="eli-container" id="anx_II"><p class="oj-doc-ti">Annex II — Mixed case</p></div>',
        '<div class="eli-container" id="anx_in"><p class="oj-doc-ti">Annex in the Regulation</p></div>',
      ]);
      const { htmlHeadings, mdHeadings } = outline(html, 'FR');
      const expected = [
        ['ANNEX A', 'Letter A'],
        ['ANNEX S', 'Real letter S'],
        ['ANNEX', 'Unnumbered'],
        ['ANNEX II', 'Mixed case'],
      ];
      expect(htmlHeadings.map((h) => [h.label, h.title])).toEqual(expected);
      expect(mdHeadings.map((h) => [h.label, h.title])).toEqual(expected);
    });
  });

  describe('unclassed fallback articles in structured/classed HTML acts (#289)', () => {
    it('excludes grid-list <p class="norm">Article 72c.</p>, preserves full Article 45b, and keeps Markdown aligned without leaking annex Section C', () => {
      const html = inBody([
        '<div class="eli-subdivision" id="art_45b">',
        '  <p class="title-article-norm">Article\u00a045b</p>',
        '  <div class="eli-title" id="art_45b.tit_1"><p class="stitle-article-norm">Eligible liabilities</p></div>',
        '  <p class="norm">1. Liabilities shall qualify where they comply with:</p>',
        '  <div class="grid-container grid-list">',
        '    <div class="list grid-list-column-1"><span>(c)\u00a0</span></div>',
        '    <div class="grid-list-column-2"><p class="norm">Article\u00a072c.</p></div>',
        '  </div>',
        '  <p class="norm">2. Tail paragraph after point (c) that must remain inside Article 45b.</p>',
        '</div>',
        '<div class="eli-subdivision" id="art_45c">',
        '  <p class="title-article-norm">Article\u00a045c</p>',
        '  <div class="eli-title" id="art_45c.tit_1"><p class="stitle-article-norm">Determination</p></div>',
        '  <p class="norm">Body 45c.</p>',
        '</div>',
        '<div id="anx_1">',
        '  <p class="title-annex-1">ANNEX</p>',
        '  <p class="title-gr-seq-level-1">SECTION C</p>',
        '  <p class="title-gr-seq-level-1">Matters for resolvability</p>',
        '</div>',
      ]);
      const { md, htmlHeadings, mdHeadings } = outline(html);
      const expected = [
        ['Article 45B', 'Eligible liabilities'],
        ['Article 45C', 'Determination'],
        ['ANNEX', undefined],
      ];
      expect(htmlHeadings.map((h) => [h.label, h.title])).toEqual(expected);
      expect(mdHeadings.map((h) => [h.label, h.title])).toEqual(expected);

      const html45b = extractSections(html, htmlHeadings, { articles: '45b' }, 'EN');
      expect(html45b.matched).toEqual(['Article 45B']);
      expect(html45b.text).toContain('Tail paragraph after point (c)');
      expect(html45b.text).not.toContain('Body 45c.');

      const md45b = extractSections(md, mdHeadings, { articles: '45b' }, 'EN');
      expect(md45b.matched).toEqual(['Article 45B']);
      expect(md45b.text).toContain('Tail paragraph after point (c)');
      expect(md45b.text).not.toContain('Body 45c.');
    });

    it('drops bare standalone <p class="norm">Article 72c.</p> in both art_* acts and classed-only acts, while keeping classed articles outside art_* and unclassed articles inside art_*', () => {
      const artDivAct = inBody([
        '<div class="eli-subdivision" id="art_1">',
        '  <p class="norm">Article 1</p>',
        '  <p class="norm">First article body.</p>',
        '  <p class="norm">Article 72c.</p>',
        '  <p class="norm">After cross-reference.</p>',
        '</div>',
        '<p class="title-article-norm">Article 2</p>',
        '<p class="stitle-article-norm">Classed without art div</p>',
        '<p class="norm">Body 2.</p>',
      ]);
      const artDiv = outline(artDivAct);
      expect(artDiv.htmlHeadings.map((h) => [h.label, h.title])).toEqual([
        ['Article 1', undefined],
        ['Article 2', 'Classed without art div'],
      ]);
      expect(artDiv.mdHeadings.map((h) => [h.label, h.title])).toEqual([
        ['Article 1', undefined],
        ['Article 2', 'Classed without art div'],
      ]);

      // Classed-only act (no art_* subdivisions, e.g. 12016E/TXT / 31993L0013)
      const classedOnlyAct = inBody([
        '<p class="ti-art">Article 1</p>',
        '<p class="sti-art">Scope</p>',
        '<p class="normal">Article 72c.</p>',
        '<p class="normal">Continued body of Article 1.</p>',
        '<p class="ti-art">Article 2</p>',
        '<p class="sti-art">Definitions</p>',
      ]);
      const classedOnly = outline(classedOnlyAct);
      expect(classedOnly.htmlHeadings.map((h) => [h.label, h.title])).toEqual([
        ['Article 1', 'Scope'],
        ['Article 2', 'Definitions'],
      ]);
      expect(classedOnly.mdHeadings.map((h) => [h.label, h.title])).toEqual([
        ['Article 1', 'Scope'],
        ['Article 2', 'Definitions'],
      ]);
      expect(
        extractSections(classedOnlyAct, classedOnly.htmlHeadings, { articles: '1' }, 'EN').text,
      ).toContain('Continued body of Article 1.');
      expect(
        extractSections(classedOnly.md, classedOnly.mdHeadings, { articles: '1' }, 'EN').text,
      ).toContain('Continued body of Article 1.');
    });
  });

  describe('linear-time bounds on eli-title and multi-line HTML title scanners (#287, Fold-in B)', () => {
    const fill = (unit: string, n: number) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);

    it.each<[string, (n: number) => string]>([
      [
        'repeated unclosed <div class="eli-title" openers',
        (n) =>
          `<div id="art_1"><p class="title-article-norm">Article 1</p>\n${fill('<div class="eli-title" id="art_1.tit_1 ', n)}`,
      ],
      [
        'nested <div id="art_1"><div class="eli-title"> without closers',
        (n) => fill('<div id="art_1"><div class="eli-title">', n),
      ],
      [
        'one <div with repeated class= attributes',
        (n) =>
          `<div id="art_1"><p class="title-article-norm">Article 1</p>\n<div ${fill('class= ', n)}`,
      ],
      [
        'multi-line title <p> with repeated unclosed <a openers',
        (n) =>
          `<div id="art_1"><p class="title-article-norm">Article 1</p>\n<div class="eli-title" id="art_1.tit_1"><p class="norm">\n${fill('<a href="x\n', n)}</p></div></div>`,
      ],
      [
        'one long line ending in newline + y inside eli-title',
        (n) =>
          `<div id="art_1"><p class="title-article-norm">Article 1</p>\n<div class="eli-title" id="art_1.tit_1"><p class="norm">${'a'.repeat(n)}\ny</p></div></div>`,
      ],
      [
        'repeated CRLF inside eli-title <p class="norm">',
        (n) =>
          `<div id="art_1"><p class="title-article-norm">Article 1</p>\n<div class="eli-title" id="art_1.tit_1"><p class="norm">${fill('  \r\n', n)}Title</p></div></div>`,
      ],
    ])(
      'stays linear on %s',
      (_label, build) =>
        expectLinearReads((n) => {
          const html = build(n);
          return () => parseActStructure(html, 'html', 'EN');
        }),
      SYNC_CPU_TEST_TIMEOUT_MS,
    );
  });
});

describe('characterization of pre-change division, ordinal, and Greek Roman behavior (#290 baseline)', () => {
  const inBody = (lines: string[]) => `<html><body>\n${lines.join('\n')}\n</body></html>`;

  it('preserves existing division labels, inline titles, leading-sign sections, Portuguese ordinals, and pure Greek Roman numerals', () => {
    const enHtml = inBody([
      '<p>CHAPTER I A NEW APPROACH</p>',
      '<p>CHAPTER 1 A GENERAL RULE</p>',
      '<p>SECTION -I</p>',
      '<p>ANNEX I - A list of wastes</p>',
      '<p>ANNEX I — A SUMMARY</p>',
      '<p>ANNEX I. A list of wastes</p>',
      '<p>ANNEX IC</p>',
    ]);
    const enHeadings = parseActStructure(enHtml, 'html', 'EN');
    expect(enHeadings.map((h) => [h.kind, h.number, h.label, h.title])).toEqual([
      ['chapter', 'I', 'CHAPTER I', 'A NEW APPROACH'],
      ['chapter', '1', 'CHAPTER 1', 'A GENERAL RULE'],
      ['section', '-I', 'Section -I', undefined],
      ['annex', 'I', 'ANNEX I', 'A list of wastes'],
      ['annex', 'I', 'ANNEX I', 'A SUMMARY'],
      ['annex', 'IC', 'ANNEX IC', undefined],
    ]);
    // ANNEX I. A list of wastes is rejected (neither ANNEX IA nor inline-titled ANNEX I).
    expect(parseActStructure(inBody(['<p>ANNEX I. A list of wastes</p>']), 'html', 'EN')).toEqual(
      [],
    );

    const hrHtml = inBody(['<p>POGLAVLJE 1. OPĆE ODREDBE</p>', '<p>ODJELJAK -I.</p>']);
    expect(parseActStructure(hrHtml, 'html', 'HR').map((h) => [h.label, h.title])).toEqual([
      ['CHAPTER 1', 'OPĆE ODREDBE'],
      ['Section -I', undefined],
    ]);

    const elHtml = inBody([
      '<p>ΚΕΦΑΛΑΙΟ Ι</p>',
      '<p>ΚΕΦΑΛΑΙΟ ΙΙ</p>',
      '<p>ΚΕΦΑΛΑΙΟ ΙΙΙ</p>',
      '<p>ΚΕΦΑΛΑΙΟ ΙV</p>',
      '<p>ΚΕΦΑΛΑΙΟ VΙ</p>',
      '<p>ΚΕΦΑΛΑΙΟ ΙΧ</p>',
      '<p>ΚΕΦΑΛΑΙΟ Χ</p>',
      '<p>ΚΕΦΑΛΑΙΟ ΧΙ</p>',
      '<p>ΤΜΗΜΑ -Ι</p>',
    ]);
    const elHeadings = parseActStructure(elHtml, 'html', 'EL');
    expect(elHeadings.map((h) => [h.kind, h.number, h.label])).toEqual([
      ['chapter', 'I', 'CHAPTER I'],
      ['chapter', 'II', 'CHAPTER II'],
      ['chapter', 'III', 'CHAPTER III'],
      ['chapter', 'IV', 'CHAPTER IV'],
      ['chapter', 'VI', 'CHAPTER VI'],
      ['chapter', 'IX', 'CHAPTER IX'],
      ['chapter', 'X', 'CHAPTER X'],
      ['chapter', 'XI', 'CHAPTER XI'],
      ['section', '-I', 'Section -I'],
    ]);
    expect(extractSections(elHtml, elHeadings, { chapters: '1,2,4,9,11' }, 'EL').matched).toEqual([
      'CHAPTER I',
      'CHAPTER II',
      'CHAPTER IV',
      'CHAPTER IX',
      'CHAPTER XI',
    ]);

    const ptHtml = inBody([
      '<div class="eli-subdivision" id="art_21"><p class="title-article-norm">Artigo 21.<span class="superscript">o</span></p><p class="norm">Base.</p></div>',
      '<div class="eli-subdivision" id="art_21a"><p class="title-article-norm">Artigo 21.<span class="superscript">o</span>-A</p><p class="norm">Ins A.</p></div>',
    ]);
    const ptHeadings = parseActStructure(ptHtml, 'html', 'PT');
    expect(extractSections(ptHtml, ptHeadings, { articles: '21.o-A' }, 'PT').matched).toEqual([
      'Article 21A',
    ]);
    expect(extractSections(ptHtml, ptHeadings, { articles: '21.º-A' }, 'PT').matched).toEqual([
      'Article 21A',
    ]);
    expect(extractSections(ptHtml, ptHeadings, { articles: '21.o' }, 'PT').matched).toEqual([
      'Article 21',
    ]);
  });
});

describe('separated lettered divisions, Greek Milesian & Bulgarian suffixes, Dutch BĲLAGE, and EL/BG article suffixes (#290, Fold-in C, Fold-in D)', () => {
  const inBody = (lines: string[]) => `<html><body>\n${lines.join('\n')}\n</body></html>`;
  const outline = (html: string, language: EurLexLanguage = 'EN') => {
    const md = htmlToMarkdown(html);
    return {
      md,
      htmlHeadings: parseActStructure(html, 'html', language),
      mdHeadings: parseActStructure(md, 'markdown', language, html),
      mdStandalone: parseActStructure(md, 'markdown', language),
    };
  };

  describe('separated lettered divisions in xml, html, and standalone Markdown (#290)', () => {
    const EXPECTED_14_ANNEXES = [
      'ANNEX IA',
      'ANNEX IB',
      'ANNEX IC',
      'ANNEX II',
      'ANNEX III',
      'ANNEX IIIA',
      'ANNEX IIIB',
      'ANNEX IV',
      'ANNEX IVA',
      'ANNEX V',
      'ANNEX VI',
      'ANNEX VII',
      'ANNEX VIII',
      'ANNEX IX',
    ];

    it.each<[EurLexLanguage, string, string[], string[], string[]]>([
      [
        'FR',
        'ANNEXE',
        [
          'I A',
          'I B',
          'I C',
          'II',
          'III',
          'III A',
          'III B',
          'IV',
          'IV A',
          'V',
          'VI',
          'VII',
          'VIII',
          'IX',
        ],
        ['IIIA', 'III A', 'ANNEXE III A'],
        ['IC', 'I C', 'ANNEXE I C'],
      ],
      [
        'PT',
        'ANEXO',
        [
          'I-A',
          'I-B',
          'I-C',
          'II',
          'III',
          'III-A',
          'III-B',
          'IV',
          'IV-A',
          'V',
          'VI',
          'VII',
          'VIII',
          'IX',
        ],
        ['IIIA', 'III-A', 'ANEXO III-A'],
        ['IC', 'I-C', 'ANEXO I-C'],
      ],
      [
        'HR',
        'PRILOG',
        [
          'I.A',
          'I.B',
          'I.C',
          'II',
          'III',
          'III.A',
          'III.B',
          'IV',
          'IV.A',
          'V',
          'VI',
          'VII',
          'VIII',
          'IX',
        ],
        ['IIIA', 'III.A', 'PRILOG III.A'],
        ['IC', 'I.C', 'PRILOG I.C'],
      ],
    ])(
      '%s (%s): outlines all 14 separated annexes in xml, html (0 anx_ IDs), and standalone Markdown, selectable by Latin and printed forms',
      (language, keyword, rawNums, selIIIA, selIC) => {
        const xml = [
          '<formex-multipart parts="15">',
          '<ACT><ENACTING.TERMS><ARTICLE IDENTIFIER="001"><TI.ART>Article 1</TI.ART></ARTICLE></ENACTING.TERMS></ACT>',
          ...rawNums.map(
            (n) =>
              `<ANNEX><TITLE><TI><P>${keyword}\u00a0${n}</P></TI><STI><P>Title ${n}</P></STI></TITLE><CONTENTS><P>Body ${n}.</P></CONTENTS></ANNEX>`,
          ),
          '</formex-multipart>',
        ].join('\n');
        const html = inBody([
          `<p class="oj-ti-art">Article 1</p>`,
          ...rawNums.flatMap((n) => [
            `<p class="oj-doc-ti">${keyword}\u00a0${n}</p>`,
            `<p class="oj-doc-ti">Title ${n}</p>`,
            `<p class="oj-normal">Body ${n}.</p>`,
          ]),
        ]);

        const xmlStruct = readActStructure(xml, 'xml', language);
        const { md, htmlHeadings, mdHeadings, mdStandalone } = outline(html, language);

        for (const headings of [xmlStruct.headings, htmlHeadings, mdHeadings, mdStandalone]) {
          expect(headings.filter((h) => h.kind === 'annex').map((h) => h.label)).toEqual(
            EXPECTED_14_ANNEXES,
          );
        }

        for (const [content, headings, boundaries, ranked] of [
          [xml, xmlStruct.headings, xmlStruct.boundaries, xmlStruct.rankedBoundaries],
          [html, htmlHeadings, [], []],
          [md, mdHeadings, [], []],
          [md, mdStandalone, [], []],
        ] as const) {
          for (const token of selIIIA) {
            const res = extractSections(
              content,
              headings,
              { annexes: token },
              language,
              boundaries,
              ranked,
            );
            expect(res.matched).toEqual(['ANNEX IIIA']);
            expect(res.missed).toEqual([]);
            expect(res.text).toContain(`Body ${rawNums[5]}.`);
          }
          for (const token of selIC) {
            const res = extractSections(
              content,
              headings,
              { annexes: token },
              language,
              boundaries,
              ranked,
            );
            expect(res.matched).toEqual(['ANNEX IC']);
            expect(res.missed).toEqual([]);
            expect(res.text).toContain(`Body ${rawNums[2]}.`);
          }
        }
      },
    );

    it('outlines separated inserted chapters (PT CAPÍTULO 1-A, HR POGLAVLJE 1.a, standalone CHAPTER I A) in xml, html, and Markdown while preserving inline titles and SECTION -I', () => {
      const ptXml = [
        '<CONS.ACT><CONS.DOC><ENACTING.TERMS>',
        '<DIVISION><TITLE><TI><P><HT TYPE="ITALIC">CAPÍTULO 1</HT></P></TI><STI><P>Âmbito</P></STI></TITLE><ARTICLE IDENTIFIER="001"><TI.ART>Artigo 1.º</TI.ART><ALINEA>Body 1.</ALINEA></ARTICLE></DIVISION>',
        '<DIVISION><TITLE><TI><P><HT TYPE="ITALIC">CAPÍTULO 1-A</HT></P></TI><STI><P>Aprovação</P></STI></TITLE><ARTICLE IDENTIFIER="021A"><TI.ART>Artigo 21.º-A</TI.ART><ALINEA>Body 1-A.</ALINEA></ARTICLE></DIVISION>',
        '<DIVISION><TITLE><TI><P>SECÇÃO -I</P></TI><STI><P>Introdução</P></STI></TITLE></DIVISION>',
        '</ENACTING.TERMS></CONS.DOC></CONS.ACT>',
      ].join('');
      const ptXmlHeadings = parseActStructure(ptXml, 'xml', 'PT');
      expect(
        ptXmlHeadings.filter((h) => h.kind !== 'article').map((h) => [h.kind, h.label, h.title]),
      ).toEqual([
        ['chapter', 'CHAPTER 1', 'Âmbito'],
        ['chapter', 'CHAPTER 1A', 'Aprovação'],
        ['section', 'Section -I', 'Introdução'],
      ]);
      for (const token of ['1A', '1-A', 'CAPÍTULO 1-A']) {
        const res = extractSections(ptXml, ptXmlHeadings, { chapters: token }, 'PT');
        expect(res.matched).toEqual(['CHAPTER 1A']);
        expect(res.text).toContain('Body 1-A.');
        expect(res.text).not.toContain('Body 1.');
      }
      const ptCh1 = extractSections(ptXml, ptXmlHeadings, { chapters: '1' }, 'PT');
      expect(ptCh1.text).toContain('Body 1.');
      expect(ptCh1.text).not.toContain('Body 1-A.');

      const hrXml = [
        '<CONS.ACT><CONS.DOC><ENACTING.TERMS>',
        '<DIVISION><TITLE><TI><P><HT TYPE="ITALIC">POGLAVLJE 1.</HT></P></TI><STI><P>Opće odredbe</P></STI></TITLE><ARTICLE IDENTIFIER="001"><TI.ART>Članak 1.</TI.ART><ALINEA>Body HR 1.</ALINEA></ARTICLE></DIVISION>',
        '<DIVISION><TITLE><TI><P><HT TYPE="ITALIC">POGLAVLJE 1.a</HT></P></TI><STI><P>Odobrenje</P></STI></TITLE><ARTICLE IDENTIFIER="021A"><TI.ART>Članak 21.a</TI.ART><ALINEA>Body HR 1a.</ALINEA></ARTICLE></DIVISION>',
        '<DIVISION><TITLE><TI><P>ODJELJAK -I.</P></TI><STI><P>Uvod</P></STI></TITLE></DIVISION>',
        '</ENACTING.TERMS></CONS.DOC></CONS.ACT>',
      ].join('');
      const hrXmlHeadings = parseActStructure(hrXml, 'xml', 'HR');
      expect(
        hrXmlHeadings.filter((h) => h.kind !== 'article').map((h) => [h.kind, h.label, h.title]),
      ).toEqual([
        ['chapter', 'CHAPTER 1', 'Opće odredbe'],
        ['chapter', 'CHAPTER 1A', 'Odobrenje'],
        ['section', 'Section -I', 'Uvod'],
      ]);
      for (const token of ['1A', '1.a', 'POGLAVLJE 1.a']) {
        const res = extractSections(hrXml, hrXmlHeadings, { chapters: token }, 'HR');
        expect(res.matched).toEqual(['CHAPTER 1A']);
        expect(res.text).toContain('Body HR 1a.');
      }

      // Standalone CHAPTER I A vs inline-titled CHAPTER I A NEW APPROACH, plus tight-hyphen inline title.
      const mixedHtml = inBody([
        '<p>CHAPTER I A</p>',
        '<p>Inserted chapter title</p>',
        '<p>CHAPTER I A NEW APPROACH</p>',
        '<p>CHAPTER 1 A GENERAL RULE</p>',
        '<p>CHAPTER 1-A GENERAL RULES</p>',
      ]);
      const mixed = outline(mixedHtml, 'EN');
      const expectedMixed = [
        ['CHAPTER IA', 'Inserted chapter title'],
        ['CHAPTER I', 'A NEW APPROACH'],
        ['CHAPTER 1', 'A GENERAL RULE'],
        ['CHAPTER 1A', 'GENERAL RULES'],
      ];
      expect(mixed.htmlHeadings.map((h) => [h.label, h.title])).toEqual(expectedMixed);
      expect(mixed.mdHeadings.map((h) => [h.label, h.title])).toEqual(expectedMixed);
      expect(mixed.mdStandalone.map((h) => [h.label, h.title])).toEqual(expectedMixed);

      // Two-line HU headings with separated suffix (1-a., 1.a., 1 a.).
      const huHtml = inBody([
        '<p>1-a.</p><p>FEJEZET</p><p>Első cím</p>',
        '<p>1.b.</p><p>FEJEZET</p><p>Második cím</p>',
        '<p>2 a.</p><p>szakasz</p><p>Harmadik cím</p>',
      ]);
      expect(parseActStructure(huHtml, 'html', 'HU').map((h) => [h.label, h.title])).toEqual([
        ['CHAPTER 1A', 'Első cím'],
        ['CHAPTER 1B', 'Második cím'],
        ['Section 2A', 'Harmadik cím'],
      ]);
    });

    it('preserves separator false-positive guards (ANNEX I - A list, ANNEXE III A L USAGE DES, POGLAVLJE 1. OPĆE ODREDBE)', () => {
      expect(
        parseActStructure(inBody(["<p>ANNEXE III A L'USAGE DES AUTORITÉS</p>"]), 'html', 'FR'),
      ).toEqual([]);
      expect(
        parseActStructure(inBody(['<p>ANNEX I - A list of wastes</p>']), 'html', 'EN').map((h) => [
          h.label,
          h.title,
        ]),
      ).toEqual([['ANNEX I', 'A list of wastes']]);
      expect(
        parseActStructure(inBody(['<p>ANNEX I — A SUMMARY</p>']), 'html', 'EN').map((h) => [
          h.label,
          h.title,
        ]),
      ).toEqual([['ANNEX I', 'A SUMMARY']]);
      expect(
        parseActStructure(inBody(['<p>POGLAVLJE 1. OPĆE ODREDBE</p>']), 'html', 'HR').map((h) => [
          h.label,
          h.title,
        ]),
      ).toEqual([['CHAPTER 1', 'OPĆE ODREDBE']]);
      expect(
        parseActStructure(
          inBody(['<p>Chapter in-a sentence</p>', '<p>Chapter in a</p>']),
          'html',
          'EN',
        ),
      ).toEqual([]);
    });
  });

  describe('Greek Milesian and Bulgarian positional suffix normalization + dual selection (#290)', () => {
    it('EL and BG 32006R1013 annexes: outlines all 14 with Latin numbers across html, Markdown, and xml, selectable by Latin and native forms', () => {
      const elNums = [
        'ΙΑ',
        'IB',
        'ΙΓ',
        'ΙΙ',
        'III',
        'IΙΙΑ',
        'ΙΙΙΒ',
        'IV',
        'IVA',
        'V',
        'VI',
        'VII',
        'VIII',
        'ΙΧ',
      ];
      const bgNums = [
        'IA',
        'IБ',
        'IВ',
        'II',
        'III',
        'IIIA',
        'IIIБ',
        'IV',
        'IVA',
        'V',
        'VI',
        'VII',
        'VIII',
        'IX',
      ];
      const expected = [
        'ANNEX IA',
        'ANNEX IB',
        'ANNEX IC',
        'ANNEX II',
        'ANNEX III',
        'ANNEX IIIA',
        'ANNEX IIIB',
        'ANNEX IV',
        'ANNEX IVA',
        'ANNEX V',
        'ANNEX VI',
        'ANNEX VII',
        'ANNEX VIII',
        'ANNEX IX',
      ];

      for (const [language, keyword, rawNums, probePairs] of [
        [
          'EL',
          'ΠΑΡΑΡΤΗΜΑ',
          elNums,
          [
            ['IA', 'IΑ', 'ΙΑ'],
            ['IC', 'IΓ', 'ΙΓ'],
            ['IIIA', 'IIIΑ', 'IΙΙΑ'],
            ['IIIB', 'IIIΒ', 'ΙΙΙΒ'],
            ['IX', 'ΙΧ', '9'],
          ],
        ],
        [
          'BG',
          'ПРИЛОЖЕНИЕ',
          bgNums,
          [
            ['IB', 'IБ'],
            ['IC', 'IВ'],
            ['IIIB', 'IIIБ'],
            ['IX', '9'],
          ],
        ],
      ] as const) {
        const html = inBody([
          ...rawNums.flatMap((n) => [
            `<p class="oj-doc-ti">${keyword} ${n}</p>`,
            `<p class="oj-normal">Body ${n}.</p>`,
          ]),
        ]);
        const xml = [
          '<formex-multipart parts="14">',
          ...rawNums.map(
            (n) =>
              `<ANNEX><TITLE><TI><P>${keyword} ${n}</P></TI></TITLE><CONTENTS><P>Body ${n}.</P></CONTENTS></ANNEX>`,
          ),
          '</formex-multipart>',
        ].join('\n');

        const { md, htmlHeadings, mdHeadings, mdStandalone } = outline(html, language);
        const xmlStruct = readActStructure(xml, 'xml', language);
        for (const headings of [htmlHeadings, mdHeadings, mdStandalone, xmlStruct.headings]) {
          expect(headings.filter((h) => h.kind === 'annex').map((h) => h.label)).toEqual(expected);
        }

        for (const [content, headings, boundaries, ranked] of [
          [html, htmlHeadings, [], []],
          [md, mdHeadings, [], []],
          [md, mdStandalone, [], []],
          [xml, xmlStruct.headings, xmlStruct.boundaries, xmlStruct.rankedBoundaries],
        ] as const) {
          for (const [latin, ...natives] of probePairs) {
            for (const token of [latin, ...natives]) {
              const res = extractSections(
                content,
                headings,
                { annexes: token },
                language,
                boundaries,
                ranked,
              );
              expect(res.matched).toEqual([`ANNEX ${latin}`]);
              expect(res.missed).toEqual([]);
            }
          }
        }
      }
    });

    it('EL and BG inserted chapters (1A, 5A, 1B) with native HTML IDs outline in Latin and match Latin & native select tokens across html, Markdown, and xml', () => {
      const elHtml = inBody([
        '<div id="tis_XI.cpt_1Α"><p class="title-division-1">ΚΕΦΑΛΑΙΟ 1Α</p><p class="norm">EL 1A.</p></div>',
        '<div id="prt_ΔΕΥΤΕΡΟ.tis_Ι.cpt_5Α"><p class="title-division-1">ΚΕΦΑΛΑΙΟ 5α</p><p class="norm">EL 5A.</p></div>',
        '<div id="prt_ΤΡΙΤΟ.tis_ΙV.cpt_1Β"><p class="title-division-1">ΚΕΦΑΛΑΙΟ 1Β</p><p class="norm">EL 1B.</p></div>',
      ]);
      const elXml = [
        '<ACT><ENACTING.TERMS>',
        '<DIVISION><TITLE><TI><P>ΚΕΦΑΛΑΙΟ 1Α</P></TI></TITLE><ARTICLE IDENTIFIER="021A"><TI.ART>Άρθρο 21α</TI.ART></ARTICLE></DIVISION>',
        '<DIVISION><TITLE><TI><P>ΚΕΦΑΛΑΙΟ 5α</P></TI></TITLE></DIVISION>',
        '<DIVISION><TITLE><TI><P>ΚΕΦΑΛΑΙΟ 1Β</P></TI></TITLE></DIVISION>',
        '</ENACTING.TERMS></ACT>',
      ].join('');
      const bgHtml = inBody([
        '<div id="tis_XI.cpt_1А"><p class="title-division-1">ГЛАВА 1А</p><p class="norm">BG 1A.</p></div>',
        '<div id="prt_II.tis_I.cpt_5А"><p class="title-division-1">ГЛАВА 5а</p><p class="norm">BG 5A.</p></div>',
        '<div id="prt_III.tis_IV.cpt_1Б"><p class="title-division-1">ГЛАВА 1б</p><p class="norm">BG 1B.</p></div>',
      ]);
      const bgXml = [
        '<ACT><ENACTING.TERMS>',
        '<DIVISION><TITLE><TI><P>ГЛАВА 1А</P></TI></TITLE><ARTICLE IDENTIFIER="021A"><TI.ART>Член 21а</TI.ART></ARTICLE></DIVISION>',
        '<DIVISION><TITLE><TI><P>ГЛАВА 5а</P></TI></TITLE></DIVISION>',
        '<DIVISION><TITLE><TI><P>ГЛАВА 1б</P></TI></TITLE></DIVISION>',
        '</ENACTING.TERMS></ACT>',
      ].join('');

      for (const [language, html, xml, selects] of [
        [
          'EL',
          elHtml,
          elXml,
          [
            ['CHAPTER 1A', ['1A', '1Α', 'ΚΕΦΑΛΑΙΟ 1Α']],
            ['CHAPTER 5A', ['5A', '5α', '5Α']],
            ['CHAPTER 1B', ['1B', '1Β', '1β']],
          ],
        ],
        [
          'BG',
          bgHtml,
          bgXml,
          [
            ['CHAPTER 1A', ['1A', '1А', 'ГЛАВА 1А']],
            ['CHAPTER 5A', ['5A', '5а', '5А']],
            ['CHAPTER 1B', ['1B', '1Б', '1б']],
          ],
        ],
      ] as const) {
        const { md, htmlHeadings, mdHeadings, mdStandalone } = outline(html, language);
        const xmlHeadings = parseActStructure(xml, 'xml', language);
        for (const headings of [htmlHeadings, mdHeadings, mdStandalone, xmlHeadings]) {
          expect(headings.filter((h) => h.kind === 'chapter').map((h) => h.label)).toEqual([
            'CHAPTER 1A',
            'CHAPTER 5A',
            'CHAPTER 1B',
          ]);
        }
        for (const [content, headings] of [
          [html, htmlHeadings],
          [md, mdHeadings],
          [xml, xmlHeadings],
        ] as const) {
          for (const [expectedLabel, tokens] of selects) {
            for (const token of tokens) {
              expect(
                extractSections(content, headings, { chapters: token }, language).matched,
              ).toEqual([expectedLabel]);
            }
          }
        }
      }
    });

    it('maps Greek Milesian numerals (Α–ΞΗ including ΣΤ/Ϛ, Ι=J on Arabic stems) and all 26 Bulgarian Cyrillic letters (А–Щ→A–Z) accurately', () => {
      const greekPairs: [string, string][] = [
        ['1α', '1A'],
        ['1β', '1B'],
        ['1γ', '1C'],
        ['1δ', '1D'],
        ['1ε', '1E'],
        ['1στ', '1F'],
        ['1ϛ', '1F'],
        ['1ζ', '1G'],
        ['1η', '1H'],
        ['1θ', '1I'],
        ['1ι', '1J'],
        ['1I', '1I'], // ASCII I stays I, distinct from Greek ι (10 = J)
        ['325ια', '325K'],
        ['325ιστ', '325P'],
        ['325κστ', '325Z'],
        ['325κζ', '325AA'],
        ['325μ', '325AN'],
        ['325νβ', '325AZ'],
        ['325ξη', '325BP'],
      ];
      const elMd = greekPairs.map(([printed]) => `Άρθρο ${printed}`).join('\n\n');
      const elHeadings = parseActStructure(elMd, 'markdown', 'EL');
      expect(elHeadings.map((h) => h.number)).toEqual(greekPairs.map(([, latin]) => latin));
      // Dual selection by both native and Latin works for every entry.
      for (const [printed, latin] of greekPairs) {
        expect(extractSections(elMd, elHeadings, { articles: printed }, 'EL').matched).toEqual([
          `Article ${latin}`,
        ]);
        expect(extractSections(elMd, elHeadings, { articles: latin }, 'EL').matched).toEqual([
          `Article ${latin}`,
        ]);
      }

      const bgAlphabet = 'абвгдежзийклмнопрстуфхцчшщ';
      const bgPairs: [string, string][] = [
        ...[...bgAlphabet].map((ch, idx): [string, string] => [
          `10${ch}`,
          `10${String.fromCharCode(65 + idx)}`,
        ]),
        ['325аа', '325AA'],
        ['325ащ', '325AZ'],
        ['325бп', '325BP'],
      ];
      const bgMd = bgPairs.map(([printed]) => `Член ${printed}`).join('\n\n');
      const bgHeadings = parseActStructure(bgMd, 'markdown', 'BG');
      expect(bgHeadings.map((h) => h.number)).toEqual(bgPairs.map(([, latin]) => latin));
      for (const [printed, latin] of bgPairs) {
        expect(extractSections(bgMd, bgHeadings, { articles: printed }, 'BG').matched).toEqual([
          `Article ${latin}`,
        ]);
        expect(extractSections(bgMd, bgHeadings, { articles: latin }, 'BG').matched).toEqual([
          `Article ${latin}`,
        ]);
      }
    });

    it('keeps Portuguese Artigo 21.o distinct from Article 21O', () => {
      const html = inBody([
        '<div class="eli-subdivision" id="art_21"><p class="title-article-norm">Artigo 21.<span class="superscript">o</span></p><p class="norm">Base 21.</p></div>',
        '<div class="eli-subdivision" id="art_21o"><p class="title-article-norm">Artigo 21.<span class="superscript">o</span>-O</p><p class="norm">Inserted 21O.</p></div>',
      ]);
      const headings = parseActStructure(html, 'html', 'PT');
      expect(extractSections(html, headings, { articles: '21.o' }, 'PT').matched).toEqual([
        'Article 21',
      ]);
      expect(extractSections(html, headings, { articles: '21.o-O' }, 'PT').matched).toEqual([
        'Article 21O',
      ]);
      expect(extractSections(html, headings, { articles: '21O' }, 'PT').matched).toEqual([
        'Article 21O',
      ]);
    });
  });

  describe('Dutch BĲLAGE ligature (Fold-in C)', () => {
    it('matches U+0132 BĲLAGE in html, Markdown, xml, and selectors while rejecting plural BĲLAGEN', () => {
      const nlHtml = inBody([
        '<p class="oj-doc-ti">BĲLAGEN</p>',
        '<p class="oj-doc-ti">BIJLAGE\u00a0I</p>',
        '<p class="oj-normal">Body I.</p>',
        '<p class="oj-doc-ti">BĲLAGE\u00a0III</p>',
        '<p class="oj-normal">Body III.</p>',
        '<p class="oj-doc-ti">BĲLAGE\u00a0IV</p>',
        '<p class="oj-normal">Body IV.</p>',
        '<p class="oj-doc-ti">BĲLAGE\u00a0VIII</p>',
        '<p class="oj-normal">Body VIII.</p>',
      ]);
      const nlXml = [
        '<formex-multipart parts="3">',
        '<ANNEX><TITLE><TI><P>BĲLAGEN</P></TI></TITLE><CONTENTS><P>Index.</P></CONTENTS></ANNEX>',
        '<ANNEX><TITLE><TI><P>BĲLAGE\u00a0III</P></TI><STI><P>Technische documentatie</P></STI></TITLE><CONTENTS><P>Body III.</P></CONTENTS></ANNEX>',
        '<ANNEX><TITLE><TI><P>BĲLAGE\u00a0VIII</P></TI></TITLE><CONTENTS><P>Body VIII.</P></CONTENTS></ANNEX>',
        '</formex-multipart>',
      ].join('\n');

      const { md, htmlHeadings, mdHeadings, mdStandalone } = outline(nlHtml, 'NL');
      for (const headings of [htmlHeadings, mdHeadings, mdStandalone]) {
        expect(headings.map((h) => h.label)).toEqual([
          'ANNEX I',
          'ANNEX III',
          'ANNEX IV',
          'ANNEX VIII',
        ]);
      }
      const xmlHeadings = parseActStructure(nlXml, 'xml', 'NL');
      expect(xmlHeadings.map((h) => [h.label, h.title])).toEqual([
        ['ANNEX III', 'Technische documentatie'],
        ['ANNEX VIII', undefined],
      ]);

      expect(readSelectorString('BĲLAGE III')).toEqual({ annexes: 'III' });
      expect(readSelectorString('Bĳlage IV')).toEqual({ annexes: 'IV' });
      expect(readSelectorString('BĲLAGE')).toEqual({ annexes: 'ANNEX' });
      expect(
        extractSections(nlHtml, htmlHeadings, { annexes: 'BĲLAGE III, Bĳlage VIII' }, 'NL').matched,
      ).toEqual(['ANNEX III', 'ANNEX VIII']);
      expect(extractSections(md, mdHeadings, { annexes: 'III' }, 'NL').text).toContain('Body III.');
    });
  });

  describe('ID-less / standalone Markdown Greek 3-char στ and Bulgarian spaced article suffixes (Fold-in D)', () => {
    it('matches all CRR EL 3-char στ articles and BG spaced single-letter Член 519 д without matching prose', () => {
      const elHtml = inBody([
        '<p class="title-article-norm">Άρθρο 325ιστ</p><p class="norm">Body 325P.</p>',
        '<p class="title-article-norm">Άρθρο 325κστ</p><p class="norm">Body 325Z.</p>',
        '<p class="title-article-norm">Άρθρο 325λστ</p><p class="norm">Body 325AJ.</p>',
        '<p class="title-article-norm">Άρθρο 325μστ</p><p class="norm">Body 325AT.</p>',
        '<p class="title-article-norm">Άρθρο 325νστ</p><p class="norm">Body 325BD.</p>',
        '<p class="title-article-norm">Άρθρο 325ξστ</p><p class="norm">Body 325BN.</p>',
      ]);
      const el = outline(elHtml, 'EL');
      const expectedEl = [
        'Article 325P',
        'Article 325Z',
        'Article 325AJ',
        'Article 325AT',
        'Article 325BD',
        'Article 325BN',
      ];
      for (const headings of [el.htmlHeadings, el.mdHeadings, el.mdStandalone]) {
        expect(headings.map((h) => h.label)).toEqual(expectedEl);
      }
      expect(
        extractSections(el.md, el.mdStandalone, { articles: '325ιστ, 325BN' }, 'EL').matched,
      ).toEqual(['Article 325P', 'Article 325BN']);

      const bgHtml = inBody([
        '<p class="title-article-norm">Член 519г</p><p class="norm">Body 519D.</p>',
        '<p class="title-article-norm">Член 519 д</p><p class="norm">Body 519E.</p>',
        '<p class="title-article-norm">Член 519е</p><p class="norm">Body 519F.</p>',
        '<p class="norm">Член 519 да се прилага съответно.</p>',
        '<p class="norm">Член 519 в Регламент (ЕС) № 575/2013.</p>',
      ]);
      const bg = outline(bgHtml, 'BG');
      for (const headings of [bg.htmlHeadings, bg.mdHeadings, bg.mdStandalone]) {
        expect(headings.map((h) => h.label)).toEqual([
          'Article 519D',
          'Article 519E',
          'Article 519F',
        ]);
      }
      expect(readSelectorString('Член 519 д')).toEqual({ articles: '519 д' });
      expect(extractSections(bg.md, bg.mdStandalone, { articles: '519 д' }, 'BG').matched).toEqual([
        'Article 519E',
      ]);
      expect(extractSections(bg.md, bg.mdStandalone, { articles: '519E' }, 'BG').matched).toEqual([
        'Article 519E',
      ]);
    });
  });

  describe('linear-time bounds on separated division, Greek/Cyrillic neutralNumber, and article suffix patterns (#290, Fold-in C, Fold-in D)', () => {
    const fill = (unit: string, n: number) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);

    it.each<[string, (n: number) => [string, ContentFormat, EurLexLanguage]]>([
      ['long Greek Roman chapter heading', (n) => [`ΚΕΦΑΛΑΙΟ ${'Ι'.repeat(n)}Α`, 'markdown', 'EL']],
      [
        'long Roman annex with trailing spaces and hyphen',
        (n) => [`ANNEX ${'I'.repeat(n)} - A`, 'markdown', 'EN'],
      ],
      [
        'chapter heading with long space run before single letter and trailing word',
        (n) => [`CHAPTER I${' '.repeat(n)}A !`, 'markdown', 'EN'],
      ],
      [
        'long Bulgarian Cyrillic article suffix with spaces',
        (n) => [`Член ${'1'.repeat(n)} д`, 'markdown', 'BG'],
      ],
      [
        'long Greek article digits before 3-char στ suffix',
        (n) => [`Άρθρο ${'1'.repeat(n)}ιστ`, 'markdown', 'EL'],
      ],
      [
        'Formex long Roman chapter with hyphen suffix',
        (n) => [
          `<ACT><ENACTING.TERMS><DIVISION><TITLE><TI><P>CAPÍTULO ${'I'.repeat(n)}-A</P></TI></TITLE></DIVISION></ENACTING.TERMS></ACT>`,
          'xml',
          'PT',
        ],
      ],
      [
        'one long line ending in newline + y (FR annex)',
        (n) => [`ANNEXE III A ${'a'.repeat(n)}\ny`, 'markdown', 'FR'],
      ],
      [
        'repeated CRLF lines (NL BĲLAGE)',
        (n) => [`BĲLAGE III\n${fill('  \r\n', n)}BĲLAGE IV`, 'markdown', 'NL'],
      ],
    ])(
      'parseActStructure stays linear on %s',
      (_label, build) =>
        expectLinearReads((n) => {
          const [content, format, lang] = build(n);
          return () => parseActStructure(content, format, lang);
        }),
      SYNC_CPU_TEST_TIMEOUT_MS,
    );

    it.each<[string, (n: number) => string]>([
      ['long Greek Roman selector token', (n) => `${'Ι'.repeat(n)}Α`],
      ['long Arabic + Cyrillic selector token', (n) => `${'1'.repeat(n)}${'А'.repeat(20)}`],
      ['long whitespace-separated selector token', (n) => `III${' '.repeat(n)}A`],
      ['long line ending in newline + y in selector', (n) => `III-${'a'.repeat(n)}\ny`],
      ['repeated CRLF in selector', (n) => `III${fill('  \r\n', n)}A`],
    ])(
      'extractSections / neutralNumber stays linear on %s',
      (_label, buildToken) => {
        const md = 'ANNEX IIIA\n\nBody.';
        const headings = parseActStructure(md, 'markdown', 'EN');
        return expectLinearReads((n) => {
          const token = buildToken(n);
          return () => extractSections(md, headings, { annexes: token }, 'EN');
        });
      },
      SYNC_CPU_TEST_TIMEOUT_MS,
    );
  });
});

describe('verify fix round: Roman ranges, Greek/Bulgarian single-letter annexes, and footnoted annex headings (#288, #290)', () => {
  it('does not collapse hyphenated canonical Roman pairs into a single chapter or annex', () => {
    const md = [
      'CHAPTER I',
      'Body 1.',
      'CHAPTER II',
      'Body 2.',
      'CHAPTER IV',
      'Body 4.',
      'CHAPTER VI',
      'Body 6.',
      'CHAPTER IX',
      'Body 9.',
      'CHAPTER XI',
      'Body 11.',
    ].join('\n');
    const headings = parseActStructure(md, 'markdown', 'EN');
    for (const range of ['V-I', 'X-I', 'V-Ι']) {
      const sel = extractSections(md, headings, { chapters: range }, 'EN');
      expect(sel.matched).toEqual([]);
      expect(sel.missed).toHaveLength(1);
    }

    for (const range of ['I-V', 'Ι-V', 'I-X', 'Ι-Χ']) {
      const sel = extractSections(md, headings, { chapters: range }, 'EN');
      expect(sel.matched).toEqual(
        range.endsWith('V')
          ? ['CHAPTER I', 'CHAPTER II', 'CHAPTER IV']
          : ['CHAPTER I', 'CHAPTER II', 'CHAPTER IV', 'CHAPTER VI', 'CHAPTER IX'],
      );
    }
    expect(extractSections(md, headings, { chapters: 'I-I' }, 'EN').matched).toEqual(['CHAPTER I']);
    // Real hyphenated lettered insertions still collapse and match.
    const annexMd = 'ANNEX I-A\nA.\nANNEX I-C\nC.\nANNEX III-A\nIIIA.\nCHAPTER 1-A\n1A.';
    const annexHeadings = parseActStructure(annexMd, 'markdown', 'EN');
    expect(
      extractSections(annexMd, annexHeadings, { annexes: 'I-A,I-C,III-A' }, 'EN').matched,
    ).toEqual(['ANNEX IA', 'ANNEX IC', 'ANNEX IIIA']);
    expect(extractSections(annexMd, annexHeadings, { chapters: '1-A' }, 'EN').matched).toEqual([
      'CHAPTER 1A',
    ]);
  });

  it('retains Greek and Bulgarian single-letter anx_* annexes normalized to Latin', () => {
    const elHtml = [
      '<html><body>',
      '<div class="eli-container" id="anx_A"><p class="oj-doc-ti">ΠΑΡΑΡΤΗΜΑ Α</p><p>Body A.</p></div>',
      '<div class="eli-container" id="anx_C"><p class="oj-doc-ti">ΠΑΡΑΡΤΗΜΑ Γ</p><p>Body C.</p></div>',
      '<div class="eli-container" id="anx_F"><p class="oj-doc-ti">ΠΑΡΑΡΤΗΜΑ ΣΤ</p><p>Body F.</p></div>',
      '<div class="eli-container" id="anx_I"><p class="oj-doc-ti">ΠΑΡΑΡΤΗΜΑ Ι</p><p>Body I.</p></div>',
      '</body></html>',
    ].join('\n');
    const elAnnexes = parseActStructure(elHtml, 'html', 'EL').filter((h) => h.kind === 'annex');
    expect(elAnnexes.map((h) => h.label)).toEqual(['ANNEX A', 'ANNEX C', 'ANNEX F', 'ANNEX I']);

    const bgHtml = [
      '<html><body>',
      '<div class="eli-container" id="anx_A"><p class="oj-doc-ti">ПРИЛОЖЕНИЕ А</p><p>Body A.</p></div>',
      '<div class="eli-container" id="anx_C"><p class="oj-doc-ti">ПРИЛОЖЕНИЕ В</p><p>Body C.</p></div>',
      '<div class="eli-container" id="anx_V"><p class="oj-doc-ti">ПРИЛОЖЕНИЕ Х</p><p>Body V.</p></div>',
      '</body></html>',
    ].join('\n');
    const bgAnnexes = parseActStructure(bgHtml, 'html', 'BG').filter((h) => h.kind === 'annex');
    expect(bgAnnexes.map((h) => h.label)).toEqual(['ANNEX A', 'ANNEX C', 'ANNEX V']);
  });

  it('retains footnoted anx_* headings in HTML and Formex XML while still skipping plural index divs', () => {
    const enHtml = [
      '<html><body>',
      '<div class="eli-container" id="anx_ES"><p class="oj-doc-ti">ANNEXES (1)</p></div>',
      '<div class="eli-container" id="anx_I"><p class="oj-doc-ti">ANNEX I<span class="oj-super"><a href="#ntr1">(1)</a></span></p><p>Body I.</p></div>',
      '<div class="eli-container" id="anx_II"><p class="oj-doc-ti">ANNEX II (*)</p><p>Body II.</p></div>',
      '<div class="eli-container" id="anx_III"><p class="oj-doc-ti">ANNEX III (1) (2)</p><p>Body III.</p></div>',
      '</body></html>',
    ].join('\n');
    const enAnnexes = parseActStructure(enHtml, 'html', 'EN').filter((h) => h.kind === 'annex');
    expect(enAnnexes.map((h) => h.label)).toEqual(['ANNEX I', 'ANNEX II', 'ANNEX III']);

    const huHtml = [
      '<html><body>',
      '<div class="eli-container" id="anx_I"><p class="oj-doc-ti">I. MELLÉKLET (1)</p><p>Body I.</p></div>',
      '</body></html>',
    ].join('\n');
    expect(parseActStructure(huHtml, 'html', 'HU').map((h) => h.label)).toEqual(['ANNEX I']);

    const xml =
      '<ACT><ANNEX><TITLE><TI><P>ANNEX I (1)</P></TI></TITLE><CONTENTS><P>Body.</P></CONTENTS></ANNEX></ACT>';
    expect(parseActStructure(xml, 'xml', 'EN').map((h) => h.label)).toEqual(['ANNEX I']);
  });

  it(
    'keeps stripTrailingFootnote linear on repeated footnote markers and unclosed parentheses',
    () =>
      expectLinearReads((n) => {
        const html = `<html><body><div class="eli-container" id="anx_I"><p class="oj-doc-ti">ANNEX I ${'(1) '.repeat(Math.floor(n / 4))}(${'1'.repeat(16)}</p></div></body></html>`;
        return () => parseActStructure(html, 'html', 'EN');
      }),
    SYNC_CPU_TEST_TIMEOUT_MS,
  );
});

describe('Romanian unnumbered ANEXĂ (#292)', () => {
  const inBody = (lines: string[]) => `<html><body>\n${lines.join('\n')}\n</body></html>`;
  const outline = (html: string, language: EurLexLanguage = 'RO') => {
    const md = htmlToMarkdown(html);
    return {
      md,
      htmlHeadings: parseActStructure(html, 'html', language),
      mdHeadings: parseActStructure(md, 'markdown', language, html),
      mdStandalone: parseActStructure(md, 'markdown', language),
    };
  };

  it('characterization: keeps numbered Romanian ANEXA I–XVII and omits plural ANEXE/ANEXELE across HTML, Markdown, XML, and selectors', () => {
    const mdrRoHtml = inBody([
      '<div id="L_2017117RO.01009301"><div class="eli-container">',
      '  <p class="oj-doc-ti" id="d1e32-93-1">ANEXE</p>',
      '  <div class="oj-enumeration-spacing"><p style="display: inline;">I</p><p style="display: inline;"><span>Cerințe generale</span></p></div>',
      '</div></div>',
      '<div id="anx_E"><p class="oj-doc-ti">ANEXELE</p></div>',
      '<div id="L_2017117RO.01009401"><div class="eli-container" id="anx_I">',
      '  <p class="oj-doc-ti" id="d1e32-94-1">ANEXA I</p>',
      '  <p id="d1e38-94-1" class="oj-ti-grseq-1"><span class="oj-bold">CERINȚELE GENERALE</span></p>',
      '  <p id="d1e44-94-1" class="oj-ti-grseq-1">CAPITOLUL I</p>',
      '  <p class="oj-normal">Body I.</p>',
      '</div></div>',
      '<div class="eli-container" id="anx_XVII">',
      '  <p class="oj-doc-ti">ANEXA XVII</p>',
      '  <p class="oj-ti-grseq-1">TABEL DE CORESPONDENȚĂ</p>',
      '  <p class="oj-normal">Body XVII.</p>',
      '</div>',
    ]);
    const mdrRoXml = [
      '<formex-multipart parts="3">',
      '<ANNEX><TITLE><TI><P>ANEXE</P></TI></TITLE><CONTENTS><P>Index.</P></CONTENTS></ANNEX>',
      '<ANNEX><TITLE><TI><P>ANEXA I</P></TI><STI><P>CERINȚELE GENERALE</P></STI></TITLE><CONTENTS><P>Body I.</P></CONTENTS></ANNEX>',
      '<ANNEX><TITLE><TI><P>ANEXA XVII</P></TI></TITLE><CONTENTS><P>Body XVII.</P></CONTENTS></ANNEX>',
      '</formex-multipart>',
    ].join('\n');

    const { htmlHeadings, mdHeadings } = outline(mdrRoHtml, 'RO');
    expect(htmlHeadings.map((h) => [h.kind, h.number, h.label, h.title])).toEqual([
      ['annex', 'I', 'ANNEX I', 'CERINȚELE GENERALE'],
      ['annex', 'XVII', 'ANNEX XVII', 'TABEL DE CORESPONDENȚĂ'],
    ]);
    expect(mdHeadings.map((h) => [h.kind, h.number, h.label, h.title])).toEqual([
      ['annex', 'I', 'ANNEX I', 'CERINȚELE GENERALE'],
      ['annex', 'XVII', 'ANNEX XVII', 'TABEL DE CORESPONDENȚĂ'],
    ]);
    expect(parseActStructure(mdrRoXml, 'xml', 'RO').map((h) => [h.label, h.title])).toEqual([
      ['ANNEX I', 'CERINȚELE GENERALE'],
      ['ANNEX XVII', undefined],
    ]);
    expect(readSelectorString('ANEXA I')).toEqual({ annexes: 'I' });
    expect(readSelectorString('Anexa XVII')).toEqual({ annexes: 'XVII' });
    expect(readSelectorString('ANEXE')).toBeUndefined();
    expect(readSelectorString('ANEXELE')).toBeUndefined();
    expect(
      extractSections(mdrRoHtml, htmlHeadings, { annexes: 'ANEXA I, Anexa XVII, ANEXE' }, 'RO'),
    ).toMatchObject({
      matched: ['ANNEX I', 'ANNEX XVII'],
      missed: ['ANNEX ANEXE'],
    });
  });

  it('characterization: other EU languages already outline unnumbered single annexes in HTML and Markdown', () => {
    for (const [lang, heading] of [
      ['EN', 'ANNEX'],
      ['FR', 'ANNEXE'],
      ['DE', 'ANHANG'],
      ['NL', 'BIJLAGE'],
      ['HU', 'MELLÉKLET'],
      ['EL', 'ΠΑΡΑΡΤΗΜΑ'],
    ] as const) {
      const html = inBody([
        '<div class="eli-container" id="anx_1">',
        `  <p class="oj-doc-ti">${heading}</p>`,
        '  <p class="oj-normal">Body.</p>',
        '</div>',
      ]);
      const { htmlHeadings, mdHeadings } = outline(html, lang);
      expect(htmlHeadings.map((h) => [h.kind, h.number, h.label])).toEqual([
        ['annex', '', 'ANNEX'],
      ]);
      expect(mdHeadings.map((h) => [h.kind, h.number, h.label])).toEqual([['annex', '', 'ANNEX']]);
    }
  });

  it('outlines and selects unnumbered Romanian ANEXĂ in 32019L1937 RO across HTML, Markdown, XML, and selector forms', () => {
    const ojRoHtml = inBody([
      '<div class="eli-subdivision" id="art_29">',
      '  <p id="d1e2628-17-1" class="oj-ti-art">Articolul 29</p>',
      '  <div class="eli-title" id="art_29.tit_1"><p class="oj-sti-art">Destinatari</p></div>',
      '  <p class="oj-normal">Prezenta directivă se adresează statelor membre.</p>',
      '</div>',
      '<div class="eli-subdivision" id="fnp_1"><div class="oj-final"><p class="oj-normal">Adoptată la Strasbourg, 23 octombrie 2019.</p></div></div>',
      '<hr class="oj-doc-sep"/>',
      '<div id="L_2019305RO.01004701"><div class="eli-container" id="anx_1">',
      '  <p class="oj-doc-ti" id="d1e32-47-1">ANEXĂ</p>',
      '  <p id="d1e38-47-1" class="oj-ti-grseq-1"><span class="oj-bold">Partea I</span></p>',
      '  <p class="oj-normal">Norme de procedură pentru achizițiile publice.</p>',
      '</div></div>',
    ]);
    const ojRoXml = [
      '<formex-multipart parts="2">',
      '<ACT><ENACTING.TERMS><ARTICLE IDENTIFIER="029"><TI.ART>Articolul 29</TI.ART><STI.ART>Destinatari</STI.ART><ALINEA>Prezenta directivă se adresează statelor membre.</ALINEA></ARTICLE></ENACTING.TERMS><FINAL><P>Adoptată la Strasbourg.</P></FINAL></ACT>',
      '<ANNEX><BIB.INSTANCE><LG.DOC>RO</LG.DOC></BIB.INSTANCE><TITLE><TI><P>ANEXĂ</P></TI></TITLE><CONTENTS><GR.SEQ LEVEL="1"><TITLE><TI><P><HT TYPE="BOLD">Partea I</HT></P></TI></TITLE><P>Norme de procedură.</P></GR.SEQ><GR.SEQ LEVEL="1"><TITLE><TI><P><HT TYPE="BOLD">Partea II</HT></P></TI></TITLE><P>Servicii financiare.</P></GR.SEQ></CONTENTS></ANNEX>',
      '</formex-multipart>',
    ].join('\n');

    const { md, htmlHeadings, mdHeadings, mdStandalone } = outline(ojRoHtml, 'RO');
    for (const headings of [htmlHeadings, mdHeadings, mdStandalone]) {
      expect(headings.map((h) => [h.kind, h.number, h.label, h.title])).toEqual([
        ['article', '29', 'Article 29', 'Destinatari'],
        ['annex', '', 'ANNEX', 'Partea I'],
      ]);
    }

    const xmlHeadings = parseActStructure(ojRoXml, 'xml', 'RO');
    expect(xmlHeadings.map((h) => [h.kind, h.number, h.label, h.title])).toEqual([
      ['article', '29', 'Article 29', 'Destinatari'],
      ['annex', '', 'ANNEX', undefined],
    ]);

    for (const token of ['ANNEX', 'ANEXĂ', 'ANEXA', 'Anexă', 'anexă', 'Anexa']) {
      for (const [body, headings] of [
        [ojRoHtml, htmlHeadings],
        [md, mdHeadings],
        [ojRoXml, xmlHeadings],
      ] as const) {
        const sel = extractSections(body, headings, { annexes: token }, 'RO');
        expect(sel.matched, token).toEqual(['ANNEX']);
        expect(sel.missed, token).toEqual([]);
        expect(sel.text, token).toContain('Norme de procedură');
      }
    }

    // Numeric "1" intentionally misses on an unnumbered annex, matching English.
    expect(extractSections(md, mdHeadings, { annexes: '1' }, 'RO')).toMatchObject({
      matched: [],
      missed: ['ANNEX 1'],
      text: '',
    });

    expect(readSelectorString('ANEXĂ')).toEqual({ annexes: 'ANNEX' });
    expect(readSelectorString('Anexă')).toEqual({ annexes: 'ANNEX' });
    expect(readSelectorString('anexă')).toEqual({ annexes: 'ANNEX' });
    expect(readSelectorString('ANEXA')).toEqual({ annexes: 'ANNEX' });
    expect(readSelectorString('Anexa')).toEqual({ annexes: 'ANNEX' });
    expect(readSelectorString('ANEXĂ I')).toEqual({ annexes: 'I' });
    expect(readSelectorString('Anexă II')).toEqual({ annexes: 'II' });
    expect(readSelectorString('ANEXE')).toBeUndefined();
    expect(readSelectorString('ANEXELE')).toBeUndefined();
  });

  it('stops consolidated 02014L0059-20260511 RO Article 132 at ANEXĂ without leaking annex SECȚIUNEA A–C', () => {
    const consRoHtml = inBody([
      '<div class="eli-subdivision" id="art_132">',
      '  <p class="title-article-norm">Articolul 132</p>',
      '  <div class="eli-title" id="art_132.tit_1"><p class="stitle-article-norm">Destinatari</p></div>',
      '  <p class="norm">Prezenta directivă se adresează statelor membre.</p>',
      '</div>',
      '<div id="anx_1">',
      '  <p><br/></p><hr class="separator-annex"/><p><br/></p>',
      '  <p class="title-annex-1">ANEXĂ</p>',
      '  <p class="title-gr-seq-level-1">SECȚIUNEA A</p>',
      '  <p class="title-gr-seq-level-1"><span class="boldface">Informații care trebuie incluse în planurile de redresare</span></p>',
      '  <p class="norm">Planul de redresare include cel puțin următoarele informații.</p>',
      '  <p class="title-gr-seq-level-1">SECȚIUNEA B</p>',
      '  <p class="norm">Informații privind rezoluția.</p>',
      '  <p class="title-gr-seq-level-1">SECȚIUNEA C</p>',
      '  <p class="norm">Aspecte legate de posibilitatea de soluționare.</p>',
      '</div>',
    ]);
    const consRoXml = [
      '<ACT><ENACTING.TERMS><DIVISION>',
      '<ARTICLE IDENTIFIER="132"><TI.ART>Articolul 132</TI.ART><STI.ART>Destinatari</STI.ART><ALINEA>Prezenta directivă se adresează statelor membre.</ALINEA></ARTICLE>',
      '</DIVISION></ENACTING.TERMS>',
      '<CONS.ANNEX><TITLE><TI><P>ANEXĂ</P></TI></TITLE><CONTENTS>',
      '<GR.SEQ LEVEL="1"><TITLE><TI><P>SECȚIUNEA A</P></TI></TITLE><P>Planul de redresare.</P></GR.SEQ>',
      '</CONTENTS></CONS.ANNEX></ACT>',
    ].join('');

    const md = htmlToMarkdown(consRoHtml);
    const htmlStruct = readActStructure(consRoHtml, 'html', 'RO');
    const mdStruct = readActStructure(md, 'markdown', 'RO', consRoHtml);
    const xmlStruct = readActStructure(consRoXml, 'xml', 'RO');

    for (const struct of [htmlStruct, mdStruct, xmlStruct]) {
      expect(struct.headings.map((h) => [h.kind, h.number, h.label, h.title])).toEqual([
        ['article', '132', 'Article 132', 'Destinatari'],
        ['annex', '', 'ANNEX', 'SECȚIUNEA A'],
      ]);
    }

    for (const [body, struct] of [
      [consRoHtml, htmlStruct],
      [md, mdStruct],
      [consRoXml, xmlStruct],
    ] as const) {
      const art132 = extractSections(
        body,
        struct.headings,
        { articles: '132' },
        'RO',
        struct.boundaries,
        struct.rankedBoundaries,
      );
      expect(art132.matched).toEqual(['Article 132']);
      expect(art132.text).toContain('Prezenta directivă se adresează statelor membre.');
      expect(art132.text).not.toContain('ANEXĂ');
      expect(art132.text).not.toContain('SECȚIUNEA A');
      expect(art132.text).not.toContain('Planul de redresare');

      const combined = extractSections(
        body,
        struct.headings,
        { articles: '132', annexes: 'ANEXĂ' },
        'RO',
        struct.boundaries,
        struct.rankedBoundaries,
      );
      expect(combined.matched).toEqual(['Article 132', 'ANNEX']);
      expect(combined.missed).toEqual([]);
      expect(combined.text).toContain('Prezenta directivă se adresează statelor membre.');
      expect(combined.text).toContain('Planul de redresare');
    }
  });

  it('handles mixed-case and footnoted Anexă in HTML/XML while rejecting prose and plural ANEXE/ANEXELE', () => {
    const html = inBody([
      '<div class="eli-container" id="anx_1"><p class="oj-doc-ti">Anexă</p><p class="oj-normal">Mixed case body.</p></div>',
      '<div class="eli-container" id="anx_2"><p class="oj-doc-ti">ANEXĂ (1)</p><p class="oj-normal">Footnoted body.</p></div>',
      '<div class="eli-container" id="anx_E"><p class="oj-doc-ti">ANEXE</p></div>',
      '<div class="eli-container" id="anx_EL"><p class="oj-doc-ti">ANEXELE</p></div>',
      '<div class="eli-container" id="anx_bad"><p class="oj-doc-ti">Anexă în regulament</p></div>',
    ]);
    expect(parseActStructure(html, 'html', 'RO').map((h) => [h.kind, h.number, h.label])).toEqual([
      ['annex', '', 'ANNEX'],
      ['annex', '', 'ANNEX'],
    ]);

    const xml = [
      '<formex-multipart parts="3">',
      '<ANNEX><TITLE><TI><P>Anexă</P></TI></TITLE><CONTENTS><P>Mixed case XML.</P></CONTENTS></ANNEX>',
      '<ANNEX><TITLE><TI><P>ANEXĂ (1)</P></TI></TITLE><CONTENTS><P>Footnoted XML.</P></CONTENTS></ANNEX>',
      '<ANNEX><TITLE><TI><P>ANEXELE</P></TI></TITLE><CONTENTS><P>Plural index.</P></CONTENTS></ANNEX>',
      '</formex-multipart>',
    ].join('\n');
    expect(parseActStructure(xml, 'xml', 'RO').map((h) => [h.kind, h.number, h.label])).toEqual([
      ['annex', '', 'ANNEX'],
      ['annex', '', 'ANNEX'],
    ]);

    // Standalone Markdown keeps case-sensitive annex lines so prose "Anexă ..." never false-matches.
    const proseMd = 'Anexă la prezenta directivă\n\nANEXE\n\nANEXELE\n\nANEXĂ\n\nBody.\n';
    expect(parseActStructure(proseMd, 'markdown', 'RO').map((h) => [h.label, h.title])).toEqual([
      ['ANNEX', 'Body.'],
    ]);
  });

  describe('linear-time bounds for Romanian ANEX[AĂ] (#292)', () => {
    const fill = (unit: string, n: number) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);

    async function assertLinearPair(label: string, runFor: (n: number) => () => unknown) {
      let bestRatio = Number.POSITIVE_INFINITY;
      let worstLargeMs = 0;
      const baseRun = runFor(5_000);
      const largeRun = runFor(320_000);
      for (let pair = 0; pair < 3; pair++) {
        const base = Math.max(0.01, await bestCpuMs(baseRun, 3));
        const large = await bestCpuMs(largeRun, 3);
        bestRatio = Math.min(bestRatio, large / base);
        worstLargeMs = Math.max(worstLargeMs, large);
      }
      const info = `${label}: ratio=${bestRatio.toFixed(1)}x, max320k=${worstLargeMs.toFixed(2)}ms`;
      expect(bestRatio, info).toBeLessThan(256);
      expect(worstLargeMs, info).toBeLessThan(1_000);
    }

    it.each<[string, (n: number) => [string, ContentFormat, EurLexLanguage]]>([
      [
        'one long line ending in newline + y (RO ANEXĂ)',
        (n) => [`ANEXĂ — ${'a'.repeat(n)}\ny`, 'markdown', 'RO'],
      ],
      [
        'repeated CRLF lines (RO ANEXĂ)',
        (n) => [`ANEXĂ\n${fill('  \r\n', n)}ANEXA I`, 'markdown', 'RO'],
      ],
      [
        'repeated ANEXĂ headings with unclosed footnote parens (RO HTML)',
        (n) => [
          `<html><body><div class="eli-container" id="anx_1"><p class="oj-doc-ti">ANEXĂ ${'(1) '.repeat(Math.floor(n / 4))}(${'1'.repeat(16)}</p></div></body></html>`,
          'html',
          'RO',
        ],
      ],
    ])('parseActStructure stays linear on %s', { timeout: 0 }, async (label, build) => {
      await assertLinearPair(label, (n) => {
        const [content, format, lang] = build(n);
        return () => parseActStructure(content, format, lang);
      });
    });

    it.each<[string, (n: number) => string]>([
      ['long line ending in newline + y in RO ANEXĂ selector', (n) => `ANEXĂ ${'a'.repeat(n)}\ny`],
      ['repeated CRLF in RO ANEXĂ selector', (n) => `ANEXĂ${fill('  \r\n', n)}I`],
    ])(
      'extractSections and readSelectorString stay linear on %s',
      { timeout: 0 },
      async (label, buildToken) => {
        const md = 'ANEXĂ\n\nBody.';
        const headings = parseActStructure(md, 'markdown', 'RO');
        await assertLinearPair(label, (n) => {
          const token = buildToken(n);
          return () => {
            readSelectorString(token);
            extractSections(md, headings, { annexes: token }, 'RO');
          };
        });
      },
    );
  });
});
